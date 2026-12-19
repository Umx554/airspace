// sync.js — `airspace sync`: diff vs merge-base, delta vs last sync, debounce
// (≥ syncIntervalSec between syncs, FR2), forced sync of the pushed SHA (pre-push).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { readRepoConfig, readCredentials, readJson, writeJson, statePath, stateDir } from './config.js';
import { repoRoot, gitDir, currentBranch, headSha, baseRef, mergeBase, isDirty, git } from './git.js';
import { collectHunks, hunkDelta } from './hunks.js';
import { upsertSession, sessionPayload } from './session.js';
import { createClient, ApiError } from './client.js';
import { refreshRadar, cachedSalt } from './radar.js';

const LOCK_STALE_MS = 60_000;

/** Everything a command needs about the repo it runs in; throws with a helpful message. */
export function loadRepo(cwd, env = process.env, { requireConfig = true } = {}) {
  const root = repoRoot(cwd);
  if (!root) throw new Error('Not inside a git repository.');
  const gd = gitDir(root);
  const cfg = readRepoConfig(root);
  if (!cfg && requireConfig) throw new Error('No .airspace.json here. Run `airspace init` first.');
  const creds = cfg ? readCredentials(cfg.repoId, env) : { server: null, token: null };
  return { root, gitDir: gd, cfg, creds };
}

export function clientFor(repo, { fetchImpl } = {}) {
  return createClient({ ...repo.creds, fetchImpl, userAgent: 'airspace-cli/0.1' });
}

export function readSyncState(gd, sessionId) {
  const all = readJson(statePath(gd, 'sync'), {}) ?? {};
  return all[sessionId] ?? { seq: 0, hunks: {} };
}

function writeSyncState(gd, sessionId, st) {
  const file = statePath(gd, 'sync');
  const all = readJson(file, {}) ?? {};
  all[sessionId] = st;
  writeJson(file, all);
}

const sha1 = (v) => crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex');

function gitUserName(root) {
  const n = git(root, ['config', 'user.name'], { allowFail: true });
  return n ? n.trim() || null : null;
}

/** Exclusive lock so a hook-triggered background sync and a manual one never interleave. */
function withLock(gd, now, fn) {
  const file = `${stateDir(gd)}/sync.lock`;
  fs.mkdirSync(stateDir(gd), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(file, 'wx');
  } catch {
    let age = Infinity;
    try {
      age = now - fs.statSync(file).mtimeMs;
    } catch {
      /* vanished */
    }
    if (age < LOCK_STALE_MS) return { status: 'busy' };
    fs.rmSync(file, { force: true });
    try {
      fd = fs.openSync(file, 'wx');
    } catch {
      return { status: 'busy' };
    }
  }
  fs.writeSync(fd, String(process.pid));
  fs.closeSync(fd);
  const release = () => fs.rmSync(file, { force: true });
  return Promise.resolve()
    .then(fn)
    .finally(release);
}

/**
 * Start a detached `airspace sync` and return at once (git hooks, Claude Code
 * PostToolUse). `after` delays it (trailing edge of the debounce window).
 */
