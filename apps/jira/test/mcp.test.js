// rovo:mcp tools (P4.1, ARCHITECTURE §9.2, D46): declare → report → brief/check → clearance on
// the real service + SQL schema (SQLite in memory), with an MCP-like invocation context.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { estimateTokens } from '@airspace/engine';
import { makeApp, sessionBody, hunk, sha } from './helpers.js';
import { createMcpTools, parseHunks, normRepoInput, mcpSessionId, accountIdOf, splitList, ToolError, MAX_REPORT_HUNKS } from '../src/mcp.js';

const REPO = 'bitbucket.org/acme/shop';
const ALICE = '557058:alice';
const BOB = '557058:bob';
const ctx = (accountId) => ({ principal: { accountId } });

async function setup() {
  const app = await makeApp();
  const tools = createMcpTools({ service: app.service, store: app.store });
  const call = async (name, inputs, accountId = ALICE) => {
    const out = await tools[name]({ ...inputs, context: { cloudId: 'c1', moduleKey: name } }, ctx(accountId));
    assert.equal(typeof out, 'string', `${name} returns a string`);
    return out;
  };
  const callJson = async (...a) => JSON.parse(await call(...a));
  return { app, tools, call, callJson };
}

/** A CLI session (bearer token path) on `feat-cli` changing src/billing.js lines 10-14. */
async function cliSession(app, { repoId = REPO, hunks = [hunk('src/billing.js', 10, 5)] } = {}) {
  const token = await app.issue();
  const id = '11111111-1111-4111-8111-111111111111';
  const r = await app.call('POST', '/ingest', {
    token,
    body: { repoId, session: sessionBody(id, { branch: 'feat-cli', issueKey: 'AIR-1' }), seq: 1, prevSeq: 0, full: true, hunks: { upsert: hunks, remove: [] } },
  });
  assert.equal(r.status, 200);
  return { token, id };
}

test('manifest: five airspace-* tools, no spike-echo, inputs string/integer/boolean only, app.rovo limits', () => {
  const m = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  assert.ok(!m.includes('spike-echo'));
  const names = ['airspace-declare', 'airspace-brief', 'airspace-check', 'airspace-clearance', 'airspace-report'];
  for (const n of names) {
    assert.match(m, new RegExp(`^        - ${n}$`, 'm'), `${n} listed in rovo:mcp`);
    assert.match(m, new RegExp(`^    - key: ${n}$`, 'm'), `${n} action`);
  }
  for (const t of m.matchAll(/^ {10}type: (\S+)$/gm)) assert.ok(['string', 'integer', 'boolean'].includes(t[1]), t[1]);
  assert.match(m, /actionVerb: UPDATE[\s\S]*actionVerb: GET/);
  const tag = /^ {4}tag: (\S+)$/m.exec(m)[1];
  assert.ok(tag.length <= 8);
  const desc = /^ {4}description: (.+)$/m.exec(m)[1];
  assert.ok(desc.length <= 100);
  const kw = /keywords:\n((?: {6}- .+\n)+)/.exec(m)[1].match(/- (.+)/g).map((x) => x.slice(2));
  assert.ok(kw.join('').length <= 50);
});

