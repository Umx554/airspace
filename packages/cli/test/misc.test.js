// Remaining CLI paths: heartbeat, sync lock, background hooks, client retry, usage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HAS_GIT, makeOrigin, cli, tmpDir, startMock, sh, editLines, reqs, initClone, cleanEnv } from './helpers.js';
import { sync } from '../src/sync.js';
import { createClient, ApiError } from '../src/client.js';

const skip = !HAS_GIT && 'git not installed';

async function setup(t) {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone('erin', 'feat/AIR-9-x');
  const configDir = tmpDir();
  await initClone(repo, { url, configDir });
  const env = { ...cleanEnv(), AIRSPACE_CONFIG_DIR: configDir, AIRSPACE_KIND: 'human', AIRSPACE_LABEL: 'Erin' };
  return { m, url, repo, env };
}

const waitFor = async (pred, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

test('nothing changed: a heartbeat is sent once the heartbeat interval passed', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  editLines(repo, 'src/engine.c', 3, 3, ['int x = 3;']);
  await sync({ cwd: repo, env, now: 1e9 });
  assert.equal((await sync({ cwd: repo, env, now: 1e9 + 60_000 })).status, 'unchanged');
  const hb = await sync({ cwd: repo, env, now: 1e9 + 301_000 });
  assert.equal(hb.status, 'heartbeat');
  assert.equal(reqs(m, '/heartbeat').length, 1);
  assert.equal((await cli(['heartbeat'], { cwd: repo, env })).code, 0);
  assert.equal(reqs(m, '/heartbeat').length, 2);
  // The server forgot the session (expired/purged): the heartbeat 404s and the client resends everything.
  m.repos.get('local/origin').sessions.clear();
  m.repos.get('local/origin').hunks.clear();
  const re = await sync({ cwd: repo, env, now: 1e9 + 700_000 });
  assert.equal(re.status, 'synced');
  assert.equal(re.sent.full, true);
  const last = reqs(m, '/ingest').at(-1).json;
  assert.deepEqual([last.full, last.seq, last.prevSeq], [true, 1, 0]);
  assert.deepEqual(m.radar('local/origin').sessions[0].hunks.map((h) => h.oldStart), [3]);
});

test('a second concurrent sync is refused while the lock is fresh, taken over when stale', { skip }, async (t) => {
  const { repo, env } = await setup(t);
  const gd = sh(repo, ['rev-parse', '--absolute-git-dir']);
  const lock = path.join(gd, 'airspace', 'sync.lock');
  fs.writeFileSync(lock, '123');
  assert.equal((await sync({ cwd: repo, env, now: Date.now(), force: true })).status, 'busy');
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  assert.equal((await sync({ cwd: repo, env, now: Date.now(), force: true })).status, 'synced');
  assert.ok(!fs.existsSync(lock), 'lock released');
});

test('hook-post-edit and post-commit start a background sync that reaches the server', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  editLines(repo, 'src/engine.c', 7, 7, ['int bg = 7;']);
  const bin = path.join(import.meta.dirname, '..', 'src', 'bin.js');
  const { main } = await import('../src/index.js');
  const code = await main(['hook-post-edit'], { cwd: repo, env, stdin: '{}', out: () => {}, err: () => {}, bin });
  assert.equal(code, 0);
  assert.ok(await waitFor(() => reqs(m, '/ingest').length === 1), 'background sync arrived');
  // post-checkout of files (flag 0) does nothing; a branch switch (flag 1) syncs the new branch.
  await main(['hook-git', 'post-checkout', 'a', 'b', '0'], { cwd: repo, env, stdin: '', out: () => {}, err: () => {}, bin });
  sh(repo, ['checkout', '-q', '-b', 'feat/AIR-10-y']);
  await main(['hook-git', 'post-checkout', 'a', 'b', '1'], { cwd: repo, env, stdin: '', out: () => {}, err: () => {}, bin });
  assert.ok(await waitFor(() => reqs(m, '/ingest').length === 2), 'new branch synced');
  assert.equal(reqs(m, '/ingest')[1].json.session.branch, 'feat/AIR-10-y');
  assert.notEqual(reqs(m, '/ingest')[1].json.session.id, reqs(m, '/ingest')[0].json.session.id, 'one session per branch');
  // Outside an Airspace repo the hooks are no-ops.
  assert.equal(await main(['hook-post-edit'], { cwd: tmpDir(), env, stdin: '', out: () => {}, err: () => {}, bin }), 0);
  assert.equal(await main(['hook-git', 'post-commit'], { cwd: tmpDir(), env, stdin: '', out: () => {}, err: () => {}, bin }), 0);
});

test('client: bearer header, query encoding, one retry on 429, typed errors', async () => {
  const seen = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    n++;
    if (n === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '0' } });
    if (url.includes('/clear')) return new Response('{"error":"nope"}', { status: 403 });
    return new Response(JSON.stringify({ unchanged: true, version: 2 }), { status: 200 });
  };
  const c = createClient({ server: 'https://x.example/public/id/', token: 'tok', fetchImpl });
  assert.deepEqual(await c.radar('bitbucket.org/w/r', 2), { unchanged: true, version: 2 });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].url, 'https://x.example/public/id/radar?repo=bitbucket.org%2Fw%2Fr&since=2');
  assert.equal(seen[1].init.headers.authorization, 'Bearer tok');
  await assert.rejects(c.clear({}), (e) => e instanceof ApiError && e.status === 403 && /nope/.test(e.message));
  const down = createClient({ server: 'http://127.0.0.1:9', token: 't', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(down.heartbeat({}), (e) => e.network === true);
  assert.throws(() => createClient({ server: null, token: 't' }), /No Airspace server/);
  assert.throws(() => createClient({ server: 's', token: null }), /No client token/);
});

test('usage: help, version, unknown command, missing flag value', async () => {
  assert.equal((await cli(['--version'])).out, 'airspace 0.1.0 (engine 0.1.0)');
  assert.match((await cli(['help'])).out, /airspace init/);
  assert.equal((await cli([])).code, 64);
  const u = await cli(['frobnicate']);
  assert.equal(u.code, 64);
  assert.match(u.err, /Unknown command: frobnicate/);
  assert.equal((await cli(['intent', '--issue'])).code, 64);
});
