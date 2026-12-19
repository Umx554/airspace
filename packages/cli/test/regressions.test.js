// Regression tests for the PR #58 review (blocking 1–3 and the non-blocking findings).
// Where it matters these drive real `git push` through the hooks `init` installs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { HAS_GIT, makeOrigin, cli, tmpDir, startMock, sh, write, read, editLines, reqs, initClone, cleanEnv } from './helpers.js';
import { sync } from '../src/sync.js';
import { pushedRef, readableIds } from '../src/index.js';
import { keepAlive, preEdit, touchedRange } from '../src/hook.js';
import { installWrapper } from '../src/install.js';
import { LIMITS } from '../dev/mock-server.js';

const run = promisify(execFile);
const skip = !HAS_GIT && 'git not installed';
const HAS_PY = spawnSync('python3', ['--version']).status === 0;
const BIN = path.join(import.meta.dirname, '..', 'src', 'bin.js');
const Z = '0'.repeat(40);

const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };

/** Clone + init with real git hooks (no Claude hooks) against the mock. */
async function hookedClone(t, { branch = 'feat/AIR-3-z', name = 'gil' } = {}) {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone(name, branch);
  const configDir = tmpDir();
  const env = { ...cleanEnv(), ...GIT_ENV, AIRSPACE_CONFIG_DIR: configDir, AIRSPACE_KIND: 'agent', AIRSPACE_LABEL: `${name}-claude`, AIRSPACE_SYNC_INTERVAL_MS: '0' };
  const r = await cli(['init', '--server', url, '--token-stdin', '--no-claude', '--repo-id', 'local/origin'], { cwd: repo, env, stdin: 'tok-alpha-123456' });
  assert.equal(r.code, 0, r.err);
  return { m, url, repo, env };
}

/** git in a subprocess without blocking this process's event loop (the mock lives here). */
const gitAsync = (cwd, args, env) => run('git', args, { cwd, env, encoding: 'utf8' });

const clearanceOf = async (repo, env) => JSON.parse((await cli(['clearance', '--json'], { cwd: repo, env })).out);

// ---------- blocking 1: the pre-push / intent sync must not be lost ----------

test('pushedRef: refs/heads/<branch>, literal HEAD, or a ref at HEAD; remote name kept', () => {
  const sha = 'a'.repeat(40);
  assert.deepEqual(pushedRef(`refs/heads/feat ${sha} refs/heads/feat ${Z}\n`, 'feat', 'x'), { sha, remoteBranch: 'feat' });
  assert.deepEqual(pushedRef(`HEAD ${sha} refs/heads/review ${Z}\n`, 'feat', 'x'), { sha, remoteBranch: 'review' });
  assert.deepEqual(pushedRef(`refs/heads/alias ${sha} refs/tags/v1 ${Z}\n`, 'feat', sha), { sha, remoteBranch: null });
  assert.equal(pushedRef(`(delete) ${Z} refs/heads/feat ${sha}\n`, 'feat', sha), null);
  assert.equal(pushedRef(`refs/heads/other ${'b'.repeat(40)} refs/heads/other ${Z}\n`, 'feat', sha), null);
  assert.equal(pushedRef('', 'feat', sha), null);
});

test('git commit && git push origin HEAD with untracked files: clearance has no RESYNC', { skip }, async (t) => {
  const { m, repo, env } = await hookedClone(t);
  assert.equal((await cli(['intent', 'tune retries'], { cwd: repo, env })).code, 0);
  write(repo, 'scratch.txt', 'untracked, so every working-tree sync is dirty\n');
  editLines(repo, 'src/engine.c', 10, 10, ['int committed = 1;']);
  await gitAsync(repo, ['commit', '-qam', 'change'], env); // post-commit: background sync (dirty)
  const sha = sh(repo, ['rev-parse', 'HEAD']);
  const push = await gitAsync(repo, ['push', '-q', '-u', 'origin', 'HEAD'], env); // at once
  assert.match(push.stderr, new RegExp(`airspace: synced ${sha.slice(0, 7)} for merge clearance`));
  const v = await clearanceOf(repo, env);
  assert.ok(!v.reasons.some((r) => r.code === 'RESYNC'), JSON.stringify(v));
  const clean = reqs(m, '/ingest').filter((r) => r.json.session.headSha === sha && r.json.session.dirty === false);
  assert.ok(clean.length >= 1);
});

