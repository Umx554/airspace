// P5 UI resolvers (docs/UI_CONTRACT.md): demo scenario on the real engine, decisions from the
// UI, issue panel, tokens + settings (admin only), and the never-throw contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sqliteExec, fakeKvs } from './helpers.js';
import { migrateWith } from '../src/sql.js';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createService } from '../src/service.js';
import { createSettings, validateSettings, defaultSettings } from '../src/settings.js';
import { createUiHandlers, RESOLVER_NAMES, UI_TO_ENGINE } from '../src/ui/resolvers.js';
import { DEMO_REPO } from '../src/ui/demo.js';

const NOW = 1_800_000_000_000;

async function makeUi({ admin = true, env = {} } = {}) {
  const exec = sqliteExec();
  await migrateWith(exec);
  const store = createStore(exec);
  const kvs = fakeKvs();
  const auth = createAuth({ kvs, store });
  const settings = createSettings({ kvs, env });
  const jiraCalls = [];
  const clock = { t: NOW };
  const service = createService({
    store,
    auth,
    clock: () => clock.t,
    env,
    jiraModules: async () => ({
      syncDecisionIssues: async (o) => {
        jiraCalls.push(['issues', o]);
        return { issueKeyByDecisionId: Object.fromEntries(o.decisions.map((d, i) => [d.id, `AIR-${100 + i}`])) };
      },
      syncBlocksLinks: async (o) => {
        jiraCalls.push(['links', o]);
        return { links: [] };
      },
    }),
    requestJira: async (path) => {
      jiraCalls.push(['request', path]);
      return { ok: true, status: 200, json: async () => ({}) };
    },
    getSettings: () => settings.get(),
  });
  const adminState = { admin };
  const ui = createUiHandlers({
    service,
    store,
    settings,
    isAdmin: async () => adminState.admin,
    displayName: async (id) => (id === 'acc-lead' ? 'Lea Lead' : null),
    clock: () => clock.t,
  });
  return { exec, store, kvs, service, ui, jiraCalls, adminState, clock, settings };
}

const CTX = { accountId: 'acc-user' };

test('exposes exactly the 11 contract resolvers', async () => {
  const { ui } = await makeUi();
  assert.deepEqual(Object.keys(ui).sort(), [...RESOLVER_NAMES].sort());
  assert.equal(RESOLVER_NAMES.length, 11);
});

test('empty install: getRepos/getOverview return empty shapes', async () => {
  const { ui } = await makeUi();
  assert.deepEqual(await ui.getRepos({}, CTX), { ok: true, repos: [], demo: false });
  const o = await ui.getOverview({}, CTX);
  assert.equal(o.ok, true);
  assert.equal(o.repoId, null);
  assert.deepEqual([o.sessions, o.overlaps, o.decisions, o.plan.steps, o.unknown], [[], [], [], [], []]);
  assert.deepEqual(await ui.getOverview({ repoId: 'nope/x' }, CTX), { ok: false, error: 'unknown repo' });
});

