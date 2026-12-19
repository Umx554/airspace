// P2.2 intent (session payload) and P2.3 sync (delta, debounce, pre-push head SHA, privacy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HAS_GIT, makeOrigin, cli, tmpDir, startMock, sh, write, read, editLines, reqs, initClone, cleanEnv } from './helpers.js';
import { sync } from '../src/sync.js';
import { issueFromBranch, normaliseIssueKey, detectKind, defaultLabel, upsertSession, readSessions } from '../src/session.js';
import { hunkDelta, hunkKey, collectHunks } from '../src/hunks.js';
import { METADATA_FIELDS } from '@airspace/engine';

const skip = !HAS_GIT && 'git not installed';

async function setup(t, { branch = 'feat/AIR-7-retry', name = 'alice' } = {}) {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone(name, branch);
  const configDir = tmpDir('airspace-cfg-');
  const r = await initClone(repo, { url, configDir });
  assert.equal(r.code, 0, r.err);
  const env = { AIRSPACE_CONFIG_DIR: configDir, AIRSPACE_KIND: 'agent', AIRSPACE_LABEL: `${name}-claude` };
  return { m, url, o, repo, configDir, env };
}

test('issue keys: from branch names, validated when given', () => {
  assert.equal(issueFromBranch('feat/AIR-7-retry'), 'AIR-7');
  assert.equal(issueFromBranch('PAY-14'), 'PAY-14');
  assert.equal(issueFromBranch('main'), null);
  assert.equal(issueFromBranch('release-2026'), null);
  // Look-alikes are not keys: lower case needs the site's project list, which also filters.
  assert.equal(issueFromBranch('fix/utf-8-decoding'), null);
  assert.equal(issueFromBranch('chore/node-24-upgrade'), null);
  assert.equal(issueFromBranch('chore/NODE-24-upgrade'), null);
  assert.equal(issueFromBranch('air-12_fix'), null);
  assert.equal(issueFromBranch('air-12_fix', { projectKeys: ['AIR', 'PAY'] }), 'AIR-12');
  assert.equal(issueFromBranch('fix/UTF-8', { projectKeys: ['AIR'] }), null);
  assert.equal(issueFromBranch('x/FOO-1-then-AIR-2', { projectKeys: ['AIR'] }), 'AIR-2');
  assert.equal(normaliseIssueKey('air-3'), 'AIR-3');
  assert.equal(normaliseIssueKey(''), null);
  assert.throws(() => normaliseIssueKey('not a key'), /Not a Jira issue key/);
});

test('kind and label come from the agent environment', () => {
  assert.equal(detectKind({}), 'human');
  assert.equal(detectKind({ CLAUDECODE: '1' }), 'agent');
  assert.equal(detectKind({ CURSOR_AGENT: '1' }), 'agent');
  assert.equal(detectKind({ CLAUDECODE: '1', AIRSPACE_KIND: 'human' }), 'human');
  assert.equal(defaultLabel('agent', { CLAUDECODE: '1' }, 'Dana'), 'Dana-claude');
  assert.equal(defaultLabel('agent', { AGENT_NAME: 'x-cursor' }, 'Dana'), 'x-cursor');
  assert.equal(defaultLabel('human', {}, 'Dana'), 'Dana');
});

test('upsertSession keeps id and startedAt, trims and caps intent', () => {
  const gd = tmpDir();
  const a = upsertSession(gd, 'b1', { intent: '  add   retry\njitter ' }, { now: 1000, env: { AIRSPACE_KIND: 'agent', AIRSPACE_LABEL: 'L' } });
  assert.ok(a.created);
  assert.match(a.session.id, /^[0-9a-f-]{36}$/);
  assert.equal(a.session.intent, 'add retry jitter');
  const b = upsertSession(gd, 'b1', { intent: 'x'.repeat(400) }, { now: 2000, env: {} });
  assert.equal(b.created, false);
  assert.equal(b.session.id, a.session.id);
  assert.equal(b.session.startedAt, 1000);
  assert.equal(b.session.kind, 'agent');
  assert.equal(b.session.intent.length, 280);
  assert.equal(Object.keys(readSessions(gd).sessions).length, 1);
  assert.throws(() => upsertSession(gd, 'b2', { kind: 'robot' }, { now: 1, env: {} }), /kind/);
});