test('parseHunks: compact string → metadata hunks; ids; errors', () => {
  const noFp = (hs) => hs.map(({ fp, ...h }) => (assert.match(fp, /^[0-9a-f]{16}$/), h));
  assert.deepEqual(noFp(parseHunks('src/a.c:40-3; src/a.c:12-0;b.txt:7;;./c.js:1-2')), [
    { path: 'src/a.c', oldStart: 40, oldLen: 3, newStart: 40, newLen: 3, ids: [] },
    { path: 'src/a.c', oldStart: 12, oldLen: 0, newStart: 12, newLen: 1, ids: [] },
    { path: 'b.txt', oldStart: 7, oldLen: 1, newStart: 7, newLen: 1, ids: [] },
    { path: 'c.js', oldStart: 1, oldLen: 2, newStart: 1, newLen: 2, ids: [] },
  ]);
  assert.deepEqual(parseHunks(''), []);
  assert.deepEqual(parseHunks('a:1-1;a:1-1').length, 1, 'duplicates once');
  assert.deepEqual(parseHunks('C:/x:y.js:5-1')[0].path, 'C:/x:y.js', 'last colon splits');
  const h = parseHunks('a.js:3-2', 'a.js:3=0123456789abcdef,FEDCBA9876543210');
  assert.deepEqual(h[0].ids, ['0123456789abcdef', 'fedcba9876543210']);
  assert.throws(() => parseHunks('a.js'), ToolError);
  assert.throws(() => parseHunks('a.js:x-1'), ToolError);
  assert.throws(() => parseHunks(':3-1'), ToolError);
  assert.throws(() => parseHunks('a.js:3-1', 'a.js:3=xyz'), /16 hex/);
  assert.throws(() => parseHunks('a.js:3-1', 'a.js:4=0123456789abcdef'), /no hunk/);
  assert.throws(() => parseHunks('a.js:3-1', 'nohash'), /path:start=/);
  assert.throws(() => parseHunks('a.js:3-1', 'a.js=0123456789abcdef'), /path:start/);
  assert.throws(() => parseHunks(`${'x'.repeat(513)}:1-1`), /bad path/);
  assert.throws(() => parseHunks('a:99999999999999999999-1'), /bad numbers/);
  const many = Array.from({ length: MAX_REPORT_HUNKS + 1 }, (_, i) => `f.js:${i + 1}-1`).join(';');
  assert.throws(() => parseHunks(many), /at most/);
});

test('helpers: repo normalisation, deterministic session ids, account id lookup, lists', () => {
  assert.equal(normRepoInput('git@bitbucket.org:Acme/Shop.git'), 'bitbucket.org/acme/shop');
  assert.equal(normRepoInput('https://user@github.com/Acme/Shop.git/'), 'github.com/acme/shop');
  assert.equal(normRepoInput('ssh://git@host:7999/acme/shop.git'), 'host/acme/shop');
  assert.equal(normRepoInput('Bitbucket.org/acme/shop'), 'bitbucket.org/acme/shop');
  assert.equal(normRepoInput(''), '');
  assert.equal(normRepoInput(null), '');
  const id = mcpSessionId(ALICE, REPO, 'feat/x');
  assert.match(id, /^mcp-[0-9a-f]{32}$/);
  assert.equal(id, mcpSessionId(ALICE, REPO, 'refs/heads/feat/x'));
  assert.notEqual(id, mcpSessionId(BOB, REPO, 'feat/x'));
  assert.equal(accountIdOf({}, ctx('x')), 'x');
  assert.equal(accountIdOf({ context: { accountId: 'y' } }, {}), 'y');
  assert.equal(accountIdOf({ context: { principal: { accountId: 'z' } } }, undefined), 'z');
  assert.equal(accountIdOf({}, {}), null);
  assert.deepEqual(splitList(' a, ,b ,'), ['a', 'b']);
});

test('no accountId in the context → error string, nothing written', async () => {
  const { app, tools } = await setup();
  const out = JSON.parse(await tools['airspace-declare']({ repo: REPO, branch: 'feat-x' }, {}));
  assert.match(out.error, /no Atlassian user/);
  assert.deepEqual(await app.store.listRepoIds(), []);
});

