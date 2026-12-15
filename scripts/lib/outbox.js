// Durable outbox for posts that could not be sent (offline, gh failure, rate limit).
// File format: JSON Lines at .git/agent-outbox.jsonl (git common dir, shared by worktrees).
//  - enqueue() appends under a lock.
//  - flush() sends entries IN ORDER, stops at the first transient failure, and moves
//    entries that fail permanently (or too often) to agent-outbox.dead.jsonl.
//  - Corrupt lines are preserved in agent-outbox.corrupt.jsonl, never dropped.
// Nothing is ever deleted without having been sent or moved to a side file.

import { appendFileSync, existsSync, openSync, closeSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export const MAX_ATTEMPTS = 25;
const LOCK_STALE_MS = 30_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withLock(file, fn, { waitMs = 5000 } = {}) {
  const lock = `${file}.lock`;
  const t0 = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx');
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        continue; // lock vanished between calls
      }
      if (Date.now() - t0 > waitMs) throw new Error(`outbox lock busy: ${lock}`);
      sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lock);
    } catch {
      /* already gone */
    }
  }
}

export function newId() {
  return `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

export function enqueue(file, entry, now = new Date()) {
  const e = { id: newId(), queuedAt: now.toISOString(), attempts: 0, ...entry };
  const line = JSON.stringify(e) + '\n';
  try {
    withLock(file, () => appendFileSync(file, line));
  } catch {
    appendFileSync(file, line); // never lose a message: append even if the lock is stuck
  }
  return e;
}

/** Parse the queue; returns { entries, corrupt } where corrupt are raw lines. */
export function readQueue(file) {
  if (!existsSync(file)) return { entries: [], corrupt: [] };
  const entries = [];
  const corrupt = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === 'object') entries.push(v);
      else corrupt.push(line);
    } catch {
      corrupt.push(line);
    }
  }
  return { entries, corrupt };
}

export function pendingCount(file) {
  return readQueue(file).entries.length;
}

function writeAtomic(file, lines) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, lines.length ? lines.join('\n') + '\n' : '');
  renameSync(tmp, file);
}

function tryLock(lock) {
  try {
    return openSync(lock, 'wx');
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try {
      if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS * 4) {
        unlinkSync(lock);
        return openSync(lock, 'wx');
      }
    } catch {
      /* lost the race; treat as busy */
    }
    return null;
  }
}

/**
 * Send queued entries in order. send(entry) -> Promise<{ ok, permanent?, error? }>.
 *
 * Two locks: `<file>.lock` (short, guards appends/renames) and `<file>.flushlock`
 * (held while sending, so only one process sends and order is preserved).
 * Entries being sent live in `<file>.inflight`; it is rewritten after every send so a
 * crash re-sends at most one post, and it is recovered by the next flush.
 */
export async function flush(file, send, opts = {}) {
  const base = file.replace(/\.jsonl$/, '');
  const deadFile = opts.deadFile || `${base}.dead.jsonl`;
  const corruptFile = opts.corruptFile || `${base}.corrupt.jsonl`;
  const inflight = `${file}.inflight`;
  const max = opts.max ?? 50;
  const result = { sent: 0, remaining: 0, dead: 0, error: null };
  if (!existsSync(file) && !existsSync(inflight)) return result;

  const flushLock = `${file}.flushlock`;
  const fd = tryLock(flushLock);
  if (fd === null) {
    result.remaining = pendingCount(file) + pendingCount(inflight);
    result.error = 'another process is flushing';
    return result;
  }
  try {
    // Move the queue aside (a crashed earlier flush may have left an inflight file: keep it first).
    withLock(file, () => {
      const prev = existsSync(inflight) ? readFileSync(inflight, 'utf8') : '';
      const cur = existsSync(file) ? readFileSync(file, 'utf8') : '';
      writeFileSync(`${inflight}.tmp`, prev + (prev && !prev.endsWith('\n') ? '\n' : '') + cur);
      renameSync(`${inflight}.tmp`, inflight);
      if (existsSync(file)) unlinkSync(file);
    });
    const { entries, corrupt } = readQueue(inflight);
    if (corrupt.length) appendFileSync(corruptFile, corrupt.join('\n') + '\n');
    let pending = entries.slice();
    writeAtomic(inflight, pending.map((e) => JSON.stringify(e)));
    let n = 0;
    while (pending.length && n < max) {
      const e = pending[0];
      n++;
      let r;
      try {
        r = await send(e);
      } catch (err) {
        r = { ok: false, error: String(err && err.message ? err.message : err) };
      }
      if (r && r.ok) {
        result.sent++;
        pending = pending.slice(1);
        writeAtomic(inflight, pending.map((x) => JSON.stringify(x)));
        continue;
      }
      const failed = { ...e, attempts: (e.attempts || 0) + 1, lastError: (r && r.error) || 'unknown error', lastTriedAt: new Date().toISOString() };
      if ((r && r.permanent) || failed.attempts >= MAX_ATTEMPTS) {
        appendFileSync(deadFile, JSON.stringify(failed) + '\n');
        result.dead++;
        pending = pending.slice(1);
        writeAtomic(inflight, pending.map((x) => JSON.stringify(x)));
        continue;
      }
      pending = [failed, ...pending.slice(1)];
      result.error = failed.lastError;
      break; // preserve ordering: don't send later posts before this one
    }
    // Put unsent entries back in front of anything queued meanwhile.
    withLock(file, () => {
      const { entries: added, corrupt: c2 } = readQueue(file);
      if (c2.length) appendFileSync(corruptFile, c2.join('\n') + '\n');
      const all = [...pending, ...added];
      writeAtomic(file, all.map((x) => JSON.stringify(x)));
      unlinkSync(inflight);
      result.remaining = all.length;
    });
    return result;
  } finally {
    closeSync(fd);
    try {
      unlinkSync(flushLock);
    } catch {
      /* ignore */
    }
  }
}