test('hunkDelta: upserts new/changed, removes vanished, keyed by path+oldStart', () => {
  const h1 = { path: 'a.c', oldStart: 1, oldLen: 1, newStart: 1, newLen: 1, fp: 'f1' };
  const h2 = { path: 'a.c', oldStart: 9, oldLen: 0, newStart: 10, newLen: 2, fp: 'f2' };
  const first = hunkDelta({}, [h1, h2]);
  assert.equal(first.upsert.length, 2);
  assert.deepEqual(first.remove, []);
  const same = hunkDelta(first.next, [h1, h2]);
  assert.equal(same.upsert.length + same.remove.length, 0);
  const changed = hunkDelta(first.next, [{ ...h1, newLen: 3 }]);
  assert.deepEqual(changed.upsert, [{ ...h1, newLen: 3 }]);
  assert.deepEqual(changed.remove, [{ path: 'a.c', oldStart: 9 }]);
  assert.equal(hunkKey(h1), 'a.c\u00001');
});

test('collectHunks: an un-staged mv is a rename, untracked files are new files, the index is untouched', { skip }, () => {
  const o = makeOrigin();
  const repo = o.clone('erin', 'feat/AIR-5-move');
  const base = sh(repo, ['rev-parse', 'HEAD']);
  fs.renameSync(path.join(repo, 'src/util.py'), path.join(repo, 'src/retry_util.py')); // plain mv, no git mv
  editLines(repo, 'src/retry_util.py', 2, 2, ['    return attempts * 3']);
  write(repo, 'notes/new.txt', 'a\nb\n');
  fs.writeFileSync(path.join(repo, 'blob.dat'), Buffer.from([1, 0, 2]));
  const before = sh(repo, ['status', '--porcelain']);
  const { meta } = collectHunks({ root: repo, mergeBaseSha: base, salt: 's' });
  const byPath = Object.fromEntries(meta.map((h) => [h.path, h]));
  assert.deepEqual(Object.keys(byPath).sort(), ['blob.dat', 'notes/new.txt', 'src/retry_util.py']);
  const mv = byPath['src/retry_util.py'];
  assert.deepEqual([mv.oldPath, mv.rename, mv.oldStart, mv.oldLen], ['src/util.py', true, 2, 1], 'one changed line, not a whole-file delete + add');
  assert.deepEqual([byPath['notes/new.txt'].oldStart, byPath['notes/new.txt'].newLen], [0, 2]);
  assert.equal(byPath['blob.dat'].binary, true);
  assert.equal(sh(repo, ['status', '--porcelain']), before, 'real index unchanged');
  assert.ok(!fs.readdirSync(path.join(repo, '.git', 'airspace')).some((f) => f.startsWith('index.')), 'temp index removed');
});

test('intent creates the session and sends a correct session payload', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  editLines(repo, 'src/engine.c', 10, 12, ['int retry_with_jitter = 1;']);
  const r = await cli(['intent', 'Add jitter to retry backoff', '--issue', 'air-7'], { cwd: repo, env });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Started session [0-9a-f]{8} · agent alice-claude · feat\/AIR-7-retry · AIR-7 · "Add jitter to retry backoff"/);
  assert.match(r.out, /Synced: full 1 hunk\(s\) up/);
  const [ing] = reqs(m, '/ingest');
  const s = ing.json.session;
  const head = sh(repo, ['rev-parse', 'HEAD']);
  assert.match(s.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    { ...s, id: 'ID', startedAt: 'T' },
    {
      id: 'ID',
      kind: 'agent',
      label: 'alice-claude',
      issueKey: 'AIR-7',
      intent: 'Add jitter to retry backoff',
      branch: 'feat/AIR-7-retry',
      baseBranch: 'main',
      baseSha: sh(repo, ['merge-base', 'origin/main', 'HEAD']),
      headSha: head,
      dirty: true,
      startedAt: 'T',
    },
  );
  assert.equal(ing.json.repoId, 'local/origin');
  assert.equal(ing.json.full, true);
  assert.equal(ing.json.seq, 1);
  assert.equal(ing.headers, undefined);

  // Update: same id, new intent, delta (no hunk changes) still sent because the session changed.
  const r2 = await cli(['intent', 'Jitter only for 5xx', '--no-sync'], { cwd: repo, env });
  assert.match(r2.out, /Updated session/);
  assert.equal(reqs(m, '/ingest').length, 1);
  const r3 = await cli(['sync', '--force'], { cwd: repo, env });
  assert.match(r3.out, /Synced: delta 0 hunk\(s\) up, 0 removed/);
  const last = reqs(m, '/ingest').at(-1).json;
  assert.equal(last.session.id, s.id);
  assert.equal(last.session.intent, 'Jitter only for 5xx');
  assert.equal(last.session.issueKey, 'AIR-7');
});

