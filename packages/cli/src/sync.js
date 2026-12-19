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
import { refreshRadar, cachedSalt, readRadar } from './radar.js';

const projectKeysOf = (gd) => readRadar(gd)?.repo?.projectKeys;

const LOCK_STALE_MS = 60_000;
/** Forced syncs (intent, pre-push) wait this long for a running background sync. */
export const LOCK_WAIT_MS = 10_000;
/** Upserts per ingest request; bigger deltas go out as several requests (D33 limits). */
export const MAX_HUNKS_PER_INGEST = 500;
/** Whole-sync time budget in the pre-push hook: git must never stall on Airspace (D36). */
export const PRE_PUSH_BUDGET_MS = 5_000;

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

export function clientFor(repo, { fetchImpl, timeoutMs, retry, deadline } = {}) {
  return createClient({ ...repo.creds, fetchImpl, timeoutMs, retry, deadline, userAgent: 'airspace-cli/0.1' });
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

function tryLock(file) {
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch {
    let age = Infinity;
    try {
      age = Date.now() - fs.statSync(file).mtimeMs; // real clock: the lock is about real processes
    } catch {
      return false; // vanished between open and stat: try again next round
    }
    if (age < LOCK_STALE_MS) return false;
    fs.rmSync(file, { force: true });
    return false;
  }
}

/**
 * Exclusive lock so a hook-triggered background sync and a manual one never interleave.
 * `waitMs` > 0 polls for the lock instead of giving up (forced syncs must not be lost).
 */
async function withLock(gd, fn, { waitMs = 0 } = {}) {
  const file = `${stateDir(gd)}/sync.lock`;
  fs.mkdirSync(stateDir(gd), { recursive: true });
  const until = Date.now() + waitMs;
  while (!tryLock(file)) {
    if (Date.now() >= until) return { status: 'busy' };
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * Start a detached `airspace sync` and return at once (git hooks, Claude Code
 * PostToolUse, the pre-edit keep-alive). `after` delays it (trailing edge of the
 * debounce window).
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
 * @param {boolean} [o.force] skip the debounce, wait for a running sync, send even when nothing changed
 * @param {string} [o.toSha] sync exactly this commit (pre-push) instead of the working tree
 * @param {string} [o.remoteBranch] branch name on the remote (pre-push; App 2 asks /clear with it)
 * @param {number} [o.budgetMs] whole-sync time budget: short timeouts, no 429 retry (pre-push)
 * @param {boolean} [o.background] when debounced, schedule the trailing sync in a detached process
 * @param {typeof fetch} [o.fetchImpl]
 * @returns {Promise<{status:'synced'|'unchanged'|'heartbeat'|'debounced'|'busy'|'detached'|'base-branch'|'not-configured'|'offline', ...}>}
 */
export async function sync({ cwd, env = process.env, now = Date.now(), force = false, toSha, remoteBranch, budgetMs, background = false, fetchImpl, bin } = {}) {
  const started = Date.now();
  const repo = loadRepo(cwd, env);
  const { root, gitDir: gd, cfg } = repo;
  if (!repo.creds.server || !repo.creds.token) {
    return { status: 'not-configured', message: 'No server/token for this repo; run `airspace init --server <url> --token-stdin`.' };
  }
  const branch = currentBranch(root);
  if (!branch) return { status: 'detached', message: 'Detached HEAD: nothing to sync.' };
  // The target branch is where work lands, not work in progress: it never becomes a session.
  if (branch === cfg.baseBranch) return { status: 'base-branch', message: `On the base branch ${branch}: nothing to sync.` };

  const patch = remoteBranch ? { remoteBranch } : {};
  const { session } = upsertSession(gd, branch, patch, { now, env, gitUser: gitUserName(root), projectKeys: projectKeysOf(gd) });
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

  const deadline = budgetMs != null ? started + budgetMs : undefined;
  const waitMs = force ? Math.min(LOCK_WAIT_MS, budgetMs != null ? Math.max(0, budgetMs - 1000) : LOCK_WAIT_MS) : 0;
  return withLock(
    gd,
    () => {
      // Read session and sync state again inside the lock: a sync that ran while we waited
      // moved seq on (a stale prevSeq would cost a 409 round trip) and `intent` may have
      // changed the session.
      const fresh = upsertSession(gd, branch, patch, { now, env, gitUser: gitUserName(root), projectKeys: projectKeysOf(gd) }).session;
      return doSync({ repo, session: fresh, st: readSyncState(gd, fresh.id), now, force, toSha, fetchImpl, deadline });
    },
    { waitMs },
  );
}

async function doSync({ repo, session, st, now, force, toSha, fetchImpl, deadline }) {
  const { root, gitDir: gd, cfg } = repo;
  const client =
    deadline != null
      ? clientFor(repo, { fetchImpl, timeoutMs: Math.max(500, deadline - Date.now()), retry: false, deadline })
      : clientFor(repo, { fetchImpl });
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
        // Only an explicit "unknown session" (expired/purged) means: send everything again.
        // Any other 404 (wrong URL/route) is an error, not a reason to resend on every heartbeat.
        if (!(e instanceof ApiError) || e.status !== 404 || e.body?.error !== 'unknown_session') throw e;
        full = true;
        d = hunkDelta({}, meta);
      }
    }

    // One logical sync may need several requests (MAX_HUNKS_PER_INGEST); seq chains them.
    const sendAll = async (isFull, delta, startSeq) => {
      const chunks = [];
      for (let i = 0; i < delta.upsert.length; i += MAX_HUNKS_PER_INGEST) chunks.push(delta.upsert.slice(i, i + MAX_HUNKS_PER_INGEST));
      if (!chunks.length) chunks.push([]);
      let seq = startSeq;
      let res;
      let requests = 0;
      const post = async (upsert, first) => {
        try {
          requests += 1;
          res = await client.ingest({
            repoId,
            session: sess,
            seq: seq + 1,
            prevSeq: seq,
            full: isFull && first,
            hunks: { upsert, remove: !isFull && first ? delta.remove : [] },
          });
          seq += 1;
        } catch (e) {
          // 413 too_large (big identifier lists can pass the byte limit): split and retry.
          if (!(e instanceof ApiError) || e.status !== 413 || upsert.length < 2) throw e;
          await post(upsert.slice(0, upsert.length >> 1), first);
          await post(upsert.slice(upsert.length >> 1), false);
        }
      };
      for (let i = 0; i < chunks.length; i++) await post(chunks[i], i === 0);
      return { res, seq, requests };
    };

    let sentFull = full;
    let out;
    try {
      out = await sendAll(full, d, full ? 0 : (st.seq ?? 0));
    } catch (e) {
      // The server lost track of this session's hunks (seq mismatch): send everything once.
      if (!(e instanceof ApiError) || e.status !== 409) throw e;
      d = hunkDelta({}, meta);
      sentFull = true;
      out = await sendAll(true, d, 0);
    }
    const { res } = out;
    const next = {
      seq: out.seq,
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
    let radarFetched = false;
    try {
      radarFetched = (await refreshRadar(client, gd, repoId, { knownVersion: res.radarVersion ?? null, now })).fetched;
    } catch (e) {
      // The sync itself landed; a radar refresh that ran out of time is retried next sync.
      if (!(e instanceof ApiError && e.network)) throw e;
    }
    return {
      status: 'synced',
      sent: { upsert: d.upsert.length, remove: sentFull ? 0 : d.remove.length, full: sentFull },
      requests: out.requests,
      headSha: head,
      dirty,
      radarVersion: res.radarVersion ?? null,
      radarFetched,
    };
  } catch (e) {
    if (e instanceof ApiError && e.network) return { status: 'offline', message: e.message };
    throw e;
  }
}