test('forced syncs wait for a running sync instead of giving up; state is re-read inside the lock', { skip }, async (t) => {
  const { m, repo, env } = await hookedClone(t);
  editLines(repo, 'src/engine.c', 5, 5, ['int five = 5;']);
  const gd = sh(repo, ['rev-parse', '--absolute-git-dir']);
  const lock = path.join(gd, 'airspace', 'sync.lock');
  // A "background sync" holds the lock for 600 ms.
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '1');
  setTimeout(() => fs.rmSync(lock, { force: true }), 600);
  assert.equal((await sync({ cwd: repo, env, now: Date.now() })).status, 'busy', 'unforced: skip');
  const t0 = Date.now();
  const forced = await sync({ cwd: repo, env, now: Date.now(), force: true });
  assert.equal(forced.status, 'synced');
  assert.ok(Date.now() - t0 >= 400, 'it waited');
  // Two forced syncs at once: both land, chained by seq (no stale prevSeq → no 409/full resend).
  editLines(repo, 'src/engine.c', 30, 30, ['int thirty = 30;']);
  const [a, b] = await Promise.all([sync({ cwd: repo, env, now: Date.now(), force: true }), sync({ cwd: repo, env, now: Date.now(), force: true })]);
  assert.deepEqual([a.status, b.status], ['synced', 'synced']);
  const seqs = reqs(m, '/ingest').map((r) => [r.json.prevSeq, r.json.seq, r.json.full]);
  assert.deepEqual(seqs, [
    [0, 1, true],
    [1, 2, false],
    [2, 3, false],
  ]);
});

test('intent text is not lost when a background sync is running', { skip }, async (t) => {
  const { m, repo, env } = await hookedClone(t);
  const gd = sh(repo, ['rev-parse', '--absolute-git-dir']);
  const lock = path.join(gd, 'airspace', 'sync.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '1');
  setTimeout(() => fs.rmSync(lock, { force: true }), 500);
  const r = await cli(['intent', 'Add jitter to retry backoff'], { cwd: repo, env });
  assert.match(r.out, /Synced: full/);
  assert.equal(m.radar('local/origin').sessions[0].intent, 'Add jitter to retry backoff');
});

test('a held lock during git push: pre-push waits and syncs the pushed SHA', { skip }, async (t) => {
  const { repo, env } = await hookedClone(t);
  editLines(repo, 'src/engine.c', 12, 12, ['int twelve = 12;']);
  await gitAsync(repo, ['commit', '-qam', 'c'], { ...env, AIRSPACE_SYNC_INTERVAL_MS: '999999' });
  const gd = sh(repo, ['rev-parse', '--absolute-git-dir']);
  const lock = path.join(gd, 'airspace', 'sync.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '1');
  setTimeout(() => fs.rmSync(lock, { force: true }), 1000);
  const push = await gitAsync(repo, ['push', '-q', 'origin', 'HEAD'], env);
  assert.match(push.stderr, /airspace: synced [0-9a-f]{7} for merge clearance/);
  assert.equal((await clearanceOf(repo, env)).verdict, 'CLEARED');
});

test('pre-push never stalls git: an unresponsive server costs at most the budget', { skip }, async (t) => {
  const { repo, env } = await hookedClone(t);
  const sockets = new Set();
  const black = net.createServer((sock) => sockets.add(sock)); // accepts, never answers
  await new Promise((r) => black.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const sock of sockets) sock.destroy(); // close() would wait for them forever
    return new Promise((r) => black.close(r));
  });
  const gd = sh(repo, ['rev-parse', '--absolute-git-dir']);
  fs.rmSync(path.join(gd, 'airspace', 'radar.json'), { force: true }); // no cached salt: radar first
  const sha = sh(repo, ['rev-parse', 'HEAD']);
  const t0 = Date.now();
  const r = await cli(['hook-git', 'pre-push', 'origin', 'x'], {
    cwd: repo,
    env: { ...env, AIRSPACE_SERVER: `http://127.0.0.1:${black.address().port}/public/x`, AIRSPACE_PRE_PUSH_BUDGET_MS: '1500' },
    stdin: `HEAD ${sha} refs/heads/feat/AIR-3-z ${Z}\n`,
  });
  const took = Date.now() - t0;
  assert.equal(r.code, 0);
  assert.match(r.err, /could not sync .*unreachable \((timeout|time budget used up)\)/);
  assert.ok(took < 3500, `took ${took} ms`);
});