test('loadDemo: real engine → HIGH overlap, OPEN decision, plan, unknown activity; no Jira calls', async () => {
  const { ui, jiraCalls } = await makeUi();
  const r = await ui.loadDemo({}, CTX);
  assert.deepEqual(r, { ok: true, repoId: DEMO_REPO, decisions: 1 });
  assert.deepEqual(jiraCalls, [], 'the demo repo never touches Jira');

  const repos = await ui.getRepos({}, CTX);
  assert.equal(repos.demo, true);
  assert.deepEqual(repos.repos, [{ repoId: DEMO_REPO, sessions: 4, openDecisions: 1 }]);

  const o = await ui.getOverview({}, CTX); // only repo → defaults to the demo
  assert.equal(o.repoId, DEMO_REPO);
  assert.equal(o.sessions.length, 4);
  const alice = o.sessions.find((s) => s.label === 'alice-claude');
  assert.equal(alice.kind, 'agent');
  assert.equal(alice.status, 'active');
  assert.equal(alice.synced, true);
  assert.equal(alice.files, 2);
  assert.equal(alice.issueKey, 'DEMO-12');
  assert.equal(o.sessions.find((s) => s.label === 'carol').kind, 'human');

  const high = o.overlaps.filter((x) => x.severity === 'HIGH');
  assert.equal(high.length, 1);
  assert.equal(high[0].path, 'src/http/retry.js');
  assert.equal(high[0].linesA, '18-24');
  assert.equal(high[0].linesB, '22-23');
  assert.deepEqual(Object.keys(high[0].a).sort(), ['branch', 'id', 'intent', 'issueKey', 'kind', 'label']);
  assert.ok(high[0].decisionId);
  assert.ok(o.overlaps.some((x) => x.severity === 'MED'), 'carol is near alice');
  assert.ok(o.overlaps.some((x) => x.severity === 'POSSIBLE' && x.pathB), 'shared identifier across files');

  assert.equal(o.decisions.length, 1);
  const d = o.decisions[0];
  assert.equal(d.id, high[0].decisionId);
  assert.equal(d.state, 'OPEN');
  assert.equal(d.jiraKey, null);
  assert.equal(d.lines, '18-24');
  assert.equal(d.choice, null);
  assert.equal(d.escalated, false);
  assert.equal(d.createdAt, NOW);
  assert.deepEqual(d.options.map((x) => x.choice), ['A_FIRST', 'B_FIRST', 'KEEP_A', 'KEEP_B', 'BOTH']);
  assert.match(d.options[0].label, /alice-claude|bob-codex/);

  assert.ok(o.plan.steps.length >= 3);
  assert.deepEqual(o.plan.steps.map((s) => s.position), o.plan.steps.map((_, i) => i + 1));
  assert.ok(o.plan.steps.some((s) => s.blockedBy.length && s.reason === 'heuristic'));
  assert.deepEqual(o.unknown.map((u) => u.branch), ['hotfix/manual-patch']);
  assert.equal(typeof o.unknown[0].lastPushAt, 'number');
  assert.ok(o.unknown[0].note);
});

test('decide from the UI: KEEP_A maps to the engine, records the account, re-plans; demo stays out of Jira', async () => {
  const { ui, store, jiraCalls } = await makeUi();
  await ui.loadDemo({}, CTX);
  let o = await ui.getOverview({ repoId: DEMO_REPO }, CTX);
  const d = o.decisions[0];

  assert.deepEqual(await ui.decide({ decisionId: d.id, choice: 'OTHER' }, CTX), {
    ok: false,
    error: `choice must be one of ${Object.keys(UI_TO_ENGINE).join(', ')}`,
  });
  assert.deepEqual(await ui.decide({ decisionId: 'nope', choice: 'BOTH' }, CTX), { ok: false, error: 'unknown decision' });

  const r = await ui.decide({ decisionId: d.id, choice: 'A_FIRST', note: '  jitter first  ' }, CTX);
  assert.equal(r.ok, true);
  assert.equal(r.decision.state, 'DECIDED');
  assert.equal(r.decision.choice, 'A_FIRST');
  assert.equal(r.decision.note, 'jitter first');
  assert.equal(r.decision.decidedAt, NOW);
  const stored = await store.getDecision(d.id);
  assert.equal(stored.decision.decidedBy, 'acc-user');

  o = await ui.getOverview({ repoId: DEMO_REPO }, CTX);
  const second = o.plan.steps.find((s) => s.session.id === d.b.id);
  assert.equal(second.reason, 'decision');
  assert.ok(second.blockedBy.some((x) => x.id === d.a.id));
  assert.equal((await ui.getRepos({}, CTX)).repos[0].openDecisions, 0);

  // Deciding twice is refused by the engine, as an error object.
  const again = await ui.decide({ decisionId: d.id, choice: 'BOTH' }, CTX);
  assert.equal(again.ok, false);
  assert.match(again.error, /DECIDED/);
  assert.deepEqual(jiraCalls, []);
});

test('decide KEEP_B is stored as DROP_A and shown as KEEP_B', async () => {
  const { ui, store } = await makeUi();
  await ui.loadDemo({}, CTX);
  const d = (await ui.getOverview({}, CTX)).decisions[0];
  const r = await ui.decide({ decisionId: d.id, choice: 'KEEP_B' }, CTX);
  assert.equal(r.decision.choice, 'KEEP_B');
  assert.equal((await store.getDecision(d.id)).decision.choice, 'DROP_A');
});