test('Gate 4 flow without a CLI: declare → report overlapping a CLI session → brief → check → clearance', async () => {
  const { app, callJson, call } = await setup();
  await cliSession(app);

  // declare: repo defaults to the only repo; deterministic id; first briefing included
  const d = await callJson('airspace-declare', { branch: 'feat/AIR-2-cap', issueKey: 'air-2', intent: 'Cap retries at 5', label: 'claude-mcp' });
  assert.equal(d.sessionId, mcpSessionId(ALICE, REPO, 'feat/AIR-2-cap'));
  assert.equal(d.repo, REPO);
  assert.equal(d.status, 'declared');
  assert.equal(typeof d.brief, 'string');
  const s = await app.store.getSession(d.sessionId);
  assert.equal(s.kind, 'agent');
  assert.equal(s.accountId, ALICE);
  assert.equal(s.issueKey, 'AIR-2');
  assert.equal(s.label, 'claude-mcp');
  assert.equal(s.baseBranch, 'main');

  // report hunks overlapping the CLI session's lines 10-14 (HIGH)
  const head = sha('d');
  const r = await callJson('airspace-report', { sessionId: d.sessionId, hunks: 'src/billing.js:12-2;src/other.js:1-1', headSha: head });
  assert.deepEqual({ ok: r.ok, hunks: r.hunks, synced: r.synced, headSha: r.headSha }, { ok: true, hunks: 2, synced: true, headSha: head });
  assert.equal(r.overlaps.HIGH, 1);
  const stored = await app.store.hunksByActiveSession(REPO);
  assert.deepEqual(stored[d.sessionId].map((h) => [h.path, h.oldStart, h.oldLen]).sort(), [['src/billing.js', 12, 2], ['src/other.js', 1, 1]]);
  // No content fingerprints (no source reaches the server): a stand-in hash of the range (#70).
  for (const h of stored[d.sessionId]) assert.equal(h.fp, parseHunks(`${h.path}:${h.oldStart}-${h.oldLen}`)[0].fp);

  // brief: names the neighbour, ≤ 300 tokens
  const b = await call('airspace-brief', { sessionId: d.sessionId });
  assert.match(b, /feat-cli/);
  assert.match(b, /src\/billing\.js/);
  assert.ok(estimateTokens(b) <= 300);
  const byBranch = await call('airspace-brief', { branch: 'feat/AIR-2-cap' });
  assert.equal(byBranch, b, 'branch resolves to my session');

  // check: the overlap and the neighbour's lines in the asked paths
  const c = await callJson('airspace-check', { sessionId: d.sessionId, paths: 'src/billing.js, ./docs/' });
  assert.equal(c.overlaps.length, 1);
  assert.equal(c.overlaps[0].severity, 'HIGH');
  assert.equal(c.overlaps[0].branch, 'feat-cli');
  assert.equal(c.overlaps[0].theirLines, '10-14');
  assert.deepEqual(c.others.map((o) => [o.path, o.branch, o.lines]), [['src/billing.js', 'feat-cli', '10-14']]);
  const cAll = await callJson('airspace-check', { paths: 'src' });
  assert.equal(cAll.overlaps.length, 1);
  assert.ok(cAll.overlaps[0].a && cAll.overlaps[0].b);
  assert.equal(cAll.others.length, 3, 'one entry per session and file');

  // clearance: exact verdict through the same service as App 2 / the CLI
  const v = await callJson('airspace-clearance', { branch: 'feat/AIR-2-cap' });
  assert.ok(['CLEARED', 'BLOCKED'].includes(v.verdict));
  assert.equal(v.branch, 'feat/AIR-2-cap');
  assert.equal(v.headSha, head);
  assert.ok(Array.isArray(v.reasons) && v.reasons.every((x) => typeof x === 'string'));
  assert.ok(!v.reasons.some((x) => /Re-sync/.test(x)), 'clean report at headSha counts as synced');
  const v2 = await callJson('airspace-clearance', { sessionId: d.sessionId, headSha: sha('e') });
  assert.equal(v2.verdict, 'BLOCKED');
  assert.match(v2.reasons[0], /Re-sync needed/);
  const unknown = await callJson('airspace-clearance', { branch: 'nobody' });
  assert.equal(unknown.verdict, 'UNKNOWN');

  // the radar (CLI's view) shows the MCP session as an agent with its intent
  const token = await app.issue();
  const radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
  const mine = radar.sessions.find((x) => x.id === d.sessionId);
  assert.equal(mine.kind, 'agent');
  assert.equal(mine.intent, 'Cap retries at 5');
});

test('declare again: updates in place, keeps hunks; new head marks unsynced until reported', async () => {
  const { app, callJson } = await setup();
  const d = await callJson('airspace-declare', { repo: 'git@bitbucket.org:Acme/Shop.git', branch: 'feat-a', intent: 'one' });
  assert.equal(d.repo, REPO);
  await callJson('airspace-report', { branch: 'feat-a', hunks: 'a.js:1-2', headSha: sha('a') });
  const d2 = await callJson('airspace-declare', { repo: REPO, branch: 'refs/heads/feat-a', intent: 'two', headSha: sha('b') });
  assert.equal(d2.sessionId, d.sessionId);
  assert.equal(d2.status, 'updated');
  const s = await app.store.getSession(d.sessionId);
  assert.equal(s.intent, 'two');
  assert.equal(s.headSha, sha('b'));
  assert.equal(s.lastSyncSha, sha('a'));
  assert.equal((await app.store.hunksByActiveSession(REPO))[d.sessionId].length, 1, 'hunks kept');
  const v = await callJson('airspace-clearance', { branch: 'feat-a' });
  assert.equal(v.verdict, 'BLOCKED');
  // re-declare with no changes keeps intent and label
  await callJson('airspace-declare', { branch: 'feat-a' });
  assert.equal((await app.store.getSession(d.sessionId)).intent, 'two');
});