// ---------- blocking 2: init must never break git push ----------

test('an existing sh pre-push ending in exit 0 still runs ours, and still gets its stdin', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone('hal', 'feat/AIR-4-h');
  const seen = path.join(tmpDir(), 'stdin.txt');
  fs.writeFileSync(path.join(repo, '.git/hooks/pre-push'), `#!/bin/sh\ncat > '${seen}'\nexit 0\n`, { mode: 0o755 });
  const env = { ...cleanEnv(), ...GIT_ENV, AIRSPACE_CONFIG_DIR: tmpDir(), AIRSPACE_KIND: 'agent' };
  await cli(['init', '--server', url, '--token-stdin', '--no-claude', '--repo-id', 'local/origin'], { cwd: repo, env, stdin: 'tok-alpha-123456' });
  const sha = sh(repo, ['rev-parse', 'HEAD']);
  await gitAsync(repo, ['push', '-q', 'origin', 'HEAD'], env);
  assert.match(read(path.dirname(seen), 'stdin.txt'), new RegExp(`^HEAD ${sha} refs/heads/feat/AIR-4-h ${Z}\\n$`), 'user hook got the ref list');
  assert.ok(reqs(m, '/ingest').some((r) => r.json.session.headSha === sha && !r.json.session.dirty), 'our sync ran');
});

test('a Python pre-push is left alone and git push still works', { skip: skip || (!HAS_PY && 'python3 not installed') }, async () => {
  const o = makeOrigin();
  const repo = o.clone('ida', 'feat/AIR-6-p');
  const marker = path.join(tmpDir(), 'ran');
  const py = `#!/usr/bin/env python3\nimport sys\nopen(${JSON.stringify(marker)}, 'w').write(sys.stdin.read())\n`;
  fs.writeFileSync(path.join(repo, '.git/hooks/pre-push'), py, { mode: 0o755 });
  const env = { ...cleanEnv(), ...GIT_ENV, AIRSPACE_CONFIG_DIR: tmpDir() };
  const r = await cli(['init', '--no-claude'], { cwd: repo, env });
  assert.match(r.err, /python3 script/);
  await gitAsync(repo, ['push', '-q', 'origin', 'HEAD'], env); // throws if the push is rejected
  assert.match(fs.readFileSync(marker, 'utf8'), /refs\/heads\/feat\/AIR-6-p/);
});

test('the wrapper survives a vanished Node and a moved checkout', () => {
  const dir = tmpDir();
  const nodeDir = path.dirname(process.execPath);
  const { file } = installWrapper(dir, { node: '/nonexistent/node-24.0.0/bin/node', bin: BIN });
  const ok = spawnSync(file, ['--version'], { encoding: 'utf8', env: { PATH: `${nodeDir}:/usr/bin:/bin` } });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^airspace 0\.1\.0/, 'fell back to node on PATH');
  const gone = installWrapper(tmpDir(), { node: process.execPath, bin: '/nonexistent/bin.js' }).file;
  const quiet = spawnSync(gone, ['hook-git', 'post-commit'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  assert.deepEqual([quiet.status, quiet.stdout], [0, ''], 'no CLI anywhere: hooks still exit 0');
  assert.equal(installWrapper(dir, { node: '/nonexistent/node-24.0.0/bin/node', bin: BIN }).changed, false);
});

// ---------- blocking 3: the base branch is not a session ----------

test('on the base branch nothing is synced, intent refuses, the server rejects it too', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone('jo'); // stays on main
  const configDir = tmpDir();
  await initClone(repo, { url, configDir });
  const env = { ...cleanEnv(), AIRSPACE_CONFIG_DIR: configDir, AIRSPACE_KIND: 'agent' };
  editLines(repo, 'src/engine.c', 3, 3, ['int on_main = 1;']);
  assert.equal((await sync({ cwd: repo, env, now: 1e9, force: true })).status, 'base-branch');
  const i = await cli(['intent', 'x'], { cwd: repo, env });
  assert.equal(i.code, 64);
  assert.match(i.err, /base branch main/);
  const p = await cli(['hook-git', 'pre-push'], { cwd: repo, env, stdin: `refs/heads/main ${sh(repo, ['rev-parse', 'HEAD'])} refs/heads/main ${Z}\n` });
  assert.deepEqual([p.code, p.err], [0, '']);
  assert.equal(reqs(m, '/ingest').length, 0);
  assert.equal(m.radar('local/origin').sessions.length, 0);
  const st = await cli(['status'], { cwd: repo, env });
  assert.match(st.out, /You: no session on this branch yet/);
});

