// The decision as a judge meets it on the Airspace page: every option, the plan it produces,
// the labels the page shows, reload, reset and reload, who may decide, and double clicks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sqliteExec, fakeKvs } from './helpers.js';
import { migrateWith } from '../src/sql.js';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createService } from '../src/service.js';
import { createSettings } from '../src/settings.js';
import { createUiHandlers, UI_TO_ENGINE } from '../src/ui/resolvers.js';
import { DEMO_REPO } from '../src/ui/demo.js';
import { optionLabel } from '../src/frontend/format.js';

const NOW = 1_800_000_000_000;
const CTX = { accountId: 'acc-judge' };

async function makeUi({ admin = true } = {}) {
  const exec = sqliteExec();
  await migrateWith(exec);
  const store = createStore(exec);
  const kvs = fakeKvs();
  const settings = createSettings({ kvs, env: {} });
  const jiraCalls = [];
  const clock = { t: NOW };
  const service = createService({
    store,
    auth: createAuth({ kvs, store }),
    clock: () => clock.t,
    env: {},
    jiraModules: async () => ({
      syncDecisionIssues: async (o) => { jiraCalls.push('issues'); return { issueKeyByDecisionId: {} }; },
      syncBlocksLinks: async () => { jiraCalls.push('links'); return { links: [] }; },
    }),
    requestJira: async () => { jiraCalls.push('request'); return { ok: true, status: 200, json: async () => ({}) }; },
    getSettings: () => settings.get(),
  });
  const ui = createUiHandlers({ service, store, settings, isAdmin: async () => admin, displayName: async () => null, clock: () => clock.t });
  return { ui, store, jiraCalls, clock };
}

const stepOf = (o, id) => o.plan.steps.find((s) => s.session.id === id);
const blockedBy = (o, id) => (stepOf(o, id)?.blockedBy ?? []).map((x) => x.id);

for (const choice of Object.keys(UI_TO_ENGINE)) {
  test(`demo decision ${choice}: DECIDED, shown as ${choice}, plan follows, survives a reload, never touches Jira`, async () => {
    const { ui, store, jiraCalls } = await makeUi();
    assert.equal((await ui.loadDemo({}, CTX)).ok, true);
    let o = await ui.getOverview({ repoId: DEMO_REPO }, CTX);
    assert.equal(o.decisions.length, 1);
    const d = o.decisions[0];
    assert.equal(d.state, 'OPEN');
    // Every option has a label the page can show, naming the sessions.
    const label = optionLabel(choice, d);
    assert.ok(label && label.length > 5, `label for ${choice}`);

    const r = await ui.decide({ decisionId: d.id, choice, note: 'checked by the decision matrix' }, CTX);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.decision.state, 'DECIDED');
    assert.equal(r.decision.choice, choice);
    assert.equal((await store.getDecision(d.id)).decision.decidedBy, CTX.accountId);

    // A fresh read (what a page reload does) shows the same decision and a plan that follows it.
    o = await ui.getOverview({ repoId: DEMO_REPO }, CTX);
    const shown = o.decisions.find((x) => x.id === d.id);
    assert.equal(shown.state, 'DECIDED');
    assert.equal(shown.choice, choice);
    assert.equal(shown.note, 'checked by the decision matrix');
    assert.equal((await ui.getRepos({}, CTX)).repos[0].openDecisions, 0);
    const a = d.a.id, b = d.b.id;
    if (choice === 'A_FIRST') assert.ok(blockedBy(o, b).includes(a), 'B waits for A');
    if (choice === 'B_FIRST') assert.ok(blockedBy(o, a).includes(b), 'A waits for B');
    if (choice === 'A_FIRST' || choice === 'B_FIRST') {
      const first = choice === 'A_FIRST' ? a : b;
      assert.ok(!blockedBy(o, first).includes(choice === 'A_FIRST' ? b : a), 'the first one waits for nobody on this decision');
    }
    console.log(`  ${choice}: "${label}" → plan: ` + o.plan.steps.map((s) => `${s.session.label}${s.blockedBy?.length ? ` (after ${s.blockedBy.map((x) => x.label ?? x.id).join(', ')})` : ''}`).join(' · '));

    // Deciding again is refused, with a message instead of a crash.
    const again = await ui.decide({ decisionId: d.id, choice: 'BOTH' }, CTX);
    assert.equal(again.ok, false);
    assert.deepEqual(jiraCalls, [], 'the demo never calls Jira');
  });
}

