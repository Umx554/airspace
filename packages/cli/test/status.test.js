// P2.6 airspace status — human-readable radar (snapshot) and the command end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderStatus, ago, localOverlaps } from '../src/status.js';
import { HAS_GIT, makeOrigin, cli, tmpDir, startMock, editLines, initClone } from './helpers.js';

const skip = !HAS_GIT && 'git not installed';

test('ago: s/m/h/d and never', () => {
  assert.equal(ago(null, 0), 'never');
  assert.equal(ago(0, 59_000), '59s ago');
  assert.equal(ago(0, 5 * 60_000), '5m ago');
  assert.equal(ago(0, 3 * 3_600_000), '3h ago');
  assert.equal(ago(0, 72 * 3_600_000), '3d ago');
});

test('renderStatus snapshot: you, overlaps (local engine), others, unknown, decisions, plan', () => {
  const now = 1_800_000_000_000;
  const me = { id: 's-me', kind: 'agent', label: 'alice-claude', branch: 'feat/AIR-7-retry', issueKey: 'AIR-7', intent: 'Add jitter to retry backoff' };
  const myHunks = [
    { path: 'src/engine.c', oldStart: 210, oldLen: 6, newStart: 210, newLen: 8, fp: 'f1', ids: ['i1'] },
    { path: 'src/util.py', oldStart: 1, oldLen: 2, newStart: 1, newLen: 2, fp: 'f2', ids: ['shared'] },
  ];
  const radar = {
    version: 12, fetchedAt: now - 90_000,
    sessions: [
      { ...me, hunks: myHunks },
      { id: 's-b', kind: 'agent', label: 'bob-cursor', branch: 'feat/PAY-14-backoff', issueKey: 'PAY-14', intent: 'Rewrite retry backoff with exponential caps and a much longer description', heartbeat: now - 120_000,
        hunks: [{ path: 'src/engine.c', oldStart: 200, oldLen: 141, newStart: 200, newLen: 150, fp: 'f9', ids: [] }, { path: 'src/engine.c', oldStart: 400, oldLen: 1, newStart: 409, newLen: 1, fp: 'f8', ids: [] }] },
      { id: 's-h', kind: 'human', label: 'Dana', branch: 'dana/config', issueKey: null, intent: '', heartbeat: now - 3_600_000,
        hunks: [{ path: 'config.yaml', oldStart: 2, oldLen: 1, newStart: 2, newLen: 1, fp: 'f7', ids: ['shared'] }] },
    ],
    decisions: [{ id: 'd1', a: 's-b', b: 's-me', path: 'src/engine.c', state: 'OPEN', owner: 'lead-1', jiraKey: 'AIR-42', reason: 'overlap' }, { id: 'd0', a: 'x', b: 'y', path: 'z', state: 'CLOSED' }],
    plan: { order: ['s-b', 's-me', 's-h'] },
    unknown: [{ branch: 'hotfix/123' }],
  };
  const text = renderStatus({ radar, me, myHunks, sync: { lastSyncAt: now - 60_000, headSha: 'abcdef1234567', dirty: true }, repoId: 'bitbucket.org/ws/repo', now });
  assert.equal(
    text,
    [
      "Airspace · bitbucket.org/ws/repo · radar v12 (fetched 2m ago)",
      "You: 🤖 alice-claude on feat/AIR-7-retry · AIR-7 \"Add jitter to retry backoff\"",
      "     2 hunks in 2 files · synced 1m ago at abcdef1+dirty",
      "",
      "Overlaps with you (2):",
      "  HIGH     src/engine.c  🤖 bob-cursor (PAY-14 \"Rewrite retry backoff with exponential caps and a…\") lines 200–340 · decision",
      "  POSSIBLE src/util.py ↔ config.yaml  👤 Dana (no issue) lines 2 · nudge",
      "",
      "Others active (2):",
      "  👤 Dana  dana/config  no issue  1 file · seen 1h ago",
      "  🤖 bob-cursor  feat/PAY-14-backoff  PAY-14 \"Rewrite retry backoff with exponential caps and a…\"  1 file · seen 2m ago",
      "",
      "Unknown activity (pushed branches without a session): hotfix/123",
      "",
      "Decisions (1):",
      "  OPEN     AIR-42 src/engine.c  🤖 bob-cursor vs 🤖 alice-claude · owner lead-1 ← you",
      "",
      "Merge plan: feat/PAY-14-backoff → feat/AIR-7-retry (you) → dana/config",
    ].join('\n') + '\n',
  );
});

test('renderStatus: empty radar, no session, not configured', () => {
  const text = renderStatus({ radar: null, me: null, myHunks: [], sync: null, repoId: 'r', now: 0, configured: false });
  assert.equal(
    text,
    [
      'Airspace · r · no radar yet',
      '  ! No server/token for this repo: run `airspace init --server <url> --token-stdin`.',
      'You: no session on this branch yet (airspace intent "…" --issue KEY, or airspace sync)',
      '',
      'Overlaps with you: none (nobody else is active)',
      '',
      'Others active: none',
    ].join('\n') + '\n',
  );
  assert.deepEqual(localOverlaps(null, [], []), []);
});

test('airspace status end to end: shows the other clone and the overlap', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const a = o.clone('alice', 'feat/AIR-1-a');
  const b = o.clone('bob', 'feat/AIR-2-b');
  const cfgA = tmpDir();
  const cfgB = tmpDir();
  await initClone(a, { url, configDir: cfgA });
  await initClone(b, { url, configDir: cfgB, token: 'tok-bravo-123456' });
  const envA = { AIRSPACE_CONFIG_DIR: cfgA, AIRSPACE_KIND: 'agent', AIRSPACE_LABEL: 'alice-claude' };
  const envB = { AIRSPACE_CONFIG_DIR: cfgB, AIRSPACE_KIND: 'human', AIRSPACE_LABEL: 'Bob' };
  editLines(a, 'src/engine.c', 10, 12, ['int a_change = 1;']);
  editLines(b, 'src/engine.c', 11, 11, ['int b_change = 1;']);
  assert.equal((await cli(['intent', 'retry jitter'], { cwd: a, env: envA })).code, 0);
  assert.equal((await cli(['intent', 'retry caps'], { cwd: b, env: envB })).code, 0);
  const r = await cli(['status'], { cwd: a, env: envA });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /You: 🤖 alice-claude on feat\/AIR-1-a · AIR-1 "retry jitter"/);
  assert.match(r.out, /HIGH {5}src\/engine\.c {2}👤 Bob \(AIR-2 "retry caps"\) lines 11 · decision/);
  assert.match(r.out, /Decisions \(1\):\n {2}OPEN/);
  const j = JSON.parse((await cli(['status', '--json', '--cached'], { cwd: a, env: envA })).out);
  assert.equal(j.radar.sessions.length, 2);
  assert.equal(j.me.branch, 'feat/AIR-1-a');
});