// ---------- non-blocking findings ----------

test('heartbeat: only 404 unknown_session triggers a full resend; other 404s are errors', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone('kim', 'feat/AIR-8-k');
  const configDir = tmpDir();
  await initClone(repo, { url, configDir });
  const env = { ...cleanEnv(), AIRSPACE_CONFIG_DIR: configDir, AIRSPACE_KIND: 'agent' };
  editLines(repo, 'src/engine.c', 3, 3, ['int x = 3;']);
  await sync({ cwd: repo, env, now: 1e9 });
  const n = reqs(m, '/ingest').length;
  await assert.rejects(sync({ cwd: repo, env: { ...env, AIRSPACE_SERVER: `${url}/wrong` }, now: 1e9 + 400_000 }), /404/);
  assert.equal(reqs(m, '/ingest').length, n, 'no full resend on a wrong route');
});

test('keep-alive: a long read-only stretch starts one background sync, throttled', () => {
  const sd = tmpDir();
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ args, opts });
    return { unref() {} };
  };
  const base = { root: '/r', sd, heartbeatSec: 300, spawnImpl };
  assert.equal(keepAlive({ ...base, st: { lastAttemptAt: 1e9 }, now: 1e9 + 299_000 }), false, 'not due');
  assert.equal(keepAlive({ ...base, st: { lastAttemptAt: 1e9 }, now: 1e9 + 301_000 }), true);
  assert.deepEqual(calls[0].args.slice(1), ['sync', '--quiet', '--background']);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(keepAlive({ ...base, st: { lastAttemptAt: 1e9 }, now: 1e9 + 330_000 }), false, 'throttled');
  assert.equal(keepAlive({ ...base, st: { lastAttemptAt: 1e9 }, now: 1e9 + 362_000 }), true);
  assert.equal(keepAlive({ ...base, st: null, now: 1e9 }), false, 'no session yet');
  // Wired into the hook: it fires even when there is nothing to nudge about.
  const root = tmpDir();
  fs.mkdirSync(path.join(root, '.git', 'airspace'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/feat/a\n');
  fs.writeFileSync(path.join(root, '.git', 'airspace', 'session.json'), JSON.stringify({ sessions: { 'feat/a': { id: 'me' } } }));
  fs.writeFileSync(path.join(root, '.git', 'airspace', 'sync.json'), JSON.stringify({ me: { lastAttemptAt: 0 } }));
  write(root, 'a.c', 'x\n');
  const before = calls.length;
  assert.equal(preEdit({ tool_name: 'Read', cwd: root, tool_input: { file_path: 'a.c' } }, { now: 1e9, spawnImpl }), '');
  assert.equal(calls.length, before + 1);
});

test('CRLF files: a multi-line old_string is still located exactly', () => {
  const root = tmpDir();
  write(root, 'w.c', 'one\r\ntwo\r\nthree\r\nfour\r\n');
  assert.deepEqual(touchedRange('Edit', { old_string: 'two\nthree' }, path.join(root, 'w.c')), { range: [2, 3], editing: true });
  assert.deepEqual(touchedRange('Edit', { old_string: 'three\r\nfour' }, path.join(root, 'w.c')), { range: [3, 4], editing: true });
});

test('big deltas go out in chunks of ≤ 500 hunks, chained by seq', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone('lou', 'feat/AIR-11-big');
  const configDir = tmpDir();
  await initClone(repo, { url, configDir });
  const env = { ...cleanEnv(), AIRSPACE_CONFIG_DIR: configDir, AIRSPACE_KIND: 'agent' };
  const lines = Array.from({ length: 2400 }, (_, i) => `int big_${i} = ${i};`);
  write(repo, 'src/big.c', lines.join('\n') + '\n');
  sh(repo, ['add', 'src/big.c']);
  sh(repo, ['commit', '-qm', 'big']);
  sh(repo, ['push', '-q', 'origin', 'HEAD:main']);
  sh(repo, ['fetch', '-q', 'origin']);
  write(repo, 'src/big.c', lines.map((l, i) => (i % 2 ? l : `${l} // changed`)).join('\n') + '\n');
  const r = await sync({ cwd: repo, env, now: 1e9 });
  assert.equal(r.status, 'synced');
  assert.equal(r.sent.upsert, 1200);
  assert.equal(r.requests, 3);
  const ing = reqs(m, '/ingest');
  assert.deepEqual(ing.map((x) => [x.json.full, x.json.prevSeq, x.json.hunks.upsert.length]), [
    [true, 0, 500],
    [false, 1, 500],
    [false, 2, 200],
  ]);
  assert.equal(m.radar('local/origin').sessions[0].hunks.length, 1200);
});

