// P2.4 radar cache — .git/airspace/radar.json, refetched only when the version changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HAS_GIT, makeOrigin, cli, tmpDir, startMock, sh, editLines, reqs, initClone, cleanEnv } from './helpers.js';
import { sync } from '../src/sync.js';
import { refreshRadar, readRadar, cachedSalt } from '../src/radar.js';

const skip = !HAS_GIT && 'git not installed';

test('refreshRadar: no request when the known version equals the cache; since= → unchanged', async () => {
  const gd = tmpDir();
  const calls = [];
  let version = 4;
  const client = {
    radar: async (repo, since) => {
      calls.push(since);
      return since === version ? { unchanged: true, version } : { version, repo: { id: repo, salt: 's' }, sessions: [{ id: 'x' }] };
    },
  };
  const a = await refreshRadar(client, gd, 'r', { now: 1 });
  assert.deepEqual([a.fetched, a.changed], [true, true]);
  assert.deepEqual(calls, [undefined]);
  assert.equal(cachedSalt(gd), 's');
  const b = await refreshRadar(client, gd, 'r', { knownVersion: 4, now: 2 });
  assert.deepEqual([b.fetched, b.changed], [false, false]);
  assert.equal(calls.length, 1, 'no refetch when version unchanged');
  const c = await refreshRadar(client, gd, 'r', { now: 3 });
  assert.deepEqual([c.fetched, c.changed], [true, false]);
  assert.deepEqual(calls, [undefined, 4]);
  assert.equal(readRadar(gd).checkedAt, 3);
  assert.equal(readRadar(gd).fetchedAt, 1);
  version = 5;
  const d = await refreshRadar(client, gd, 'r', { knownVersion: 5, now: 4 });
  assert.deepEqual([d.fetched, d.changed], [true, true]);
  assert.equal(readRadar(gd).version, 5);
  const f = await refreshRadar(client, gd, 'r', { force: true, now: 5 });
  assert.equal(f.changed, true);
  assert.equal(calls.at(-1), undefined, 'force asks for the full radar');
});

test('sync refetches the radar only when another session changed it', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const a = o.clone('alice', 'feat/AIR-1-a');
  const b = o.clone('bob', 'feat/AIR-2-b');
  const cfgA = tmpDir();
  const cfgB = tmpDir();
  await initClone(a, { url, configDir: cfgA });
  await initClone(b, { url, configDir: cfgB, token: 'tok-bravo-123456' });
  const envA = { ...cleanEnv(), AIRSPACE_CONFIG_DIR: cfgA, AIRSPACE_KIND: 'agent' };
  const envB = { ...cleanEnv(), AIRSPACE_CONFIG_DIR: cfgB, AIRSPACE_KIND: 'agent' };
  const radarGets = () => reqs(m, '/radar').length;

  editLines(a, 'src/engine.c', 10, 10, ['int a_ten = 1;']);
  let now = 1e9;
  await sync({ cwd: a, env: envA, now });
  const gdA = sh(a, ['rev-parse', '--absolute-git-dir']);
  const cache = path.join(gdA, 'airspace', 'radar.json');
  assert.ok(fs.existsSync(cache));
  const v1 = readRadar(gdA).version;
  // A's own ingest bumped the version; its cache already has it (ingest → radar once).
  const g1 = radarGets();

  // Nothing changed anywhere: heartbeat/unchanged paths do not fetch.
  now += 31_000;
  assert.equal((await sync({ cwd: a, env: envA, now })).status, 'unchanged');
  assert.equal(radarGets(), g1);
  const st = await cli(['status', '--cached'], { cwd: a, env: envA });
  assert.equal(st.code, 0);
  assert.equal(radarGets(), g1, 'status --cached never touches the network');

  // `status` asks with since=<cached version>: the server says unchanged, the cache is kept.
  await cli(['status'], { cwd: a, env: envA });
  const last = reqs(m, '/radar').at(-1);
  assert.equal(last.query, `?repo=local%2Forigin&since=${v1}`);
  assert.equal(readRadar(gdA).version, v1);

  // B syncs → version moves → A's next ingest reports a new version → one fetch.
  editLines(b, 'src/engine.c', 40, 40, ['int b_forty = 1;']);
  await sync({ cwd: b, env: envB, now });
  now += 31_000;
  editLines(a, 'src/engine.c', 11, 11, ['int a_eleven = 1;']);
  const before = radarGets();
  await sync({ cwd: a, env: envA, now });
  assert.equal(radarGets(), before + 1);
  const r = readRadar(gdA);
  assert.ok(r.version > v1);
  assert.deepEqual(r.sessions.map((s) => s.branch).sort(), ['feat/AIR-1-a', 'feat/AIR-2-b']);
});
