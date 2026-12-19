import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeJira } from './fakeJira.js';
import {
  syncDecisionIssues,
  decisionSummary,
  decisionDescription,
  choiceText,
  DECISION_LABEL,
  STALE_LABEL,
  idLabel,
} from '../../src/jira/decisionIssues.js';
import { createDecision, decide, checkStale, close } from '../../../../packages/engine/src/decisions.js';
import { cycleDecisions } from '../../../../packages/engine/src/mergeplan.js';

const NOW = 1_766_000_000_000;
const sessionsById = {
  s1: {
    id: 's1', issueKey: 'AIR-2', kind: 'agent', label: 'claude', branch: 'feat/AIR-2-retry', intent: 'add retry to client',
    hunks: [{ path: 'src/client.js', oldStart: 10, oldLen: 5, fp: 'f1', added: ['SECRET SOURCE'] }, { path: 'src/other.js', oldStart: 1, oldLen: 1 }],
  },
  s2: {
    id: 's2', issueKey: 'AIR-3', kind: 'human', label: 'alice', branch: 'feat/AIR-3-timeout', intent: 'change timeout handling',
    hunks: [{ path: 'src/client.js', oldStart: 12, oldLen: 0, fp: 'f2' }],
  },
};
const mk = (extra = {}) => createDecision({ a: 's1', b: 's2', path: 'src/client.js', fpsA: ['f1'], fpsB: ['f2'], now: NOW, ...extra });

function setup(opts) {
  const j = fakeJira(opts);
  j.addIssue('AIR-2', { reporter: { accountId: 'rep-2' }, components: [] });
  j.addIssue('AIR-3', { reporter: { accountId: 'rep-3' }, components: [] });
  return j;
}
const run = (j, extra) => syncDecisionIssues({ requestJira: j.requestJira, sessionsById, projectKey: 'AIR', sleep: async () => {}, ...extra });
const relates = (j, key) => j.issueLinks(key).filter((l) => l.type.name === 'Relates').map((l) => l.outwardIssue?.key ?? l.inwardIssue?.key).sort();

test('decision issue is created once with labels, description, Relates links and owner', async () => {
  const j = setup();
  const d = mk({ owner: 'owner-1' });
  const r1 = await run(j, { decisions: [d], events: [{ type: 'created', decisionId: d.id }] });
  const key = r1.issueKeyByDecisionId[d.id];
  assert.match(key, /^AIR-\d+$/);
  const issue = j.issues.get(key);
  assert.deepEqual(issue.fields.labels, [DECISION_LABEL, idLabel(d.id)]);
  assert.equal(issue.fields.summary, 'Airspace decision: src/client.js — AIR-2 vs AIR-3');
  assert.equal(issue.fields.issuetype.name, 'Task');
  assert.equal(issue.fields.assignee.accountId, 'owner-1');
  assert.deepEqual(relates(j, key), ['AIR-2', 'AIR-3']);
  const desc = JSON.stringify(issue.fields.description);
  for (const s of ['add retry to client', 'change timeout handling', 'lines 10–14', 'insertion after line 12', 'feat/AIR-3-timeout', 'A first', 'B first', 'Both, coordinate', 'Drop one', 'HIGH overlap']) {
    assert.ok(desc.includes(s), `description has ${s}`);
  }
  assert.ok(!desc.includes('SECRET SOURCE'), 'no source lines leave (D5)');
  assert.ok(!desc.includes('src/other.js'), 'only regions on the decision path');
  assert.deepEqual(r1.actions.map((a) => a.type), ['create', 'link', 'link', 'assign']);

  // second run with stored mapping: zero calls at all
  j.reset();
  const r2 = await run(j, { decisions: [d], events: [], existing: r1.issueKeyByDecisionId });
  assert.equal(j.calls.length, 0);
  assert.deepEqual(r2.actions, []);
  assert.equal(r2.issueKeyByDecisionId[d.id], key);
});

test('lost state: JQL label search recovers the issue instead of duplicating it', async () => {
  const j = setup();
  const d = mk({ owner: 'o' });
  const r1 = await run(j, { decisions: [d] });
  j.reset();
  const r2 = await run(j, { decisions: [d], existing: {} });
  assert.equal(r2.issueKeyByDecisionId[d.id], r1.issueKeyByDecisionId[d.id]);
  assert.deepEqual(r2.actions.map((a) => a.type), ['recover']);
  assert.equal([...j.issues.values()].filter((i) => i.fields.labels.includes(DECISION_LABEL)).length, 1);
  assert.equal(j.writes().length, 0, 'links already present → no new links');
  const search = j.calls.find((c) => c.path === '/rest/api/3/search/jql');
  assert.match(search.body.jql, /project = "AIR" AND labels = "airspace-decision" AND labels = "airspace-id-[0-9a-f]{16}"/);
});