test('mock server enforces the D33/D41 contract: token scope, session owner, field whitelist, limits', async (t) => {
  const { m, url } = await startMock({ tokens: ['tok-alpha-123456', 'tok-bravo-123456', 'tok-app2-1234567'] });
  t.after(() => m.close());
  const call = (route, body, token = 'tok-alpha-123456', method = 'POST') =>
    fetch(`${url}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(
      async (r) => [r.status, await r.json()],
    );
  const session = { id: 's-1', kind: 'agent', label: 'a', issueKey: 'AIR-1', intent: 'x', branch: 'feat/a', baseBranch: 'main', baseSha: null, headSha: null, dirty: false, startedAt: 1 };
  const hunk = { path: 'a.c', oldStart: 1, oldLen: 1, newStart: 1, newLen: 1, fp: '0123456789abcdef', ids: ['deadbeefdeadbeef'], ws: false };
  const ingest = (over = {}, token) => call('/ingest', { repoId: 'r1', session, seq: 1, prevSeq: 0, full: true, hunks: { upsert: [hunk], remove: [] }, ...over }, token);
  assert.equal((await ingest())[0], 200);
  // Token bound to r1 on first use.
  assert.deepEqual(await call('/radar?repo=r2', undefined, 'tok-alpha-123456', 'GET'), [403, { error: 'forbidden' }]);
  // Session s-1 belongs to token alpha.
  assert.deepEqual(await ingest({}, 'tok-bravo-123456'), [403, { error: 'forbidden' }]);
  // Source lines (or any non-metadata field) are refused, not stored.
  const bad = await ingest({ hunks: { upsert: [{ ...hunk, added: ['secret()'] }], remove: [] } });
  assert.equal(bad[0], 400);
  assert.ok(bad[1].detail.includes('hunk.added not allowed'));
  assert.equal((await ingest({ session: { ...session, extra: 1 } }))[1].detail[0], 'session.extra not allowed');
  assert.equal((await ingest({ hunks: { upsert: [{ ...hunk, ids: ['NOT-HEX'] }], remove: [] } }))[0], 400);
  // Limits (D41: 5000 hunks / 2 MB per request).
  const many = Array.from({ length: LIMITS.maxHunks + 1 }, (_, i) => ({ ...hunk, oldStart: i + 1 }));
  assert.deepEqual(await ingest({ hunks: { upsert: many, remove: [] } }), [413, { error: 'too_large', maxHunks: 5000, maxBytes: 2097152 }]);
  // Base branch: accepted, not stored. Unknown sessions and routes are told apart.
  const ignored = await ingest({ session: { ...session, id: 's-2', branch: 'main' } });
  assert.deepEqual([ignored[0], ignored[1].ignored], [200, 'base_branch']);
  assert.deepEqual(await call('/heartbeat', { repoId: 'r1', sessionId: 'nope' }), [404, { error: 'unknown_session' }]);
  assert.deepEqual(await call('/nope', {}), [404, { error: 'no_route' }]);
  // App 2's /clear: {repo:'ws/name'} and a refs/heads/ branch.
  const c = await call('/clear', { repo: 'WS/Name', branch: 'refs/heads/feat/a', headSha: null }, 'tok-app2-1234567');
  assert.deepEqual([c[0], c[1].repoId, c[1].branch], [200, 'bitbucket.org/ws/name', 'feat/a']);
  assert.equal((await call('/heartbeat', { repoId: 'r1', sessionId: 's-1' }))[0], 200);
});

test('clearance reasons name branches, not session UUIDs', () => {
  const id = '3608d8d9-1111-4222-8333-444455556666';
  const names = { [id]: 'feat/AIR-2-caps (bob-codex)' };
  assert.equal(readableIds(`Session ${id} must merge first.`, names), 'Session feat/AIR-2-caps (bob-codex) must merge first.');
  assert.equal(readableIds('Session 99999999-1111-4222-8333-444455556666 x', {}), 'Session 99999999 x');
});
