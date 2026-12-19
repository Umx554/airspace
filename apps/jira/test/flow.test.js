// End-to-end behaviour of the web trigger routes on a real SQL schema (SQLite in memory):
// ingest / radar / heartbeat contract (D33/D41), decisions, clearance, merge, scheduled job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, sessionBody, hunk, sha } from './helpers.js';

const REPO = 'github.com/acme/shop';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

async function ingest(app, token, id, hunks, o = {}) {
  const { seq = 1, prevSeq = 0, full = true, remove = [], repoId = REPO, ...sess } = o;
  return app.call('POST', '/ingest', {
    token,
    body: { repoId, session: sessionBody(id, sess), seq, prevSeq, full, hunks: { upsert: hunks, remove } },
  });
}

async function twoOverlapping(app, token, { headA = sha('a'), headB = sha('c') } = {}) {
  await ingest(app, token, A, [hunk('src/billing.js', 10, 5)], { issueKey: 'AIR-1', headSha: headA, branch: 'feat-a' });
  return ingest(app, token, B, [hunk('src/billing.js', 12, 2), hunk('src/far.js', 100, 1)], {
    issueKey: 'AIR-2',
    headSha: headB,
    branch: 'feat-b',
  });
}

test('radar before any sync: creates the repo with a stable salt, version check is 304-like', async () => {
  const app = await makeApp();
  const token = await app.issue();
  let r = await app.call('GET', '/radar', { token, query: { repo: REPO } });
  assert.equal(r.status, 200);
  assert.equal(r.body.version, 1);
  assert.equal(r.body.repo.id, REPO);
  assert.match(r.body.repo.salt, /^salt1/);
  assert.deepEqual(r.body.sessions, []);
  assert.deepEqual(r.body.plan, { order: [] });
  assert.deepEqual(r.body.unknown, []);
  const salt = r.body.repo.salt;
  r = await app.call('GET', '/radar', { token, query: { repo: REPO, since: 1 } });
  assert.deepEqual(r.body, { unchanged: true, version: 1 });
  r = await app.call('GET', '/radar', { token, query: { repo: REPO.toUpperCase(), since: 0 } });
  assert.equal(r.body.repo.salt, salt, 'salt never changes; repo ids are case-insensitive');
  r = await app.call('GET', '/radar', { token, query: {} });
  assert.equal(r.status, 400);
});

