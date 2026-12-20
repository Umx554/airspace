import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as f from '../src/frontend/format.js';
import * as m from '../src/frontend/mockData.js';

const SEC = 1000;
const MIN = 60 * SEC;

test('relativeTime: buckets and never', () => {
  const now = m.NOW;
  assert.equal(f.relativeTime(null, now), 'never');
  assert.equal(f.relativeTime(undefined, now), 'never');
  assert.equal(f.relativeTime('x', now), 'never');
  assert.equal(f.relativeTime(now + 5 * SEC, now), 'just now'); // clock skew
  assert.equal(f.relativeTime(now - 3 * SEC, now), 'just now');
  assert.equal(f.relativeTime(now - 45 * SEC, now), '45 s ago');
  assert.equal(f.relativeTime(now - 3 * MIN, now), '3 min ago');
  assert.equal(f.relativeTime(now - 2 * 60 * MIN, now), '2 h ago');
  assert.equal(f.relativeTime(now - 3 * 24 * 60 * MIN, now), '3 d ago');
  assert.equal(typeof f.relativeTime(Date.now() - 20 * SEC), 'string');
});

test('severity: HIGH red, MED yellow, POSSIBLE purple "possible", LOW grey', () => {
  assert.equal(f.severityAppearance('HIGH'), 'removed');
  assert.equal(f.severityAppearance('MED'), 'moved');
  assert.equal(f.severityAppearance('POSSIBLE'), 'new');
  assert.equal(f.severityAppearance('LOW'), 'default');
  assert.equal(f.severityAppearance('WAT'), 'default');
  assert.equal(f.severityLabel('POSSIBLE'), 'possible');
  assert.equal(f.severityLabel('HIGH'), 'HIGH');
  assert.equal(f.severityLabel('WAT'), 'WAT');
  assert.equal(f.severityLabel(null), 'unknown');
  assert.match(f.severityHelp('POSSIBLE'), /maybe/);
  assert.equal(f.severityHelp('WAT'), '');
});

test('sortOverlaps: worst first, stable by path, does not mutate', () => {
  const input = m.mockOverview.overlaps;
  const before = input.map((o) => o.id);
  const sorted = f.sortOverlaps(input);
  assert.deepEqual(sorted.map((o) => o.severity), ['HIGH', 'POSSIBLE', 'LOW']);
  assert.deepEqual(input.map((o) => o.id), before);
  assert.deepEqual(f.sortOverlaps([{ severity: 'X', path: 'b' }, { severity: 'X', path: 'a' }]).map((o) => o.path), ['a', 'b']);
  assert.deepEqual(f.sortOverlaps(), []);
});

test('lineRange', () => {
  assert.equal(f.lineRange('18-24'), 'lines 18–24');
  assert.equal(f.lineRange('40-40'), 'line 40');
  assert.equal(f.lineRange('7'), 'line 7');
  assert.equal(f.lineRange(' 1 - 3 '), 'lines 1–3');
  assert.equal(f.lineRange(''), '');
  assert.equal(f.lineRange(null), '');
  assert.equal(f.lineRange('a,b'), 'lines a,b');
});

test('refName, kind lozenges', () => {
  assert.equal(f.refName(m.refA), 'claude-checkout (feat/checkout-tax)');
  assert.equal(f.refName({ id: 's-9' }), 's-9');
  assert.equal(f.refName({}), 'session');
  assert.equal(f.refName(null), 'unknown session');
  assert.equal(f.kindAppearance('agent'), 'new');
  assert.equal(f.kindAppearance('human'), 'inprogress');
  assert.equal(f.kindLabel('agent'), 'agent');
  assert.equal(f.kindLabel('human'), 'human');
  assert.equal(f.kindLabel(undefined), 'human');
});

test('optionLabel: backend label first, plain-words fallback', () => {
  const d = m.openDecision;
  assert.equal(f.optionLabel('A_FIRST', d), 'claude-checkout (feat/checkout-tax) merges first');
  const bare = { a: m.refA, b: m.refB, options: [] };
  assert.equal(f.optionLabel('A_FIRST', bare), 'claude-checkout merges first');
  assert.equal(f.optionLabel('B_FIRST', bare), 'alice merges first');
  assert.equal(f.optionLabel('KEEP_A', bare), "Keep claude-checkout's change");
  assert.equal(f.optionLabel('KEEP_B', bare), "Keep alice's change");
  assert.equal(f.optionLabel('DROP_A', bare), "Drop claude-checkout's change");
  assert.equal(f.optionLabel('DROP_B', bare), "Drop alice's change");
  assert.equal(f.optionLabel('BOTH', bare), 'Keep both, coordinate');
  assert.match(f.optionLabel('OTHER', bare), /note/);
  assert.equal(f.optionLabel('A_FIRST', null), 'A merges first');
  assert.equal(f.optionLabel('B_FIRST', {}), 'B merges first');
  assert.equal(f.optionLabel('ZZZ', bare), 'ZZZ');
  assert.equal(f.optionLabel(null, bare), 'no choice');
});