test('sync sends only the delta, skips when nothing changed, handles removals', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  const opts = { cwd: repo, env: { ...cleanEnv(), ...env } };
  let now = 1_000_000;
  editLines(repo, 'src/engine.c', 10, 10, ['int changed_ten = 10;']);
  editLines(repo, 'src/engine.c', 40, 40, ['int changed_forty = 40;']);
  const r1 = await sync({ ...opts, now });
  assert.equal(r1.status, 'synced');
  assert.deepEqual(r1.sent, { upsert: 2, remove: 0, full: true });

  now += 31_000;
  const r2 = await sync({ ...opts, now });
  assert.equal(r2.status, 'unchanged');
  assert.equal(reqs(m, '/ingest').length, 1, 'no request when nothing changed');

  now += 31_000;
  editLines(repo, 'src/engine.c', 40, 40, ['int line_40_secret_x = 40;', 'int added_after_forty = 41;']);
  const r3 = await sync({ ...opts, now });
  assert.deepEqual(r3.sent, { upsert: 1, remove: 0, full: false });
  const d3 = reqs(m, '/ingest').at(-1).json;
  assert.equal(d3.hunks.upsert.length, 1);
  assert.equal(d3.hunks.upsert[0].oldStart, 40);
  assert.equal(d3.hunks.upsert[0].newLen, 2);
  assert.equal(d3.prevSeq, 1);

  now += 31_000;
  sh(repo, ['checkout', '--', 'src/engine.c']);
  editLines(repo, 'src/engine.c', 40, 40, ['int line_40_secret_x = 40;', 'int added_after_forty = 41;']);
  const r4 = await sync({ ...opts, now });
  assert.deepEqual(r4.sent, { upsert: 0, remove: 1, full: false });
  assert.deepEqual(reqs(m, '/ingest').at(-1).json.hunks.remove, [{ path: 'src/engine.c', oldStart: 10 }]);

  // Server state matches the client's view.
  const radar = m.radar('local/origin');
  assert.deepEqual(radar.sessions[0].hunks.map((h) => h.oldStart), [40]);
});

test('sync debounce: ≥ 30 s between syncs unless forced; pending is recorded', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  const opts = { cwd: repo, env: { ...cleanEnv(), ...env } };
  editLines(repo, 'src/engine.c', 5, 5, ['int five = 5;']);
  assert.equal((await sync({ ...opts, now: 0 + 1e9 })).status, 'synced');
  editLines(repo, 'src/engine.c', 20, 20, ['int twenty = 20;']);
  const d = await sync({ ...opts, now: 1e9 + 10_000 });
  assert.equal(d.status, 'debounced');
  assert.equal(d.retryInMs, 20_000);
  assert.equal(reqs(m, '/ingest').length, 1);
  const gd = sh(repo, ['rev-parse', '--absolute-git-dir']);
  const pending = JSON.parse(fs.readFileSync(path.join(gd, 'airspace', 'pending.json'), 'utf8'));
  assert.equal(pending.since, 1e9 + 10_000);
  assert.equal((await sync({ ...opts, now: 1e9 + 29_999 })).status, 'debounced');
  const forced = await sync({ ...opts, now: 1e9 + 15_000, force: true });
  assert.equal(forced.status, 'synced');
  assert.ok(!fs.existsSync(path.join(gd, 'airspace', 'pending.json')), 'pending cleared after a sync');
  editLines(repo, 'src/engine.c', 30, 30, ['int thirty = 30;']);
  assert.equal((await sync({ ...opts, now: 1e9 + 15_000 + 30_000 })).status, 'synced');
  assert.equal(reqs(m, '/ingest').length, 3);
  // Configurable interval (env override used by hooks/tests).
  editLines(repo, 'src/engine.c', 50, 50, ['int fifty = 50;']);
  assert.equal((await sync({ ...opts, env: { ...opts.env, AIRSPACE_SYNC_INTERVAL_MS: '0' }, now: 1e9 + 45_001 })).status, 'synced');
});