test('report: empty hunks clears; dirty/no headSha is not a clean sync; revives an expired session', async () => {
  const { app, callJson } = await setup();
  const d = await callJson('airspace-declare', { repo: REPO, branch: 'feat-a' });
  let r = await callJson('airspace-report', { sessionId: d.sessionId, hunks: 'a.js:1-2' });
  assert.equal(r.synced, false);
  r = await callJson('airspace-report', { sessionId: d.sessionId, hunks: 'a.js:1-2', headSha: sha('a'), dirty: 'true', intent: 'new intent' });
  assert.equal(r.synced, false);
  assert.equal((await app.store.getSession(d.sessionId)).intent, 'new intent');
  assert.equal((await app.store.getSession(d.sessionId)).lastSyncSha, null);
  r = await callJson('airspace-report', { sessionId: d.sessionId, hunks: '' });
  assert.equal(r.hunks, 0);
  assert.equal((await app.store.hunksByActiveSession(REPO))[d.sessionId] ?? undefined, undefined);
  // expire, then report again: revived
  app.clock.t += 31 * 60_000;
  await app.service.scheduled();
  assert.equal((await app.store.getSession(d.sessionId)).status, 'expired');
  r = await callJson('airspace-report', { sessionId: d.sessionId, hunks: 'b.js:4-1', headSha: sha('c') });
  assert.equal(r.ok, true);
  assert.equal((await app.store.getSession(d.sessionId)).status, 'active');
});

test('ownership: another account cannot report into my session, but can read', async () => {
  const { callJson, call } = await setup();
  const d = await callJson('airspace-declare', { repo: REPO, branch: 'feat-a' });
  const r = await callJson('airspace-report', { sessionId: d.sessionId, hunks: 'a.js:1-1' }, BOB);
  assert.match(r.error, /belongs to someone else/);
  assert.equal(typeof (await call('airspace-brief', { sessionId: d.sessionId }, BOB)), 'string');
  // Bob's own declare on the same branch is a different session
  const db = await callJson('airspace-declare', { repo: REPO, branch: 'feat-a' }, BOB);
  assert.notEqual(db.sessionId, d.sessionId);
});

test('a CLI session cannot be written through MCP', async () => {
  const { app, callJson } = await setup();
  const { id } = await cliSession(app);
  const r = await callJson('airspace-report', { sessionId: id, hunks: 'a.js:1-1' });
  assert.match(r.error, /this is a CLI session/);
});

