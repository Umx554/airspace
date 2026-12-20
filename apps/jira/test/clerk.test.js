// S1 Rovo agent "Airspace Clerk" (#93, D71): one rovo:agent module, read-only, reusing the
// airspace-brief and airspace-check actions. These tests pin the manifest shape and the
// tool answers the agent's prompt relies on, on the real demo scenario, with a Rovo-shaped
// invocation context (the accountId in payload.context, no principal argument).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeApp } from './helpers.js';
import { createMcpTools } from '../src/mcp.js';
import { loadDemo, DEMO_REPO } from '../src/ui/demo.js';

const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');

/** The rovo:agent block: from "  rovo:agent:" to the next top-level module key. */
function agentBlock() {
  const m = /^ {2}rovo:agent:\n([\s\S]*?)(?=^ {2}[a-z:]+:\n)/m.exec(manifest);
  assert.ok(m, 'rovo:agent module present');
  return m[1];
}

/** actionVerb per action key, from the action module list. */
function actionVerbs() {
  const verbs = {};
  for (const m of manifest.matchAll(/^ {4}- key: (\S+)\n(?: {6}.*\n)*? {6}actionVerb: (\S+)$/gm)) verbs[m[1]] = m[2];
  return verbs;
}

test('manifest: Airspace Clerk is one read-only rovo:agent on existing GET actions; MCP tools unchanged', () => {
  const b = agentBlock();
  assert.match(b, /^ {4}- key: airspace-clerk$/m);
  const name = /^ {6}name: (.+)$/m.exec(b)[1];
  assert.equal(name, 'Airspace Clerk');
  assert.ok(name.length <= 30, 'Forge limit: name ≤ 30 characters');
  assert.match(b, /^ {6}prompt: >\n/m);
  assert.match(b, /^ {6}conversationStarters:\n(?: {8}- .+\n)+/m);

  const actions = /^ {6}actions:\n((?: {8}- .+\n)+)/m.exec(b)[1].match(/- (\S+)/g).map((x) => x.slice(2));
  assert.deepEqual(actions, ['airspace-brief', 'airspace-check']);
  const verbs = actionVerbs();
  for (const a of actions) assert.equal(verbs[a], 'GET', `${a} exists and only reads`);
  // Writes and the clearance (which records every asked branch) stay out of reach.
  for (const a of ['airspace-declare', 'airspace-report', 'airspace-clearance']) assert.ok(!actions.includes(a), a);
  // Every action the prompt names is one the agent can call.
  for (const named of new Set(b.match(/airspace-[a-z]+/g))) {
    if (named === 'airspace-clerk' || named === 'airspace-demo') continue;
    assert.ok(actions.includes(named), `prompt names ${named}`);
  }

  // The five MCP tools are exactly as before.
  const tools = /^ {6}tools:\n((?: {8}- .+\n)+)/m.exec(manifest)[1].match(/- (\S+)/g).map((x) => x.slice(2));
  assert.deepEqual(tools, ['airspace-declare', 'airspace-brief', 'airspace-check', 'airspace-clearance', 'airspace-report']);
});

test('Clerk prompt contract: the error texts and demo repo it relies on are what the tools answer', async () => {
  // The prompt is a folded block (>): line breaks become spaces, as Rovo reads it.
  const prompt = /^ {6}prompt: >\n((?: {8}.*\n|\n)+)/m.exec(agentBlock())[1].replace(/\s+/g, ' ');
  assert.ok(prompt.includes(DEMO_REPO), 'prompt names the demo repo id');
  assert.ok(prompt.includes('"repo required (no repos yet)"'));
  assert.ok(prompt.includes('"repo required, one of: ..."'));

  const app = await makeApp();
  const tools = createMcpTools({ service: app.service, store: app.store });
  // Rovo: inputs and Forge's context in the payload; accountId inside that context.
  const rovo = async (name, inputs) => JSON.parse(await tools[name]({ ...inputs, context: { cloudId: 'c1', moduleKey: 'airspace-clerk', accountId: '557058:judge' } }, {}));
  const rovoText = async (name, inputs) => tools[name]({ ...inputs, context: { cloudId: 'c1', moduleKey: 'airspace-clerk', accountId: '557058:judge' } }, {});

  // Fresh site: the exact text the prompt keys on.
  assert.match((await rovo('airspace-brief', {})).error, /^repo required \(no repos yet\)$/);

  // After "Load demo scenario": the demo still does not count as the site's repo (#87) …
  await loadDemo({ store: app.store, service: app.service });
  const unknownBefore = await app.store.unknownActivity(DEMO_REPO);
  assert.match((await rovo('airspace-brief', {})).error, /^repo required \(no repos yet\)$/);

  // … so Clerk passes the demo repo, as its prompt says.
  const whole = await rovoText('airspace-brief', { repo: DEMO_REPO });
  assert.doesNotMatch(whole, /"error"/);
  for (const who of ['alice-claude', 'bob-codex']) assert.ok(whole.includes(who), `whole-repo brief names ${who}`);

  const byIssue = await rovoText('airspace-brief', { repo: DEMO_REPO, issueKey: 'DEMO-12' });
  assert.match(byIssue, /alice-claude/);
  assert.match(byIssue, /OPEN/, 'the open decision shows');

  const near = await rovo('airspace-check', { repo: DEMO_REPO, paths: 'src/http/retry.js' });
  const people = new Set(near.others.map((o) => o.who));
  assert.ok(people.has('alice-claude') && people.has('bob-codex'), [...people].join(','));
  assert.ok(near.overlaps.some((o) => o.severity === 'HIGH'), 'HIGH overlap on retry.js');
  assert.ok(near.decisions.some((d) => d.state === 'OPEN'), 'open decision on retry.js');

  // Reading through Clerk writes nothing: no session for the Rovo caller, no clearance rows.
  const sessions = await app.store.listSessions(DEMO_REPO);
  assert.equal(sessions.length, 4);
  assert.ok(!sessions.some((s) => s.accountId === '557058:judge'));
  assert.deepEqual(await app.store.unknownActivity(DEMO_REPO), unknownBefore, 'no clearance rows added');

  // Several real repos: the second error text the prompt handles.
  await tools['airspace-declare']({ repo: 'bitbucket.org/acme/shop', branch: 'feat/a', context: { accountId: '557058:judge' } }, {});
  await tools['airspace-declare']({ repo: 'bitbucket.org/acme/web', branch: 'feat/b', newRepo: true, context: { accountId: '557058:judge' } }, {});
  assert.match((await rovo('airspace-brief', {})).error, /^repo required, one of: /);
});