test('recovery re-creates a missing Relates link only', async () => {
  const j = setup();
  const d = mk({ owner: 'o' });
  j.addIssue('AIR-50', { labels: [DECISION_LABEL, idLabel(d.id)] });
  j.addLink('Relates', 'AIR-2', 'AIR-50'); // present from the other side
  const r = await run(j, { decisions: [d] });
  assert.equal(r.issueKeyByDecisionId[d.id], 'AIR-50');
  assert.deepEqual(r.actions.map((a) => [a.type, a.workIssueKey]), [['recover', undefined], ['link', 'AIR-3']]);
  assert.deepEqual(relates(j, 'AIR-50'), ['AIR-2', 'AIR-3']);
});

test('stale updates the same issue: comment + airspace-stale label; decided comments and clears it', async () => {
  const j = setup();
  let d = mk({ owner: 'o' });
  const { issueKeyByDecisionId: existing } = await run(j, { decisions: [d] });
  const key = existing[d.id];
  d = decide(d, { choice: 'A_FIRST', note: 'retry first', now: NOW + 1 });
  j.reset();
  let r = await run(j, { decisions: [d], existing, events: [{ type: 'decided', decisionId: d.id }] });
  assert.equal(r.issueKeyByDecisionId[d.id], key);
  assert.match(JSON.stringify(j.issues.get(key).comments.at(-1)), /decided — A first: AIR-2 merges first\. Note: retry first/);

  d = checkStale(d, { fpsA: ['f1', 'f9'], now: NOW + 2 });
  assert.equal(d.state, 'STALE');
  j.reset();
  r = await run(j, { decisions: [d], existing, events: [{ type: 'stale', decisionId: d.id }, { type: 'reask', decisionId: d.id }] });
  assert.equal(j.calls.filter((c) => c.method === 'POST' && c.path === '/rest/api/3/issue').length, 0, 'no new issue');
  const issue = j.issues.get(key);
  assert.ok(issue.fields.labels.includes(STALE_LABEL));
  assert.match(JSON.stringify(issue.comments.at(-1)), /pinned region changed/);
  assert.equal(issue.comments.length, 2, 'stale + reask in one run → one comment');
  assert.deepEqual(r.actions.map((a) => a.type), ['comment', 'label']);

  d = decide(d, { choice: 'BOTH', now: NOW + 3 });
  await run(j, { decisions: [d], existing, events: [{ type: 'decided', decisionId: d.id }] });
  assert.ok(!issue.fields.labels.includes(STALE_LABEL));
  assert.match(JSON.stringify(issue.comments.at(-1)), /Both, coordinate/);
});

test('decision first seen while STALE is created with the stale label', async () => {
  const j = setup();
  const d = { ...mk({ owner: 'o' }), state: 'STALE' };
  const r = await run(j, { decisions: [d] });
  assert.ok(j.issues.get(r.issueKeyByDecisionId[d.id]).fields.labels.includes(STALE_LABEL));
});

test('escalation comments and assigns the project lead (lead fetched once)', async () => {
  const j = setup({ projectLead: 'lead-9' });
  const d1 = mk({ owner: 'o' });
  const d2 = mk({ owner: 'o', path: 'src/b.js' });
  const { issueKeyByDecisionId: existing } = await run(j, { decisions: [d1, d2] });
  j.reset();
  const r = await run(j, { decisions: [d1, d2], existing, events: [{ type: 'escalate', decisionId: d1.id }, { type: 'escalate', decisionId: d2.id }] });
  for (const d of [d1, d2]) {
    const issue = j.issues.get(existing[d.id]);
    assert.equal(issue.fields.assignee.accountId, 'lead-9');
    assert.match(JSON.stringify(issue.comments.at(-1)), /escalated/);
  }
  assert.equal(j.calls.filter((c) => c.path.startsWith('/rest/api/3/project/')).length, 1);
  assert.ok(r.actions.some((a) => a.type === 'assign' && a.source === 'project-lead'));
});

test('escalation without a project lead only comments', async () => {
  const j = setup({ projectLead: null });
  const d = mk({ owner: 'o' });
  const { issueKeyByDecisionId: existing } = await run(j, { decisions: [d] });
  const r = await run(j, { decisions: [d], existing, events: [{ type: 'escalate', decisionId: d.id }] });
  assert.deepEqual(r.actions.map((a) => a.type), ['comment']);
});