test('getIssue: sessions of the issue, overlaps/decisions touching them; empty for others; validation', async () => {
  const { ui } = await makeUi();
  await ui.loadDemo({}, CTX);
  const r = await ui.getIssue({ issueKey: 'DEMO-14' }, CTX);
  assert.equal(r.ok, true);
  assert.equal(r.issueKey, 'DEMO-14');
  assert.equal(r.repoId, DEMO_REPO);
  assert.deepEqual(r.sessions.map((s) => s.label), ['bob-codex']);
  assert.ok(r.overlaps.length >= 2);
  assert.ok(r.overlaps.every((o) => o.a.issueKey === 'DEMO-14' || o.b.issueKey === 'DEMO-14'));
  assert.equal(r.decisions.length, 1);

  const none = await ui.getIssue({ issueKey: 'AIR-999' }, CTX);
  assert.deepEqual([none.ok, none.repoId, none.sessions, none.overlaps, none.decisions, none.plan.steps], [true, null, [], [], [], []]);
  assert.deepEqual(await ui.getIssue({ issueKey: 'not a key' }, CTX), { ok: false, error: 'invalid issueKey' });
});

test('resetDemo removes everything for the demo repo', async () => {
  const { ui, exec } = await makeUi();
  await ui.loadDemo({}, CTX);
  await ui.loadDemo({}, CTX); // reloading replaces, does not duplicate
  assert.equal((await ui.getRepos({}, CTX)).repos[0].sessions, 4);
  assert.deepEqual(await ui.resetDemo({}, CTX), { ok: true });
  assert.deepEqual(await ui.getRepos({}, CTX), { ok: true, repos: [], demo: false });
  for (const t of ['sessions', 'hunks', 'overlaps', 'decisions', 'clearances', 'radar_ver', 'repos']) {
    assert.equal((await exec(`SELECT COUNT(*) AS n FROM ${t}`, []))[0].n, 0, t);
  }
});

test('demo sessions never expire in the scheduled job', async () => {
  const { ui, service, clock, store } = await makeUi();
  await ui.loadDemo({}, CTX);
  clock.t += 24 * 60 * 60_000;
  const r = await service.scheduled();
  assert.equal(r.expired, 0);
  assert.ok((await store.listSessions(DEMO_REPO)).every((s) => s.status === 'active'));
});

test('tokens: admin only; issue shows the token once, list has hashes only, revoke removes', async () => {
  const { ui, adminState } = await makeUi({ admin: false });
  for (const name of ['listTokens', 'issueToken', 'revokeToken', 'saveSettings']) {
    assert.deepEqual(await ui[name]({ label: 'x', hash: 'a'.repeat(64), settings: {} }, CTX), { ok: false, error: 'admin only' }, name);
  }
  adminState.admin = true;
  assert.deepEqual(await ui.issueToken({ label: '' }, CTX), { ok: false, error: 'label required (max 128 characters)' });
  const t = await ui.issueToken({ label: 'alice laptop', repoId: 'Bitbucket.org/Acme/Shop' }, CTX);
  assert.equal(t.ok, true);
  assert.match(t.token, /^as_/);
  assert.equal(t.client.label, 'alice laptop');
  assert.equal(t.client.repoId, 'bitbucket.org/acme/shop');
  assert.equal(t.client.revoked, false);
  const l = await ui.listTokens({}, CTX);
  assert.equal(l.clients.length, 1);
  assert.equal(l.clients[0].hash, t.client.hash);
  assert.ok(!JSON.stringify(l).includes(t.token), 'the token is never listed');
  assert.deepEqual(await ui.revokeToken({ hash: 'zz' }, CTX), { ok: false, error: 'invalid hash' });
  assert.deepEqual(await ui.revokeToken({ hash: t.client.hash }, CTX), { ok: true });
  assert.deepEqual((await ui.listTokens({}, CTX)).clients, []);
});