test('validation errors come back as {"error"} strings', async () => {
  const { app, call, callJson } = await setup();
  // no repos yet
  assert.match((await callJson('airspace-brief', {})).error, /repo required \(no repos yet\)/);
  assert.match((await callJson('airspace-declare', { repo: REPO })).error, /branch required/);
  assert.match((await callJson('airspace-declare', { repo: REPO, branch: 'main' })).error, /base branch/);
  assert.match((await callJson('airspace-declare', { repo: REPO, branch: 'x', issueKey: 'nope' })).error, /issueKey/);
  assert.match((await callJson('airspace-declare', { repo: REPO, branch: 'x', headSha: 'zz' })).error, /headSha/);
  assert.match((await callJson('airspace-declare', { repo: 'bad repo!', branch: 'x' })).error, /host\/owner\/name/);
  assert.match((await callJson('airspace-declare', { repo: REPO, branch: 'x', intent: 'i'.repeat(281) })).error, /longer than 280/);
  assert.match((await callJson('airspace-declare', { repo: REPO, branch: { a: 1 } })).error, /must be a string/);
  await callJson('airspace-declare', { repo: REPO, branch: 'x' });
  assert.match((await callJson('airspace-declare', { repo: 'github.com/acme/other', branch: 'x' })).error, /newRepo/);
  await callJson('airspace-declare', { repo: 'github.com/acme/other', branch: 'x', newRepo: true });
  assert.match((await callJson('airspace-brief', {})).error, /one of: /);
  assert.match((await callJson('airspace-brief', { repo: 'github.com/nope/nope' })).error, /unknown repo/);
  assert.equal(typeof (await call('airspace-brief', { repo: 'acme/other' })), 'string', 'suffix match');
  assert.ok(!/error/.test(await call('airspace-brief', { repo: 'acme/other' })));
  assert.match((await callJson('airspace-check', { repo: REPO })).error, /paths required/);
  assert.match((await callJson('airspace-clearance', { repo: REPO })).error, /branch required/);
  assert.match((await callJson('airspace-clearance', { repo: REPO, branch: 'x', headSha: 'g' })).error, /headSha/);
  assert.match((await callJson('airspace-report', { repo: REPO })).error, /sessionId or branch required/);
  assert.match((await callJson('airspace-report', { repo: REPO, sessionId: 'nope' })).error, /unknown session/);
  assert.match((await callJson('airspace-report', { repo: REPO, branch: 'x', hunks: 'bad' })).error, /path:start-len/);
  assert.match((await callJson('airspace-report', { repo: REPO, branch: 'x', hunks: 'a:1', headSha: 'q' })).error, /headSha/);
  assert.match((await callJson('airspace-clearance', { repo: REPO, sessionId: 'nope' })).error, /unknown session/);
  assert.equal((await app.store.listRepoIds()).length, 2);
});

test('service HttpError and unexpected errors are mapped to error strings', async () => {
  const app = await makeApp();
  const store = { ...app.store, listRepoIds: async () => { throw new Error('boom'); } };
  const tools = createMcpTools({ service: app.service, store });
  assert.deepEqual(JSON.parse(await tools['airspace-brief']({}, ctx(ALICE))), { error: 'internal error' });
  const { HttpError } = await import('../src/service.js');
  const service = { ...app.service, radar: async () => { throw new HttpError(403, { error: 'forbidden' }); } };
  await app.service.radar(null, { repo: REPO });
  const t2 = createMcpTools({ service, store: app.store });
  assert.deepEqual(JSON.parse(await t2['airspace-brief']({ repo: REPO }, ctx(ALICE))), { error: 'forbidden' });
});

test('brief: issue, paths and maxTokens; budget holds on a large radar', async () => {
  const { app, call, callJson } = await setup();
  const d = await callJson('airspace-declare', { repo: REPO, branch: 'feat-me', issueKey: 'AIR-7', intent: 'mine' });
  await callJson('airspace-report', { sessionId: d.sessionId, hunks: Array.from({ length: 40 }, (_, i) => `src/f${i}.js:10-5`).join(';'), headSha: sha('a') });
  const token = await app.issue();
  for (let n = 0; n < 40; n++) {
    const id = `cli-${String(n).padStart(3, '0')}`;
    await app.call('POST', '/ingest', {
      token,
      body: { repoId: REPO, session: sessionBody(id, { branch: `feat-${n}`, issueKey: `AIR-${100 + n}` }), seq: 1, prevSeq: 0, full: true, hunks: { upsert: [hunk(`src/f${n}.js`, 12, 2)], remove: [] } },
    });
  }
  const b = await call('airspace-brief', { sessionId: d.sessionId });
  assert.ok(estimateTokens(b) <= 300, `${estimateTokens(b)} tokens`);
  assert.match(b, /more/);
  const small = await call('airspace-brief', { sessionId: d.sessionId, maxTokens: 60 });
  assert.ok(estimateTokens(small) <= 60);
  const huge = await call('airspace-brief', { sessionId: d.sessionId, maxTokens: 5000 });
  assert.ok(estimateTokens(huge) <= 300, 'capped at 300');
  assert.match(await call('airspace-brief', { issueKey: 'AIR-7' }), /AIR-7|feat-me|mine/);
  assert.match(await call('airspace-brief', { paths: 'src/f3.js' }), /src\/f3\.js/);
  assert.ok((await call('airspace-brief', { maxTokens: '' })).length > 0, 'overview');
  assert.ok((await call('airspace-brief', { branch: 'feat-1' })).length > 0, 'someone else’s branch');
});