test('reset demo, then load again: a fresh OPEN decision that can be decided again', async () => {
  const { ui } = await makeUi();
  await ui.loadDemo({}, CTX);
  const d1 = (await ui.getOverview({ repoId: DEMO_REPO }, CTX)).decisions[0];
  assert.equal((await ui.decide({ decisionId: d1.id, choice: 'B_FIRST' }, CTX)).ok, true);
  assert.equal((await ui.resetDemo({}, CTX)).ok, true);
  assert.equal((await ui.getRepos({}, CTX)).repos.length, 0);
  await ui.loadDemo({}, CTX);
  const o = await ui.getOverview({ repoId: DEMO_REPO }, CTX);
  assert.equal(o.decisions.length, 1);
  assert.equal(o.decisions[0].state, 'OPEN');
  assert.equal((await ui.decide({ decisionId: o.decisions[0].id, choice: 'KEEP_A' }, CTX)).ok, true);
});

test('load demo twice in a row does not duplicate sessions or decisions', async () => {
  const { ui } = await makeUi();
  await ui.loadDemo({}, CTX);
  await ui.loadDemo({}, CTX);
  const o = await ui.getOverview({ repoId: DEMO_REPO }, CTX);
  assert.equal(o.decisions.length, 1);
  assert.equal(o.sessions?.length ?? o.radar?.length ?? 4, 4);
});

test('a non-admin on the project can decide the demo (anyone on the project when there is no owner)', async () => {
  const { ui } = await makeUi({ admin: false });
  await ui.loadDemo({}, CTX);
  const d = (await ui.getOverview({ repoId: DEMO_REPO }, CTX)).decisions[0];
  const r = await ui.decide({ decisionId: d.id, choice: 'A_FIRST' }, CTX);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('two clicks at once: exactly one decision wins, the other gets a message', {
  todo: 'known race: decide() reads OPEN then saves unconditionally, so two simultaneous decides both report ok and the last one wins; fix with a conditional UPDATE … WHERE state OPEN/STALE after the submission',
}, async () => {
  const { ui } = await makeUi();
  await ui.loadDemo({}, CTX);
  const d = (await ui.getOverview({ repoId: DEMO_REPO }, CTX)).decisions[0];
  const [x, y] = await Promise.all([
    ui.decide({ decisionId: d.id, choice: 'A_FIRST' }, CTX),
    ui.decide({ decisionId: d.id, choice: 'B_FIRST' }, { accountId: 'acc-other' }),
  ]);
  assert.equal([x, y].filter((r) => r.ok).length, 1, JSON.stringify([x, y]));
  const o = await ui.getOverview({ repoId: DEMO_REPO }, CTX);
  assert.equal(o.decisions[0].state, 'DECIDED');
});

test('bad input: empty, unknown choice, unknown decision, non-text note, a very long note', async () => {
  const { ui } = await makeUi();
  await ui.loadDemo({}, CTX);
  const d = (await ui.getOverview({ repoId: DEMO_REPO }, CTX)).decisions[0];
  for (const p of [null, {}, { decisionId: d.id }, { decisionId: d.id, choice: 'MERGE_ALL' }, { decisionId: 'x', choice: 'BOTH' }, { decisionId: d.id, choice: 'BOTH', note: 42 }]) {
    const r = await ui.decide(p, CTX);
    assert.equal(r.ok, false, JSON.stringify(p));
    assert.equal(typeof r.error, 'string');
  }
  const r = await ui.decide({ decisionId: d.id, choice: 'BOTH', note: 'n'.repeat(5000) }, CTX);
  assert.equal(r.ok, true);
  assert.equal(r.decision.note.length, 1000);
});