export function spawnBackgroundSync({ root, env = process.env, after = 0, force = false, background = false, bin = process.argv[1] }) {
  const args = [bin, 'sync', '--quiet'];
  if (after > 0) args.push('--after', String(Math.ceil(after)));
  if (background) args.push('--background'); // a debounced child may schedule the trailing sync
  if (force) args.push('--force');
  const child = spawn(process.execPath, args, { cwd: root, env, detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}

/**
 * One sync.
 * @param {object} o
 * @param {string} o.cwd
 * @param {object} [o.env]
 * @param {number} [o.now]
 * @param {boolean} [o.force] skip the debounce and send even when nothing changed
 * @param {string} [o.toSha] sync exactly this commit (pre-push) instead of the working tree
 * @param {boolean} [o.background] when debounced, schedule the trailing sync in a detached process
 * @param {typeof fetch} [o.fetchImpl]
 * @returns {Promise<{status:'synced'|'unchanged'|'heartbeat'|'debounced'|'busy'|'detached'|'not-configured'|'offline', ...}>}
 */
export async function sync({ cwd, env = process.env, now = Date.now(), force = false, toSha, background = false, fetchImpl, bin } = {}) {
  const repo = loadRepo(cwd, env);
  const { root, gitDir: gd, cfg } = repo;
  if (!repo.creds.server || !repo.creds.token) {
    return { status: 'not-configured', message: 'No server/token for this repo; run `airspace init --server <url> --token-stdin`.' };
  }
  const branch = currentBranch(root);
  if (!branch) return { status: 'detached', message: 'Detached HEAD: nothing to sync.' };

  const { session } = upsertSession(gd, branch, {}, { now, env, gitUser: gitUserName(root) });
  const st = readSyncState(gd, session.id);
  const intervalMs = Math.max(0, Number(env.AIRSPACE_SYNC_INTERVAL_MS ?? cfg.syncIntervalSec * 1000));

  const since = now - (st.lastAttemptAt ?? 0);
  if (!force && since < intervalMs) {
    const wait = intervalMs - since;
    const pending = readJson(statePath(gd, 'pending'), {}) ?? {};
    let scheduled = pending.scheduledFor && pending.scheduledFor > now;
    if (background && !scheduled) {
      spawnBackgroundSync({ root, env, after: wait, bin });
      scheduled = true;
    }
    writeJson(statePath(gd, 'pending'), { since: pending.since ?? now, scheduledFor: scheduled ? now + wait : null });
    return { status: 'debounced', retryInMs: wait, scheduled: !!scheduled };
  }

  const locked = await withLock(gd, now, () => doSync({ repo, session, st, branch, now, force, toSha, fetchImpl }));
  return locked;
}

async function doSync({ repo, session, st, branch, now, force, toSha, fetchImpl }) {
  const { root, gitDir: gd, cfg } = repo;
  const client = clientFor(repo, { fetchImpl });
  const repoId = cfg.repoId;
  const target = toSha ?? 'HEAD';
  const head = toSha ?? headSha(root);
  const ref = baseRef(root, cfg.baseBranch);
  // No base branch yet (fresh repo, never fetched): compare against HEAD, i.e. uncommitted work only.
  const mb = (ref && head ? mergeBase(root, ref, target) : null) ?? head;
  const dirty = toSha ? false : isDirty(root);
  const attempt = { ...st, lastAttemptAt: now };
  writeSyncState(gd, session.id, attempt);

  try {
    let salt = cachedSalt(gd);
    if (!salt) {
      await refreshRadar(client, gd, repoId, { force: true, now });
      salt = cachedSalt(gd);
    }
    const { meta } = mb
      ? collectHunks({ root, mergeBaseSha: mb, toSha, salt, generatedGlobs: cfg.generatedGlobs, lockfiles: cfg.lockfiles })
      : { meta: [] };
    const sess = sessionPayload(session, { baseSha: mb, headSha: head, dirty, baseBranch: cfg.baseBranch });
    const sessHash = sha1(sess);
    let full = !st.seq;
    let d = hunkDelta(full ? {} : st.hunks, meta);
    const unchanged = !full && !d.upsert.length && !d.remove.length && sessHash === st.sessionHash;

    if (unchanged && !force) {
      const hbMs = Number(cfg.heartbeatSec) * 1000;
      if (now - (st.lastHeartbeatAt ?? 0) < hbMs) return { status: 'unchanged', radarVersion: st.radarVersion };
      try {
        const res = await client.heartbeat({ repoId, sessionId: session.id });
        writeSyncState(gd, session.id, { ...attempt, lastHeartbeatAt: now, radarVersion: res.radarVersion ?? st.radarVersion });
        await refreshRadar(client, gd, repoId, { knownVersion: res.radarVersion ?? null, now });
        return { status: 'heartbeat', radarVersion: res.radarVersion };
      } catch (e) {
        // The server no longer knows this session (expired/purged): send everything again.
        if (!(e instanceof ApiError) || e.status !== 404) throw e;
        full = true;
        d = hunkDelta({}, meta);
      }
    }

    const send = async (isFull, delta, prevSeq) =>
      client.ingest({
        repoId,
        session: sess,
        seq: prevSeq + 1,
        prevSeq,
        full: isFull,
        hunks: { upsert: delta.upsert, remove: isFull ? [] : delta.remove },
      });

    let seq = full ? 0 : (st.seq ?? 0);
    let res;
    let sentFull = full;
    try {
      res = await send(full, d, seq);
    } catch (e) {
      // The server lost track of this session's hunks (seq mismatch): send everything once.
      if (!(e instanceof ApiError) || e.status !== 409) throw e;
      d = hunkDelta({}, meta);
      seq = 0;
      sentFull = true;
      res = await send(true, d, seq);
    }
    const next = {
      seq: seq + 1,
      hunks: d.next,
      baseSha: mb,
      headSha: head,
      dirty,
      sessionHash: sessHash,
      lastAttemptAt: now,
      lastSyncAt: now,
      lastHeartbeatAt: now,
      radarVersion: res.radarVersion ?? null,
    };
    writeSyncState(gd, session.id, next);
    fs.rmSync(statePath(gd, 'pending'), { force: true });
    const r = await refreshRadar(client, gd, repoId, { knownVersion: res.radarVersion ?? null, now });
    return {
      status: 'synced',
      sent: { upsert: d.upsert.length, remove: sentFull ? 0 : d.remove.length, full: sentFull },
      headSha: head,
      dirty,
      radarVersion: res.radarVersion ?? null,
      radarFetched: r.fetched,
    };
  } catch (e) {
    if (e instanceof ApiError && e.network) return { status: 'offline', message: e.message };
    throw e;
  }
}