test('decision states and ordering', () => {
  assert.equal(f.decisionStateAppearance('OPEN'), 'moved');
  assert.equal(f.decisionStateAppearance('DECIDED'), 'success');
  assert.equal(f.decisionStateAppearance('STALE'), 'removed');
  assert.equal(f.decisionStateAppearance('WAT'), 'default');
  assert.equal(f.decisionStateLabel('OPEN'), 'needs a decision');
  assert.match(f.decisionStateLabel('STALE'), /stale/);
  assert.equal(f.decisionStateLabel('WAT'), 'wat');
  assert.equal(f.decisionStateLabel(undefined), '');
  assert.equal(f.needsDecision(m.openDecision), true);
  assert.equal(f.needsDecision(m.staleDecision), true);
  assert.equal(f.needsDecision(m.decidedDecision), false);
  assert.equal(f.needsDecision(null), false);
  const closed = { ...m.decidedDecision, id: 'd-4', state: 'CLOSED' };
  const sorted = f.sortDecisions([closed, m.decidedDecision, m.openDecision, m.staleDecision]);
  assert.deepEqual(sorted.map((d) => d.id), ['d-2', 'd-1', 'd-3', 'd-4']); // escalated stale, open, decided, closed
  assert.deepEqual(f.sortDecisions(), []);
  assert.deepEqual(f.sortDecisions([{ id: 'x', state: 'OPEN' }, { id: 'y', state: 'OPEN' }]).map((d) => d.id), ['x', 'y']);
});

test('session status appearance', () => {
  assert.equal(f.sessionStatusAppearance('active'), 'success');
  assert.equal(f.sessionStatusAppearance('merged'), 'inprogress');
  assert.equal(f.sessionStatusAppearance('abandoned'), 'removed');
  assert.equal(f.sessionStatusAppearance('expired'), 'default');
  assert.equal(f.sessionStatusAppearance('???'), 'default');
});

test('planStepText: blocked by + reason; never claims nothing else exists', () => {
  const [first, second] = m.mockOverview.plan.steps;
  assert.match(f.planStepText(first), /Not blocked by anyone Airspace can see/);
  assert.equal(f.planStepText(second), 'Blocked by claude-checkout (feat/checkout-tax) (suggested: smaller change first).');
  assert.equal(f.planStepText({ blockedBy: [m.refB], reason: 'decision' }), 'Blocked by alice (fix/rounding) (set by a decision).');
  assert.equal(f.planStepText({ blockedBy: [m.refB], reason: 'none' }), 'Blocked by alice (fix/rounding).');
  assert.match(f.planStepText(null), /Not blocked/);
});

test('summaryText: honest, counts, never "all clear"', () => {
  const s = f.summaryText(m.mockOverview);
  assert.equal(s, '2 active sessions, 3 overlaps, 1 HIGH, 1 possible; 1 decision waiting. Airspace only sees work that reports to it; other activity may exist.');
  const e = f.summaryText(m.mockOverviewEmpty);
  assert.match(e, /^0 active sessions, 0 overlaps; no decisions waiting\./);
  assert.match(e, /other activity may exist/);
  for (const t of [s, e, f.summaryText(null)]) assert.doesNotMatch(t, /all clear|all-clear|no conflicts/i);
  assert.equal(f.plural(1, 'overlap'), '1 overlap');
});

test('shortSha, globs round trip', () => {
  assert.equal(f.shortSha('a1b2c3d4e5f6'), 'a1b2c3d');
  assert.equal(f.shortSha(null), '');
  assert.deepEqual(f.parseGlobs(' a.json \n\n# comment\r\n**/*.snap\na.json\n'), ['a.json', '**/*.snap']);
  assert.deepEqual(f.parseGlobs(undefined), []);
  assert.equal(f.globsToText(m.mockSettings.settings.noiseGlobs), 'package-lock.json\n**/*.snap');
  assert.equal(f.globsToText(undefined), '');
});

test('settingsFromForm validates and converts', () => {
  const good = f.settingsFromForm({ noiseGlobs: 'a\nb', sessionTimeoutMin: '30', staleAfterMin: '60', unknownPolicy: 'BLOCK' });
  assert.deepEqual(good, { ok: true, settings: { noiseGlobs: ['a', 'b'], sessionTimeoutMin: 30, staleAfterMin: 60, unknownPolicy: 'BLOCK' } });
  assert.equal(f.settingsFromForm({ sessionTimeoutMin: '0', staleAfterMin: '60', unknownPolicy: 'ALLOW' }).ok, false);
  assert.equal(f.settingsFromForm({ sessionTimeoutMin: '1.5', staleAfterMin: '60', unknownPolicy: 'ALLOW' }).ok, false);
  assert.match(f.settingsFromForm({ sessionTimeoutMin: '5', staleAfterMin: 'x', unknownPolicy: 'ALLOW' }).error, /Stale/);
  assert.match(f.settingsFromForm({ sessionTimeoutMin: '5', staleAfterMin: '5', unknownPolicy: 'MAYBE' }).error, /ALLOW or BLOCK/);
  // round trip from the mock settings
  const s = m.mockSettings.settings;
  const rt = f.settingsFromForm({ ...s, noiseGlobs: f.globsToText(s.noiseGlobs), sessionTimeoutMin: String(s.sessionTimeoutMin), staleAfterMin: String(s.staleAfterMin) });
  assert.deepEqual(rt.settings, s);
});