test('POST /admin/mcp runs a tool as an account (admin secret only)', async () => {
  const app = await makeApp();
  const admin = { 'x-admin-secret': [app.env.ADMIN_SECRET] };
  let r = await app.call('POST', '/admin/mcp', { body: { tool: 'airspace-declare', accountId: ALICE, inputs: { repo: REPO, branch: 'feat-a' } } });
  assert.equal(r.status, 403);
  r = await app.call('POST', '/admin/mcp', { headers: admin, body: { tool: 'airspace-declare', accountId: ALICE, inputs: { repo: REPO, branch: 'feat-a' } } });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body.out).sessionId, mcpSessionId(ALICE, REPO, 'feat-a'));
  r = await app.call('POST', '/admin/mcp', { headers: admin, body: { tool: 'airspace-brief', accountId: ALICE } });
  assert.equal(typeof r.body.out, 'string');
  r = await app.call('POST', '/admin/mcp', { headers: admin, body: { tool: 'constructor', accountId: ALICE } });
  assert.equal(r.status, 404);
  r = await app.call('POST', '/admin/mcp', { headers: admin, body: { tool: 'airspace-brief' } });
  assert.equal(r.status, 400);
});

// ---- #70: post-merge review of #64 ----

const adm = (app) => ({ 'X-Admin-Secret': [app.env.ADMIN_SECRET] });
const decisionsOf = async (app) => (await app.service.radar(null, { repo: REPO })).decisions;