test('ingest: full then delta with seq; wrong prevSeq → 409 resync; radar shows metadata only', async () => {
  const app = await makeApp();
  const token = await app.issue();
  let r = await ingest(app, token, A, [hunk('a.js', 1, 2), hunk('b.js', 5, 1)], { issueKey: 'AIR-1' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  const v1 = r.body.radarVersion;
  assert.ok(v1 >= 1);

  r = await ingest(app, token, A, [hunk('c.js', 7, 1)], { issueKey: 'AIR-1', seq: 2, prevSeq: 1, full: false, remove: [{ path: 'a.js', oldStart: 1 }] });
  assert.equal(r.status, 200);
  assert.ok(r.body.radarVersion > v1);

  r = await ingest(app, token, A, [], { seq: 5, prevSeq: 4, full: false });
  assert.equal(r.status, 409);
  assert.deepEqual(r.body, { error: 'resync', expectedSeq: 2 });

  r = await app.call('GET', '/radar', { token, query: { repo: REPO } });
  const s = r.body.sessions.find((x) => x.id === A);
  assert.deepEqual(s.hunks.map((h) => `${h.path}:${h.oldStart}`), ['b.js:5', 'c.js:7']);
  assert.equal(s.issueKey, 'AIR-1');
  assert.equal(s.status, 'active');
  assert.equal(s.intent, `intent of ${A}`);
  for (const h of s.hunks) for (const k of Object.keys(h)) assert.ok(['path', 'oldPath', 'oldStart', 'oldLen', 'newStart', 'newLen', 'fp', 'ids', 'ws', 'binary', 'rename'].includes(k), k);

  // A full sync replaces everything.
  r = await ingest(app, token, A, [hunk('z.js', 1, 1, { ws: true, binary: true, rename: true, oldPath: 'y.js' })], { seq: 1, prevSeq: 0, full: true });
  r = await app.call('GET', '/radar', { token, query: { repo: REPO } });
  assert.deepEqual(r.body.sessions[0].hunks, [{ path: 'z.js', oldPath: 'y.js', oldStart: 1, oldLen: 1, newStart: 1, newLen: 1, fp: hunk('z.js', 1, 1).fp, ids: [], ws: true, binary: true, rename: true }]);
});

test('ingest validation: source lines refused (400), bad ids, missing fields, hunk cap 413', async () => {
  const app = await makeApp();
  const token = await app.issue();
  let r = await ingest(app, token, A, [{ ...hunk('a.js', 1, 1), added: ['const secret = 1;'] }]);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /metadata fields only/);
  r = await ingest(app, token, A, [hunk('a.js', 1, 1, { ids: ['bad'] })]);
  assert.equal(r.status, 400);
  r = await app.call('POST', '/ingest', { token, body: { session: { id: A } } });
  assert.equal(r.status, 400);
  r = await app.call('POST', '/ingest', { token, body: { repoId: REPO, session: { id: 'bad id!' } } });
  assert.equal(r.status, 400);
  const many = Array.from({ length: 5001 }, (_, i) => hunk('a.js', i + 1, 1));
  r = await ingest(app, token, A, many);
  assert.equal(r.status, 413);
  assert.equal(r.body.error, 'too_large');
  assert.equal(r.body.maxHunks, 5000);
  const rows = await app.exec('SELECT COUNT(*) AS n FROM sessions');
  assert.equal(rows[0].n, 0, 'nothing stored from rejected requests');
});

test('work on the base branch is ignored', async () => {
  const app = await makeApp();
  const token = await app.issue();
  const r = await ingest(app, token, A, [hunk('a.js', 1, 1)], { branch: 'main' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ignored, 'base_branch');
  const radar = await app.call('GET', '/radar', { token, query: { repo: REPO } });
  assert.deepEqual(radar.body.sessions, []);
});

test('repo-scoped tokens: other repo → 403; sessions belong to their token until it is revoked', async () => {
  const app = await makeApp();
  const scoped = await app.issue({ repoId: 'GitHub.com/acme/shop' });
  const other = await app.issue();
  let r = await app.call('GET', '/radar', { token: scoped, query: { repo: 'github.com/acme/other' } });
  assert.deepEqual([r.status, r.body], [403, { error: 'forbidden' }]);
  r = await ingest(app, scoped, A, [hunk('a.js', 1, 1)]);
  assert.equal(r.status, 200);
  r = await ingest(app, other, A, [hunk('a.js', 1, 1)]);
  assert.deepEqual([r.status, r.body], [403, { error: 'forbidden' }]);
  r = await ingest(app, other, A, [hunk('a.js', 1, 1)], { repoId: 'github.com/acme/other' });
  assert.equal(r.status, 403, 'a session id cannot move to another repo');
  await app.call('POST', '/admin/revoke', { headers: { 'X-Admin-Secret': [app.env.ADMIN_SECRET] }, body: { token: scoped } });
  r = await ingest(app, other, A, [hunk('a.js', 1, 1)]);
  assert.equal(r.status, 200, 'after rotation the new token takes the session over');
});

test('heartbeat: 200 with radarVersion; unknown/expired session → 404 unknown_session; ingest revives', async () => {
  const app = await makeApp();
  const token = await app.issue();
  await ingest(app, token, A, [hunk('a.js', 1, 1)]);
  let r = await app.call('POST', '/heartbeat', { token, body: { repoId: REPO, sessionId: A } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(typeof r.body.radarVersion, 'number');
  r = await app.call('POST', '/heartbeat', { token, body: { repoId: REPO, sessionId: 'nope' } });
  assert.deepEqual([r.status, r.body], [404, { error: 'unknown_session' }]);
  r = await app.call('POST', '/heartbeat', { token, body: {} });
  assert.equal(r.status, 400);

  app.clock.t += 31 * 60_000;
  const job = await app.service.scheduled();
  assert.equal(job.expired, 1);
  r = await app.call('POST', '/heartbeat', { token, body: { repoId: REPO, sessionId: A } });
  assert.equal(r.status, 404);
  r = await app.call('GET', '/radar', { token, query: { repo: REPO } });
  assert.deepEqual(r.body.sessions, [], 'expired sessions leave the radar');
  // A delta for an expired session is a resync; the client then sends everything and revives it.
  r = await ingest(app, token, A, [], { seq: 2, prevSeq: 1, full: false });
  assert.equal(r.status, 409);
  r = await ingest(app, token, A, [hunk('a.js', 1, 1)]);
  assert.equal(r.status, 200);
  r = await app.call('GET', '/radar', { token, query: { repo: REPO } });
  assert.equal(r.body.sessions[0].status, 'active');
});

test('two overlapping sessions → HIGH overlap + one OPEN decision; Jira adapters called and keys stored', async () => {
  const calls = { issues: [], links: [] };
  const mods = {
    syncDecisionIssues: async (p) => {
      calls.issues.push(p);
      return { issueKeyByDecisionId: Object.fromEntries(p.decisions.filter((d) => d.state !== 'CLOSED').map((d, i) => [d.id, p.existing[d.id] ?? `AIR-${100 + i}`])) };
    },
    syncBlocksLinks: async (p) => {
      calls.links.push(p);
      return { created: [], removed: [], links: [{ id: '9', outward: 'AIR-1', inward: 'AIR-2' }] };
    },
  };
  const app = await makeApp({ jiraModules: async () => mods, requestJira: async () => ({}) });
  const token = await app.issue();
  const r = await twoOverlapping(app, token);
  assert.equal(r.status, 200);

  const radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  const high = radar.overlaps.filter((o) => o.severity === 'HIGH');
  assert.equal(high.length, 1);
  assert.equal(high[0].path, 'src/billing.js');
  assert.equal(high[0].action, 'decision');
  assert.equal(radar.decisions.length, 1);
  const d = radar.decisions[0];
  assert.equal(d.state, 'OPEN');
  assert.equal(d.reason, 'overlap');
  assert.deepEqual([d.a, d.b], [A, B]);
  assert.equal(d.jiraKey, 'AIR-100');
  assert.equal(radar.plan.order.length, 2);

  const last = calls.issues.at(-1);
  assert.equal(last.projectKey, 'AIR');
  assert.ok(last.events.some((e) => e.type === 'created' && e.decisionId === d.id));
  assert.equal(last.sessionsById[A].issueKey, 'AIR-1');
  assert.ok(Array.isArray(last.sessionsById[A].hunks));
  assert.ok(calls.links.length >= 1);
  assert.deepEqual(calls.links[0].existingLinks, []);
  const stored = await app.store.getLinks(REPO);
  assert.equal(stored.links[0].id, '9');

  // Same state again: no new Jira calls for issues (no events, keys known) nor links (plan unchanged).
  const before = { i: calls.issues.length, l: calls.links.length };
  await app.call('POST', '/clear', { token, body: { repoId: REPO, branch: 'feat-a', headSha: sha('a') } });
  assert.equal(calls.issues.length, before.i);
  assert.equal(calls.links.length, before.l);
});

test('clearance: RESYNC/DECISION/ORDER → decide → merge → CLEARED; App 2 secret, short SHA, remote branch names', async () => {
  const mods = {
    syncDecisionIssues: async (p) => ({ issueKeyByDecisionId: { ...p.existing } }),
    syncBlocksLinks: async () => ({ links: [] }),
  };
  const events = [];
  const wrapped = { ...mods, syncDecisionIssues: async (p) => (events.push(...p.events), mods.syncDecisionIssues(p)) };
  const app = await makeApp({ jiraModules: async () => wrapped, requestJira: async () => ({}) });
  const token = await app.issue();
  await twoOverlapping(app, token);

  let r = await app.call('POST', '/clear', { token, body: { repoId: REPO, branch: 'feat-a', headSha: sha('a') } });
  assert.equal(r.status, 200);
  assert.equal(r.body.verdict, 'BLOCKED');
  // Plan heuristic (fewer changed lines first) puts B before A until the owner decides.
  assert.deepEqual(r.body.reasons.map((x) => x.code), ['DECISION', 'ORDER']);
  assert.equal(r.body.sessionId, A);
  // D60: reasons carry what App 2's merge-check message shows.
  assert.equal(r.body.reasons[0].path, 'src/billing.js');
  assert.equal(r.body.reasons[0].state, 'OPEN');
  assert.ok('jiraKey' in r.body.reasons[0]);
  assert.equal(r.body.reasons[1].branch, 'feat-b');
  assert.equal(r.body.reasons[1].issueKey, 'AIR-2');

  r = await app.call('POST', '/clear', { token, body: { repoId: REPO, branch: 'feat-a', headSha: sha('9') } });
  assert.deepEqual(r.body.reasons.map((x) => x.code), ['RESYNC', 'DECISION', 'ORDER']);

  const radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  const id = radar.decisions[0].id;
  const adm = { 'X-Admin-Secret': [app.env.ADMIN_SECRET] };
  r = await app.call('POST', '/admin/decide', { headers: adm, body: { decisionId: id, choice: 'A_FIRST', note: 'billing first' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.decision.state, 'DECIDED');
  assert.ok(events.some((e) => e.type === 'decided' && e.decisionId === id));
  r = await app.call('POST', '/admin/decide', { headers: adm, body: { decisionId: id, choice: 'A_FIRST' } });
  assert.equal(r.status, 409, 'already decided');
  r = await app.call('POST', '/admin/decide', { headers: adm, body: { decisionId: 'nope', choice: 'A_FIRST' } });
  assert.equal(r.status, 404);
  r = await app.call('POST', '/admin/decide', { headers: adm, body: { decisionId: id, choice: 'MAYBE' } });
  assert.equal(r.status, 400);

  // App 2: shared secret, Bitbucket full name, remote ref, abbreviated SHA.
  const app2 = `Bearer ${app.env.CLEAR_SECRET}`;
  r = await app.call('POST', '/clear', { headers: { Authorization: [app2] }, body: { repo: 'acme/shop', branch: 'refs/heads/feat-a', headSha: sha('a').slice(0, 12) } });
  assert.equal(r.status, 200);
  assert.equal(r.body.verdict, 'CLEARED');
  assert.equal(r.body.headSha, sha('a'));
  r = await app.call('POST', '/clear', { headers: { Authorization: [app2] }, body: { repo: 'acme/shop', branch: 'origin/feat-b', headSha: sha('c') } });
  assert.equal(r.body.verdict, 'BLOCKED');
  assert.deepEqual(r.body.reasons.map((x) => x.code), ['ORDER']);
  // Branch unknown to the server, but the pushed commit matches a session.
  r = await app.call('POST', '/clear', { headers: { Authorization: [app2] }, body: { repo: 'acme/shop', branch: 'renamed', headSha: sha('c').slice(0, 12) } });
  assert.equal(r.body.sessionId, B);
  // The shared secret only opens /clear and /merged.
  r = await app.call('GET', '/radar', { headers: { Authorization: [app2] }, query: { repo: REPO } });
  assert.equal(r.status, 401);

  r = await app.call('POST', '/merged', { headers: { Authorization: [app2] }, body: { repo: 'acme/shop', branch: 'feat-a' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.sessionId, A);
  r = await app.call('POST', '/merged', { token, body: { repoId: REPO, branch: 'feat-a' } });
  assert.equal(r.status, 404, 'already merged');
  r = await app.call('POST', '/clear', { token, body: { repoId: REPO, branch: 'feat-b', headSha: sha('c') } });
  assert.equal(r.body.verdict, 'CLEARED');
  r = await app.call('POST', '/merged', { token, body: { repoId: REPO, sessionId: B } });
  assert.equal(r.status, 200);
  const after = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  assert.equal(after.decisions[0].state, 'CLOSED');
  assert.ok(events.some((e) => e.type === 'closed' && e.decisionId === id));
  assert.ok(after.sessions.every((s) => s.status === 'merged'));

  // Stored clearances keyed by head SHA.
  const rows = await app.exec('SELECT branch, head_sha, verdict FROM clearances ORDER BY at');
  assert.ok(rows.some((x) => x.branch === 'feat-a' && x.head_sha === sha('a') && x.verdict === 'CLEARED'));
});

test('clearance for an unknown branch: UNKNOWN (policy) and listed in radar.unknown', async () => {
  const app = await makeApp();
  const token = await app.issue();
  await ingest(app, token, A, [hunk('a.js', 1, 1)]);
  let r = await app.call('POST', '/clear', { token, body: { repoId: REPO, branch: 'hotfix' } });
  assert.equal(r.body.verdict, 'UNKNOWN');
  assert.equal(r.body.allowed, true);
  r = await app.call('GET', '/radar', { token, query: { repo: REPO } });
  assert.deepEqual(r.body.unknown, [{ branch: 'hotfix' }]);
  r = await app.call('POST', '/clear', { token, body: { repoId: REPO } });
  assert.equal(r.status, 400);
  r = await app.call('POST', '/clear', { token, body: { branch: 'x' } });
  assert.equal(r.status, 400);

  const strict = await makeApp({ env: { UNKNOWN_POLICY: 'block' } });
  const t2 = await strict.issue();
  r = await strict.call('POST', '/clear', { token: t2, body: { repoId: REPO, branch: 'hotfix' } });
  assert.equal(r.body.allowed, false);
});

test('Jira failures never fail the request; the scheduled job retries missing keys', async () => {
  let fail = true;
  const mods = {
    syncDecisionIssues: async (p) => {
      if (fail) throw new Error('jira down');
      return { issueKeyByDecisionId: Object.fromEntries(p.decisions.map((d) => [d.id, 'AIR-7'])) };
    },
    syncBlocksLinks: async () => {
      if (fail) throw new Error('jira down');
      return { links: [] };
    },
  };
  const app = await makeApp({ jiraModules: async () => mods, requestJira: async () => ({}) });
  const token = await app.issue();
  const r = await twoOverlapping(app, token);
  assert.equal(r.status, 200);
  let radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  assert.equal(radar.decisions[0].jiraKey, null);
  fail = false;
  const job = await app.service.scheduled();
  assert.deepEqual(job.errors, []);
  radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  assert.equal(radar.decisions[0].jiraKey, 'AIR-7');
});

test('scheduled: STALE decision re-asked, re-stale within the hour escalates; purge after 7 days closes decisions', async () => {
  const seen = [];
  const mods = {
    syncDecisionIssues: async (p) => (seen.push(...p.events.map((e) => e.type)), { issueKeyByDecisionId: { ...p.existing } }),
    syncBlocksLinks: async () => ({ links: [] }),
  };
  const app = await makeApp({ jiraModules: async () => mods, requestJira: async () => ({}) });
  const token = await app.issue();
  await twoOverlapping(app, token);
  const id = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body.decisions[0].id;
  await app.service.decide({ decisionId: id, choice: 'B_FIRST' });

  // A widens its edit → pinned fingerprint changes → STALE → auto re-ask (OPEN again).
  app.clock.t += 60_000;
  await ingest(app, token, A, [hunk('src/billing.js', 9, 7)], { issueKey: 'AIR-1', branch: 'feat-a', seq: 1, prevSeq: 0, full: true });
  let radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  assert.equal(radar.decisions[0].state, 'OPEN');
  assert.ok(seen.includes('stale') && seen.includes('reask'));

  await app.service.decide({ decisionId: id, choice: 'B_FIRST' });
  app.clock.t += 60_000;
  await ingest(app, token, A, [hunk('src/billing.js', 8, 9)], { issueKey: 'AIR-1', branch: 'feat-a', seq: 1, prevSeq: 0, full: true });
  radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  assert.equal(radar.decisions[0].state, 'STALE');
  assert.ok(seen.includes('escalate'));

  // An hour later the scheduled job re-asks it.
  app.clock.t += 61 * 60_000;
  await app.call('POST', '/heartbeat', { token, body: { repoId: REPO, sessionId: A } });
  await app.call('POST', '/heartbeat', { token, body: { repoId: REPO, sessionId: B } });
  const n = seen.filter((t) => t === 'reask').length;
  await app.service.scheduled();
  radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  assert.equal(radar.decisions[0].state, 'OPEN');
  assert.equal(seen.filter((t) => t === 'reask').length, n + 1);

  // Both go idle: expired (decision untouched), then purged after 7 days (decision closed, then purged).
  app.clock.t += 31 * 60_000;
  let job = await app.service.scheduled();
  assert.equal(job.expired, 2);
  radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  assert.equal(radar.decisions[0].state, 'OPEN', 'idle agents do not close decisions');
  app.clock.t += 7 * 24 * 3600_000 + 1;
  job = await app.service.scheduled();
  assert.equal(job.purged, 2);
  assert.equal((await app.exec('SELECT COUNT(*) AS n FROM hunks'))[0].n, 0);
  radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  assert.equal(radar.decisions[0].state, 'CLOSED');
  assert.ok(seen.includes('closed'));
  app.clock.t += 7 * 24 * 3600_000 + 1;
  job = await app.service.scheduled();
  assert.equal(job.purgedDecisions, 1);
  assert.equal((await app.exec('SELECT COUNT(*) AS n FROM decisions'))[0].n, 0);
});

test('scheduled via admin route; budget stops early; per-repo errors are reported', async () => {
  const app = await makeApp();
  const token = await app.issue();
  await ingest(app, token, A, [hunk('a.js', 1, 1)]);
  await ingest(app, token, C, [hunk('a.js', 1, 1)], { repoId: 'github.com/acme/two' });
  let r = await app.call('POST', '/admin/scheduled', { headers: { 'X-Admin-Secret': [app.env.ADMIN_SECRET] } });
  assert.equal(r.status, 200);
  assert.equal(r.body.evaluated.length, 2);
  const res = await app.service.scheduled({ budgetMs: -1 });
  assert.equal(res.evaluated.length, 0);
  const orig = app.store.listSessions;
  app.store.listSessions = async () => {
    throw new Error('db hiccup');
  };
  const bad = await app.service.scheduled();
  assert.equal(bad.errors.length, 2);
  app.store.listSessions = orig;
});

test('analysis only bumps the radar version on change; human sessions and cross-base sessions', async () => {
  const app = await makeApp();
  const token = await app.issue();
  await ingest(app, token, A, [hunk('a.js', 1, 3)], { kind: 'human', issueKey: 'AIR-1' });
  await ingest(app, token, B, [hunk('a.js', 2, 1)], { issueKey: 'AIR-2', baseSha: sha('d') });
  const v = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body.version;
  await app.service.scheduled();
  assert.equal((await app.call('GET', '/radar', { token, query: { repo: REPO }, })).body.version, v, 'nothing changed → same version');
  const radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  assert.equal(radar.sessions.find((s) => s.id === A).kind, 'human');
});

test('dirty syncs do not move lastSyncSha (D34)', async () => {
  const app = await makeApp();
  const token = await app.issue();
  await ingest(app, token, A, [hunk('a.js', 1, 1)], { headSha: sha('a') });
  await ingest(app, token, A, [hunk('a.js', 1, 1)], { headSha: sha('e'), dirty: true });
  const s = await app.store.getSession(A);
  assert.equal(s.lastSyncSha, sha('a'));
  assert.equal(s.headSha, sha('e'));
  const r = await app.call('POST', '/clear', { token, body: { repoId: REPO, branch: s.branch, headSha: sha('e') } });
  assert.deepEqual(r.body.reasons.map((x) => x.code), ['RESYNC']);
});

test('new Jira keys bump the radar version so cached clients refetch', async () => {
  let fail = true;
  const mods = {
    syncDecisionIssues: async (p) => {
      if (fail) throw new Error('down');
      return { issueKeyByDecisionId: Object.fromEntries(p.decisions.map((d) => [d.id, 'AIR-9'])) };
    },
    syncBlocksLinks: async () => ({ links: [] }),
  };
  const app = await makeApp({ jiraModules: async () => mods, requestJira: async () => ({}) });
  const token = await app.issue();
  await twoOverlapping(app, token);
  const v = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body.version;
  fail = false;
  await app.service.scheduled();
  const r = await app.call('GET', '/radar', { token, query: { repo: REPO, since: v } });
  assert.equal(r.body.unchanged, undefined);
  assert.equal(r.body.decisions[0].jiraKey, 'AIR-9');
});

test('admin work-issue helper creates a Task through requestJira', async () => {
  const seen = [];
  const requestJira = async (path, opts) => {
    seen.push({ path, opts });
    if (opts.body.fields.summary === 'fail') return { ok: false, status: 400, json: async () => ({ errors: { summary: 'bad' } }) };
    return { ok: true, status: 201, json: async () => ({ key: 'AIR-42' }) };
  };
  const app = await makeApp({ requestJira });
  const adm = { 'X-Admin-Secret': [app.env.ADMIN_SECRET] };
  let r = await app.call('POST', '/admin/work-issue', { headers: adm, body: { summary: 'Add jitter' } });
  assert.deepEqual([r.status, r.body], [201, { key: 'AIR-42' }]);
  assert.equal(seen[0].path, '/rest/api/3/issue');
  assert.equal(seen[0].opts.body.fields.project.key, 'AIR');
  r = await app.call('POST', '/admin/work-issue', { headers: adm, body: { summary: 'x', projectKey: 'KAN' } });
  assert.equal(seen[1].opts.body.fields.project.key, 'KAN');
  r = await app.call('POST', '/admin/work-issue', { headers: adm, body: { summary: 'fail' } });
  assert.equal(r.status, 502);
  r = await app.call('POST', '/admin/work-issue', { headers: adm, body: {} });
  assert.equal(r.status, 400);
  const noJira = await makeApp();
  r = await noJira.call('POST', '/admin/work-issue', { headers: { 'X-Admin-Secret': [noJira.env.ADMIN_SECRET] }, body: { summary: 'x' } });
  assert.equal(r.status, 503);
  r = await noJira.call('GET', '/admin/issue', { headers: { 'X-Admin-Secret': [noJira.env.ADMIN_SECRET] }, query: { key: 'AIR-1' } });
  assert.equal(r.status, 503);
});

test('admin issue reader summarises links in Jira wording', async () => {
  const requestJira = async (path) => {
    if (path.includes('AIR-404')) return { ok: false, status: 404, json: async () => ({}) };
    if (path.includes('AIR-500')) return { ok: false, status: 500, json: async () => { throw new Error('html'); } };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        key: 'AIR-5',
        fields: {
          summary: 'Airspace decision',
          issuetype: { name: 'Task' },
          status: { name: 'To Do' },
          labels: ['airspace-decision'],
          assignee: { accountId: 'acc' },
          issuelinks: [
            { type: { outward: 'blocks', inward: 'is blocked by' }, outwardIssue: { key: 'AIR-3' } },
            { type: { outward: 'relates to', inward: 'relates to' }, inwardIssue: { key: 'AIR-4' } },
          ],
        },
      }),
    };
  };
  const app = await makeApp({ requestJira });
  const adm = { 'X-Admin-Secret': [app.env.ADMIN_SECRET] };
  let r = await app.call('GET', '/admin/issue', { headers: adm, query: { key: 'AIR-5' } });
  assert.deepEqual(r.body, { key: 'AIR-5', summary: 'Airspace decision', type: 'Task', status: 'To Do', labels: ['airspace-decision'], assignee: 'acc', links: ['blocks AIR-3', 'relates to AIR-4'] });
  r = await app.call('GET', '/admin/issue', { headers: adm, query: { key: 'AIR-404' } });
  assert.equal(r.status, 404);
  r = await app.call('GET', '/admin/issue', { headers: adm, query: { key: 'AIR-500' } });
  assert.equal(r.status, 502);
  r = await app.call('GET', '/admin/issue', { headers: adm, query: { key: 'bad' } });
  assert.equal(r.status, 400);
});