test('closed transitions to a done-category status; never creates an issue to close it', async () => {
  const j = setup();
  let d = mk({ owner: 'o' });
  const { issueKeyByDecisionId: existing } = await run(j, { decisions: [d] });
  d = close(d, NOW + 5);
  const r = await run(j, { decisions: [d], existing, events: [{ type: 'closed', decisionId: d.id }] });
  assert.equal(j.issues.get(existing[d.id]).fields.status, 'Done');
  assert.deepEqual(r.actions.map((a) => [a.type, a.transitionId]), [['transition', '31']]);

  // closed, unknown, not in Jira → nothing created
  const j2 = setup();
  const r2 = await run(j2, { decisions: [d], events: [{ type: 'closed', decisionId: d.id }] });
  assert.deepEqual(r2.issueKeyByDecisionId, {});
  assert.equal(j2.writes().length, 0);
  // closed and no event → not even a search
  j2.reset();
  await run(j2, { decisions: [d] });
  assert.equal(j2.calls.length, 0);
});

test('closed with lost mapping: found by search, transitioned, no link fixing', async () => {
  const j = setup();
  const d = close(mk({ owner: 'o' }), NOW);
  j.addIssue('AIR-77', { labels: [DECISION_LABEL, idLabel(d.id)] });
  const r = await run(j, { decisions: [d], events: [{ type: 'closed', decisionId: d.id }] });
  assert.deepEqual(r.actions.map((a) => a.type), ['recover', 'transition']);
  assert.deepEqual(relates(j, 'AIR-77'), []);
});

test('closed without a done transition is skipped', async () => {
  const j = setup({ transitions: [{ id: '2', to: { statusCategory: { key: 'indeterminate' } } }] });
  const d = mk({ owner: 'o' });
  const { issueKeyByDecisionId: existing } = await run(j, { decisions: [d] });
  const r = await run(j, { decisions: [close(d, NOW)], existing, events: [{ type: 'closed', decisionId: d.id }] });
  assert.deepEqual(r.actions.map((a) => a.type), ['transition-skipped']);
});

test('events for unknown decisions or unmapped issues and unknown event types are ignored', async () => {
  const j = setup();
  const d = mk({ owner: 'o' });
  const { issueKeyByDecisionId: existing } = await run(j, { decisions: [d] });
  j.reset();
  const r = await run(j, { decisions: [d], existing, events: [{ type: 'stale', decisionId: 'nope' }, { type: 'created', decisionId: d.id }, { type: 'weird', decisionId: d.id }] });
  assert.deepEqual(r.actions, []);
  assert.equal(j.calls.length, 0);
});

test('owner routing order: decision.owner > CODEOWNERS > component lead > reporter', async () => {
  const codeowners = [
    '# comment',
    '*            @everyone-handle',
    '/src/        accountid:co-acc  # trailing comment',
    'client.js    @gh-only nobody@x.io bob@example.com',
    'docs/**/*.md 5b10ac8d82e05b22cc7d4ef5',
  ].join('\n');
  const users = { 'bob@example.com': 'bob-acc' };

  const assignee = async (decision, setupFn, extra = {}) => {
    const j = setup({ users });
    setupFn?.(j);
    const r = await run(j, { decisions: [decision], ...extra });
    const a = r.actions.find((x) => x.type === 'assign');
    return a && [a.accountId, a.source];
  };

  assert.deepEqual(await assignee(mk({ owner: 'own' }), null, { codeowners }), ['own', 'decision']);
  // client.js rule wins (last match): @gh-only skipped, nobody@x.io unresolvable, bob resolved
  assert.deepEqual(await assignee(mk(), null, { codeowners }), ['bob-acc', 'codeowners']);
  assert.deepEqual(await assignee(mk({ path: 'src/deep/x.js' }), null, { codeowners }), ['co-acc', 'codeowners']);
  assert.deepEqual(await assignee(mk({ path: 'docs/a/b/c.md' }), null, { codeowners }), ['5b10ac8d82e05b22cc7d4ef5', 'codeowners']);
  // only an @handle matches → fall through to component lead (map), then Jira component lead, then reporter
  const comp = (j) => {
    j.issues.get('AIR-3').fields.components = [{ id: 'cX', name: 'Payments' }];
  };
  assert.deepEqual(await assignee(mk({ path: 'README' }), comp, { codeowners, componentLeads: { Payments: 'pay-lead' } }), ['pay-lead', 'component']);
  const jiraComp = (j) => {
    j.issues.get('AIR-2').fields.components = [{ id: 'nolead', name: 'X' }, { id: 'c1', name: 'Core' }];
  };
  assert.deepEqual(await assignee(mk({ path: 'README' }), jiraComp, { codeowners }), ['comp-lead-1', 'component']);
  // reporter of the human session's work issue first (s2 is human → AIR-3)
  assert.deepEqual(await assignee(mk({ path: 'README' }), null, { codeowners }), ['rep-3', 'reporter']);
  // no CODEOWNERS at all, work issue missing → other reporter
  assert.deepEqual(await assignee(mk(), (j) => j.issues.delete('AIR-3')), ['rep-2', 'reporter']);
  // nothing resolvable → unassigned
  const none = await assignee(mk(), (j) => {
    j.issues.get('AIR-2').fields.reporter = null;
    j.issues.get('AIR-3').fields.reporter = null;
  });
  assert.equal(none, undefined);
});