test('#70.1 MCP decisions go STALE when the reported range changes, not on an identical re-report', async () => {
  const { app, callJson } = await setup();
  const a = await callJson('airspace-declare', { repo: REPO, branch: 'feat/AIR-1-a', issueKey: 'AIR-1', intent: 'one' }, ALICE);
  const b = await callJson('airspace-declare', { repo: REPO, branch: 'feat/AIR-2-b', issueKey: 'AIR-2', intent: 'two' }, BOB);
  await callJson('airspace-report', { repo: REPO, sessionId: a.sessionId, hunks: 'src/x.js:10-5' }, ALICE);
  await callJson('airspace-report', { repo: REPO, sessionId: b.sessionId, hunks: 'src/x.js:12-2' }, BOB);
  const [d] = await decisionsOf(app);
  assert.equal(d.state, 'OPEN');
  const r = await app.call('POST', '/admin/decide', { headers: adm(app), body: { decisionId: d.id, choice: 'A_FIRST' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // Same ranges again: still DECIDED.
  await callJson('airspace-report', { repo: REPO, sessionId: b.sessionId, hunks: 'src/x.js:12-2' }, BOB);
  assert.equal((await decisionsOf(app))[0].state, 'DECIDED');
  // Bob's region changes: the owner's choice is no longer about this code.
  await callJson('airspace-report', { repo: REPO, sessionId: b.sessionId, hunks: 'src/x.js:11-4;src/x.js:30-2' }, BOB);
  assert.notEqual((await decisionsOf(app))[0].state, 'DECIDED', 'changed region → STALE (or re-asked)');
});

test('parseHunks: a stand-in fingerprint per range (stable, 16 hex, changes with the range)', () => {
  const [h1] = parseHunks('src/a.c:40-3');
  const [h2] = parseHunks('./src/a.c:40-3');
  const [h3] = parseHunks('src/a.c:40-4');
  assert.match(h1.fp, /^[0-9a-f]{16}$/);
  assert.equal(h1.fp, h2.fp);
  assert.notEqual(h1.fp, h3.fp);
});

test('#70.2 an MCP caller cannot write a CLI session, even with the same accountId', async () => {
  const { app, callJson } = await setup();
  const token = await app.issue({ accountId: ALICE });
  const id = '22222222-2222-4222-8222-222222222222';
  const r = await app.call('POST', '/ingest', { token, body: { repoId: REPO, session: sessionBody(id, { branch: 'feat-cli' }), seq: 1, prevSeq: 0, full: true, hunks: { upsert: [hunk('src/a.js', 1, 2)], remove: [] } } });
  assert.equal(r.status, 200);
  const out = await callJson('airspace-report', { repo: REPO, sessionId: id, hunks: '' }, ALICE);
  assert.match(out.error, /belongs to someone else|CLI session/);
  const s = await app.store.getSession(id);
  assert.ok(s.clientHash, 'token binding kept');
});

test('#70.3 a bearer token cannot overwrite an MCP session', async () => {
  const { app, callJson } = await setup();
  const a = await callJson('airspace-declare', { repo: REPO, branch: 'feat/AIR-1-a', intent: 'one' }, ALICE);
  await callJson('airspace-report', { repo: REPO, sessionId: a.sessionId, hunks: 'src/x.js:10-5' }, ALICE);
  const token = await app.issue();
  const r = await app.call('POST', '/ingest', { token, body: { repoId: REPO, session: sessionBody(a.sessionId, { branch: 'feat/AIR-1-a' }), seq: 1, prevSeq: 0, full: true, hunks: { upsert: [], remove: [] } } });
  assert.equal(r.status, 403);
  assert.equal((await app.service.radar(null, { repo: REPO })).sessions.find((s) => s.id === a.sessionId).hunks.length, 1);
});

test('#70.4 a mistyped repo on declare does not become a second repo silently', async () => {
  const { callJson, call } = await setup();
  await callJson('airspace-declare', { repo: REPO, branch: 'feat/a', intent: 'x' }, ALICE);
  const typo = await callJson('airspace-declare', { repo: 'bitbucket.org/acme/shpo', branch: 'feat/b', intent: 'y' }, BOB);
  assert.match(typo.error, /unknown repo bitbucket\.org\/acme\/shpo.*bitbucket\.org\/acme\/shop.*newRepo/);
  // The default still works for everyone.
  assert.ok(!(await call('airspace-brief', {}, BOB)).startsWith('{"error"'));
  // Deliberately adding a second repo works.
  const ok = await callJson('airspace-declare', { repo: 'bitbucket.org/acme/other', branch: 'feat/c', intent: 'z', newRepo: true }, BOB);
  assert.equal(ok.repo, 'bitbucket.org/acme/other');
});

test('#70 nits: re-declare keeps baseBranch; ids keys accept ./; declare survives a racing report', async () => {
  const { app, callJson, tools } = await setup();
  const a = await callJson('airspace-declare', { repo: REPO, branch: 'feat/a', intent: 'x', baseBranch: 'develop' }, ALICE);
  await callJson('airspace-declare', { repo: REPO, branch: 'feat/a', intent: 'x2' }, ALICE);
  assert.equal((await app.store.getSession(a.sessionId)).baseBranch, 'develop');
  assert.deepEqual(parseHunks('./a.js:3-1', `./a.js:3=${'ab'.repeat(8)}`)[0].ids, ['ab'.repeat(8)]);
  // A report lands between declare's read and its write: declare retries instead of failing with "resync".
  const getSession = app.store.getSession.bind(app.store);
  let raced = false;
  app.store.getSession = async (id) => {
    const s = await getSession(id);
    if (!raced && id === a.sessionId) {
      raced = true;
      await tools['airspace-report']({ repo: REPO, sessionId: a.sessionId, hunks: 'a.js:1-1' }, ctx(ALICE));
    }
    return s;
  };
  const again = await callJson('airspace-declare', { repo: REPO, branch: 'feat/a', intent: 'x3' }, ALICE);
  app.store.getSession = getSession;
  assert.equal(again.error, undefined, JSON.stringify(again));
  assert.equal((await app.store.getSession(a.sessionId)).intent, 'x3');
});

test('the UI demo repo (demo/…) never blocks or hijacks the real repo', async () => {
  const { callJson } = await setup();
  await callJson('airspace-declare', { repo: 'demo/airspace-demo', branch: 'feat/demo' });
  // a real repo is still the "first" one: no newRepo needed
  const d = await callJson('airspace-declare', { repo: REPO, branch: 'feat/x', intent: 'real' });
  assert.equal(d.error, undefined);
  assert.equal(d.repo, REPO);
  // and it is the one-repo default
  const b = await callJson('airspace-check', { paths: 'a.js', branch: 'feat/x' });
  assert.equal(b.repo, REPO);
  // the demo repo is still reachable by its exact id
  assert.equal((await callJson('airspace-check', { repo: 'demo/airspace-demo', paths: 'a.js' })).repo, 'demo/airspace-demo');
});