test('isAdminOnlyError and normalizeResult', () => {
  assert.equal(f.isAdminOnlyError(m.mockAdminOnly.error), true);
  assert.equal(f.isAdminOnlyError('boom'), false);
  assert.equal(f.isAdminOnlyError(undefined), false);
  assert.equal(f.normalizeResult(m.mockRepos), m.mockRepos);
  assert.deepEqual(f.normalizeResult({ ok: false }), { ok: false, error: 'Request failed.' });
  assert.deepEqual(f.normalizeResult(m.mockAdminOnly), m.mockAdminOnly);
  assert.deepEqual(f.normalizeResult(new Error('net down')), { ok: false, error: 'net down' });
  assert.deepEqual(f.normalizeResult(new Error('')), { ok: false, error: 'Request failed.' });
  assert.deepEqual(f.normalizeResult(undefined), { ok: false, error: 'Unexpected response from Airspace.' });
  assert.equal(f.normalizeResult('x').ok, false);
});

test('mock data matches the P5 UI contract shapes', () => {
  const isRef = (r) => ['id', 'label', 'branch', 'issueKey', 'kind', 'intent'].every((k) => k in r) && ['agent', 'human'].includes(r.kind);
  assert.equal(m.mockRepos.ok, true);
  for (const r of m.mockRepos.repos) assert.deepEqual(Object.keys(r).sort(), ['openDecisions', 'repoId', 'sessions']);
  assert.equal(typeof m.mockRepos.demo, 'boolean');
  for (const v of [m.mockOverview, m.mockOverviewEmpty, m.mockIssue, m.mockIssueEmpty]) {
    assert.equal(v.ok, true);
    for (const k of ['repoId', 'generatedAt', 'sessions', 'overlaps', 'decisions', 'plan', 'unknown']) assert.ok(k in v, k);
    for (const s of v.sessions) {
      for (const k of ['id', 'label', 'kind', 'branch', 'issueKey', 'intent', 'status', 'lastSeen', 'headSha', 'synced', 'files']) assert.ok(k in s, k);
      assert.ok(['active', 'expired', 'merged', 'abandoned'].includes(s.status));
    }
    for (const o of v.overlaps) {
      assert.ok(['HIGH', 'MED', 'POSSIBLE', 'LOW'].includes(o.severity));
      assert.ok(isRef(o.a) && isRef(o.b));
      for (const k of ['id', 'path', 'pathB', 'linesA', 'linesB', 'decisionId']) assert.ok(k in o, k);
    }
    for (const st of v.plan.steps) {
      assert.ok(isRef(st.session));
      assert.ok(st.blockedBy.every(isRef));
      assert.ok(['decision', 'heuristic', 'none'].includes(st.reason));
    }
    for (const u of v.unknown) for (const k of ['branch', 'lastPushAt', 'note']) assert.ok(k in u, k);
  }
  assert.equal(m.mockIssue.issueKey, 'DEMO-1');
  assert.ok(m.mockIssue.sessions.every((s) => s.issueKey === 'DEMO-1'));
  const decisionKeys = ['id', 'state', 'path', 'lines', 'a', 'b', 'jiraKey', 'owner', 'choice', 'note', 'staleReason', 'escalated', 'createdAt', 'decidedAt', 'options'];
  for (const d of [m.openDecision, m.staleDecision, m.decidedDecision, m.mockDecideResult.decision]) {
    assert.deepEqual(Object.keys(d).sort(), [...decisionKeys].sort());
    assert.ok(isRef(d.a) && isRef(d.b));
    assert.ok(d.options.every((o) => typeof o.choice === 'string' && typeof o.label === 'string'));
  }
  for (const c of [...m.mockTokens.clients, m.mockIssueToken.client]) {
    assert.deepEqual(Object.keys(c).sort(), ['createdAt', 'hash', 'label', 'lastUsedAt', 'repoId', 'revoked']);
  }
  assert.equal(typeof m.mockIssueToken.token, 'string');
  assert.deepEqual(Object.keys(m.mockSettings.settings).sort(), ['noiseGlobs', 'sessionTimeoutMin', 'staleAfterMin', 'unknownPolicy']);
  assert.equal(m.mockLoadDemo.repoId, 'demo/airspace-demo');
  assert.equal(m.mockResetDemo.ok, true);
  assert.deepEqual(m.mockReposEmpty.repos, []);
});