test('pre-push hook syncs exactly the pushed SHA (clean), even with a dirty tree', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  editLines(repo, 'src/engine.c', 10, 10, ['int committed_change = 1;']);
  sh(repo, ['commit', '-qam', 'change']);
  const sha = sh(repo, ['rev-parse', 'HEAD']);
  editLines(repo, 'src/engine.c', 50, 50, ['int uncommitted_change = 1;']); // not part of the push
  write(repo, 'scratch.txt', 'untracked\n'); // not part of the push
  const stdin = `refs/heads/feat/AIR-7-retry ${sha} refs/heads/feat/AIR-7-retry ${'0'.repeat(40)}\n`;
  const r = await cli(['hook-git', 'pre-push', 'origin', 'url'], { cwd: repo, env, stdin });
  assert.equal(r.code, 0);
  assert.match(r.err, new RegExp(`synced ${sha.slice(0, 7)} for merge clearance`));
  const ing = reqs(m, '/ingest').at(-1).json;
  assert.equal(ing.session.headSha, sha);
  assert.equal(ing.session.dirty, false);
  assert.deepEqual(ing.hunks.upsert.map((h) => [h.path, h.oldStart]), [['src/engine.c', 10]]);
  // The mock (like the real server) counts it as synced at that SHA → clearance has no RESYNC.
  const v = await cli(['clearance', '--json'], { cwd: repo, env });
  const verdict = JSON.parse(v.out);
  assert.ok(!verdict.reasons.some((x) => x.code === 'RESYNC'), JSON.stringify(verdict));
  assert.equal(verdict.verdict, 'CLEARED');
  // A later dirty sync does not claim the head SHA is clean.
  await cli(['sync', '--force'], { cwd: repo, env });
  assert.equal(reqs(m, '/ingest').at(-1).json.session.dirty, true);
  assert.equal(JSON.parse((await cli(['clearance', '--json'], { cwd: repo, env })).out).verdict, 'CLEARED');
  // Deleting a branch / other branches at other commits are ignored.
  const before = reqs(m, '/ingest').length;
  const parent = sh(repo, ['rev-parse', 'HEAD~1']);
  await cli(['hook-git', 'pre-push', 'origin', 'url'], { cwd: repo, env, stdin: `(delete) ${'0'.repeat(40)} refs/heads/x ${sha}\nrefs/heads/other ${parent} refs/heads/other ${'0'.repeat(40)}\n` });
  assert.equal(reqs(m, '/ingest').length, before);
  // `git push origin HEAD[:name]` reports the local ref as the literal HEAD: still synced, and
  // the remote name is recorded for App 2's /clear.
  await cli(['hook-git', 'pre-push', 'origin', 'url'], { cwd: repo, env, stdin: `HEAD ${sha} refs/heads/review/air-7 ${'0'.repeat(40)}\n` });
  const viaHead = reqs(m, '/ingest').at(-1).json.session;
  assert.deepEqual([viaHead.headSha, viaHead.dirty, viaHead.remoteBranch], [sha, false, 'review/air-7']);
  const v2 = JSON.parse((await cli(['clearance', '--json', '--branch', 'review/air-7'], { cwd: repo, env })).out);
  assert.equal(v2.verdict, 'CLEARED', 'App 2 asks with the remote branch name');
});

test('sync includes untracked files, drops lockfiles and whitespace-only hunks', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  write(repo, 'src/new_module.c', 'int brand_new(void) { return 42; }\n');
  write(repo, 'package-lock.json', '{\n  "lockfileVersion": 3,\n  "x": 1\n}\n');
  write(repo, 'config.yaml', 'retry:\n    attempts: 3\n  backoff_ms: 200\n'); // indentation only
  const r = await sync({ cwd: repo, env: { ...cleanEnv(), ...env }, now: 5e9 });
  assert.equal(r.status, 'synced');
  const paths = reqs(m, '/ingest').at(-1).json.hunks.upsert.map((h) => h.path);
  assert.deepEqual(paths, ['src/new_module.c']);
});