test('email lookups are cached across decisions', async () => {
  const j = setup({ users: { 'bob@example.com': 'bob-acc' } });
  await run(j, { decisions: [mk(), mk({ path: 'lib/client.js' })], codeowners: 'client.js bob@example.com' });
  assert.equal(j.calls.filter((c) => c.path.startsWith('/rest/api/3/user/search')).length, 1);
});

test('assignment refused by Jira is recorded, not thrown', async () => {
  const j = setup();
  j.overrides.push({ match: (m, p) => p.endsWith('/assignee'), respond: (res) => res(400, { errors: { assignee: 'User cannot be assigned' } }) });
  const r = await run(j, { decisions: [mk({ owner: 'x' })] });
  const a = r.actions.find((x) => x.type === 'assign-failed');
  assert.equal(a.status, 400);
});

test('cycle decision: summary lists all members, links every work issue, no CODEOWNERS lookup', async () => {
  const j = setup();
  j.addIssue('AIR-4', { reporter: { accountId: 'rep-4' } });
  const sess = { ...sessionsById, s3: { id: 's3', issueKey: 'AIR-4', kind: 'agent', intent: 'refactor' } };
  const [d] = cycleDecisions([['s3', 's1', 's2']], NOW);
  const r = await syncDecisionIssues({ requestJira: j.requestJira, sessionsById: sess, projectKey: 'AIR', decisions: [d], codeowners: '* bob@example.com' });
  const key = r.issueKeyByDecisionId[d.id];
  assert.equal(j.issues.get(key).fields.summary, 'Airspace decision: merge-order cycle — AIR-2 vs AIR-3 vs AIR-4');
  assert.deepEqual(relates(j, key), ['AIR-2', 'AIR-3', 'AIR-4']);
  assert.ok(!j.calls.some((c) => c.path.includes('user/search')));
  assert.match(JSON.stringify(j.issues.get(key).fields.description), /merge plan has a cycle/);
  assert.equal(r.actions.find((a) => a.type === 'assign').source, 'reporter');
});

test('custom issue type, sessions without issue keys, and unknown sessions', async () => {
  const j = setup();
  const d = createDecision({ a: 'x1', b: 'x2', path: 'a.js', now: NOW });
  const r = await syncDecisionIssues({ requestJira: j.requestJira, projectKey: 'AIR', decisions: [d], issueTypeName: 'Decision', sessionsById: { x1: { label: 'bot' } } });
  const issue = j.issues.get(r.issueKeyByDecisionId[d.id]);
  assert.equal(issue.fields.issuetype.name, 'Decision');
  assert.equal(issue.fields.summary, 'Airspace decision: a.js — bot vs x2');
  assert.deepEqual(r.actions.map((a) => a.type), ['create']);
  assert.match(JSON.stringify(issue.fields.description), /\(not given\)/);
});

test('helpers: summary is capped, choice texts', () => {
  const d = mk({ path: 'x/'.repeat(200) });
  assert.ok(decisionSummary(d, sessionsById).length <= 254);
  assert.equal(decisionDescription(d).type, 'doc');
  const t = (choice) => choiceText({ ...d, choice }, sessionsById);
  assert.equal(t('B_FIRST'), 'B first: AIR-3 merges first');
  assert.equal(t('DROP_A'), 'Drop one: AIR-2 is dropped');
  assert.equal(t('DROP_B'), 'Drop one: AIR-3 is dropped');
  assert.equal(t('WHAT'), 'WHAT');
  assert.equal(choiceText({ ...d, choice: undefined }), 'unknown');
});

test('argument and response errors are clear', async () => {
  await assert.rejects(syncDecisionIssues({ requestJira: async () => {}, decisions: [] }), /projectKey required/);
  await assert.rejects(syncDecisionIssues({ projectKey: 'AIR' }), /requestJira function required/);
  const j = setup();
  j.overrides.push({ match: (m, p) => m === 'POST' && p === '/rest/api/3/issue', respond: (res) => res(201, {}) });
  await assert.rejects(run(j, { decisions: [mk()] }), /did not return a key/);
  const j2 = setup();
  j2.overrides.push({ match: (m, p) => m === 'POST' && p === '/rest/api/3/issue', respond: (res) => res(400, { errorMessages: ['bad'], errors: { issuetype: 'Specify a valid issue type' } }) });
  await assert.rejects(run(j2, { decisions: [mk()] }), (e) => e.name === 'JiraError' && e.status === 400 && /POST \/rest\/api\/3\/issue failed with 400: bad; issuetype: Specify a valid issue type/.test(e.message));
});