test('admin check failing (Jira error) counts as not admin', async () => {
  const { store, service, settings } = await makeUi();
  const ui = createUiHandlers({ service, store, settings, isAdmin: async () => { throw new Error('403'); } });
  assert.deepEqual(await ui.listTokens({}, CTX), { ok: false, error: 'admin only' });
});

test('settings: defaults, validation, saved values reach the engine (noise globs)', async () => {
  const { ui, service } = await makeUi({ env: { SESSION_TTL_MIN: '45' } });
  const g = await ui.getSettings({}, CTX);
  assert.deepEqual(g, { ok: true, settings: { noiseGlobs: [], sessionTimeoutMin: 45, staleAfterMin: 10, unknownPolicy: 'ALLOW' } });

  for (const bad of [{ noiseGlobs: 'x' }, { sessionTimeoutMin: 2 }, { sessionTimeoutMin: 1.5 }, { staleAfterMin: 0 }, { unknownPolicy: 'MAYBE' }, { noiseGlobs: ['a'.repeat(201)] }]) {
    const r = await ui.saveSettings({ settings: bad }, CTX);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(r.error);
  }
  assert.equal((await ui.saveSettings({}, CTX)).ok, false);

  await ui.loadDemo({}, CTX);
  const s = await ui.saveSettings({ settings: { noiseGlobs: [' src/http/ ', 'src/http/', ''], unknownPolicy: 'block' } }, CTX);
  assert.deepEqual(s.settings, { noiseGlobs: ['src/http/'], sessionTimeoutMin: 45, staleAfterMin: 10, unknownPolicy: 'BLOCK' });
  assert.deepEqual((await ui.getSettings({}, CTX)).settings, s.settings);

  await service.analyse(DEMO_REPO);
  assert.equal(service.policy.unknown, 'BLOCK');
  const o = await ui.getOverview({ repoId: DEMO_REPO }, CTX);
  assert.ok(!o.overlaps.some((x) => x.path.startsWith('src/http/')), 'noise globs drop those hunks');
  assert.ok(o.decisions.every((d) => d.state === 'CLOSED' || d.state === 'OPEN'));
});

test('validateSettings / defaultSettings unit', () => {
  const d = defaultSettings({});
  assert.deepEqual(d, { noiseGlobs: [], sessionTimeoutMin: 30, staleAfterMin: 10, unknownPolicy: 'ALLOW' });
  assert.equal(defaultSettings({ UNKNOWN_POLICY: 'block' }).unknownPolicy, 'BLOCK');
  assert.deepEqual(validateSettings({ sessionTimeoutMin: '60' }, d), { ok: true, settings: { ...d, sessionTimeoutMin: 60 } });
  assert.equal(validateSettings(null, d).ok, false);
  assert.equal(validateSettings({ noiseGlobs: new Array(51).fill('x') }, d).ok, false);
});

test('session timeout from settings drives expiry', async () => {
  const { ui, service, store, clock } = await makeUi();
  await ui.saveSettings({ settings: { sessionTimeoutMin: 120 } }, CTX);
  await store.ensureRepo('github.com/a/b', { salt: 's'.repeat(32), now: NOW });
  await store.upsertSession({ id: 's1', repoId: 'github.com/a/b', status: 'active', heartbeat: NOW, startedAt: NOW });
  clock.t = NOW + 60 * 60_000; // 60 min < 120
  assert.equal((await service.scheduled()).expired, 0);
  clock.t = NOW + 121 * 60_000;
  assert.equal((await service.scheduled()).expired, 1);
});

test('never throws: store failures become {ok:false}', async () => {
  const { service, settings } = await makeUi();
  const broken = new Proxy({}, { get: () => async () => { throw new Error('db down'); } });
  const ui = createUiHandlers({ service, store: broken, settings, isAdmin: async () => true });
  for (const name of RESOLVER_NAMES) {
    const r = await ui[name]({ issueKey: 'AIR-1', decisionId: 'x', choice: 'BOTH', hash: 'a'.repeat(64), label: 'l', settings: {} }, CTX);
    assert.equal(typeof r.ok, 'boolean', name);
    if (!r.ok) assert.equal(typeof r.error, 'string', name);
  }
  assert.deepEqual(await ui.getRepos(), { ok: false, error: 'Something went wrong. Try again.' });
});