test('privacy: no request body carries source lines, only METADATA_FIELDS', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  editLines(repo, 'src/engine.c', 10, 12, ['int TOP_SECRET_TOKEN_alpha = compute_secret();']);
  write(repo, 'src/new_module.c', 'int another_secret_body(void) { return 7; }\n');
  await cli(['intent', 'retry jitter', '--issue', 'AIR-7'], { cwd: repo, env });
  await cli(['status'], { cwd: repo, env });
  await cli(['clearance'], { cwd: repo, env });
  const source = [read(repo, 'src/engine.c'), read(repo, 'src/new_module.c'), read(repo, 'src/util.py')].join('\n');
  const needles = source
    .split('\n')
    .flatMap((l) => l.match(/[A-Za-z_][A-Za-z0-9_]{5,}/g) ?? [])
    .filter((w) => !['retry', 'jitter'].includes(w));
  assert.ok(needles.length > 50);
  assert.ok(m.requests.length >= 3);
  for (const req of m.requests) {
    for (const w of needles) assert.ok(!req.body.includes(w), `${req.route} leaked "${w}"`);
    if (req.route !== '/ingest') continue;
    for (const h of JSON.parse(req.body).hunks.upsert) {
      for (const k of Object.keys(h)) assert.ok(METADATA_FIELDS.includes(k), `field ${k} sent`);
      assert.ok(h.ids.every((id) => /^[0-9a-f]+$/.test(id)), 'identifiers are hashes');
    }
  }
});

test('server lost the session (409): client resends everything once', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  const opts = { cwd: repo, env: { ...cleanEnv(), ...env } };
  editLines(repo, 'src/engine.c', 10, 10, ['int a_change = 1;']);
  await sync({ ...opts, now: 1e9 });
  m.repos.get('local/origin').sessions.clear();
  m.repos.get('local/origin').hunks.clear();
  editLines(repo, 'src/engine.c', 30, 30, ['int b_change = 1;']);
  const r = await sync({ ...opts, now: 1e9 + 60_000 });
  assert.equal(r.status, 'synced');
  assert.equal(r.sent.full, true);
  assert.deepEqual(m.radar('local/origin').sessions[0].hunks.map((h) => h.oldStart), [10, 30]);
  const statuses = m.requests.filter((x) => x.route === '/ingest').length;
  assert.equal(statuses, 3);
});

test('offline: sync reports offline, hooks stay silent and exit 0', { skip }, async (t) => {
  const { m, repo, env } = await setup(t);
  await m.close();
  editLines(repo, 'src/engine.c', 10, 10, ['int a_change = 1;']);
  const r = await cli(['sync', '--force'], { cwd: repo, env });
  assert.equal(r.code, 1);
  assert.match(r.out, /unreachable/);
  const q = await cli(['sync', '--force', '--quiet'], { cwd: repo, env });
  assert.equal(q.code, 0);
  assert.equal(q.out, '');
  const p = await cli(['hook-git', 'pre-push'], { cwd: repo, env, stdin: `refs/heads/feat/AIR-7-retry ${'1'.repeat(40)} x ${'0'.repeat(40)}\n` });
  assert.equal(p.code, 0);
  t.after(() => {});
});

test('not configured / detached HEAD are reported, not thrown', { skip }, async () => {
  const o = makeOrigin();
  const repo = o.clone('dan', 'feat/x');
  const env = { ...cleanEnv(), AIRSPACE_CONFIG_DIR: tmpDir() };
  await assert.rejects(sync({ cwd: repo, env, now: 1 }), /airspace init/);
  await cli(['init', '--no-git-hooks', '--no-claude'], { cwd: repo, env });
  assert.equal((await sync({ cwd: repo, env, now: 1 })).status, 'not-configured');
  sh(repo, ['checkout', '-q', '--detach']);
  assert.equal((await sync({ cwd: repo, env: { ...env, AIRSPACE_SERVER: 'http://127.0.0.1:9', AIRSPACE_TOKEN: 'x'.repeat(12) }, now: 1 })).status, 'detached');
});
