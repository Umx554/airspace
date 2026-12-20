// P7.3 hardening (#48): clean errors everywhere when the store throws (no stack, no SQL text),
// the MCP report path stores metadata only (D5), and the UI resolvers' input limits (D67).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, sessionBody, hunk, fakeKvs, sha } from './helpers.js';
import { createService } from '../src/service.js';
import { createRouter } from '../src/api.js';
import { createMcpTools } from '../src/mcp.js';
import { createSettings } from '../src/settings.js';
import { createUiHandlers, RESOLVER_NAMES, UI_LIMITS } from '../src/ui/resolvers.js';

const SQL_TEXT = "ER_PARSE_ERROR: You have an error in your SQL syntax near 'SELECT id, salt FROM repos WHERE id = ?' at line 1";
const LEAK_RE = /SELECT|ER_PARSE|SQL syntax|repos WHERE|\n\s+at |\.js:\d+/;

/** A store whose every method fails like a broken Forge SQL call (message with SQL, a stack). */
function brokenStore() {
  return new Proxy(
    {},
    {
      get: (_t, prop) => (prop === 'then' ? undefined : async () => {
        const e = new Error(SQL_TEXT);
        e.code = 'ER_PARSE_ERROR';
        throw e;
      }),
    },
  );
}

/** Silence the expected console.error/warn output of the failing calls. */
function quiet(t) {
  const { error, warn, log } = console;
  console.error = () => {};
  console.warn = () => {};
  console.log = () => {};
  t.after(() => Object.assign(console, { error, warn, log }));
}

test('store throws (SQL text + stack): every web-trigger route answers a clean error', async (t) => {
  const app = await makeApp();
  const token = await app.issue(); // issued while the store worked
  quiet(t);
  const store = brokenStore();
  const service = createService({ store, auth: app.auth, env: app.env, clock: () => 1_800_000_000_000 });
  const router = createRouter({ service, auth: app.auth, env: app.env, tools: createMcpTools({ service, store }) });
  const admin = { 'x-admin-secret': [app.env.ADMIN_SECRET] };
  const bearer = { authorization: [`Bearer ${token}`] };
  const app2 = { authorization: [`Bearer ${app.env.CLEAR_SECRET}`] };
  const ingestBody = { repoId: 'bitbucket.org/acme/shop', session: sessionBody('s1'), seq: 1, prevSeq: 0, full: true, hunks: { upsert: [hunk('a.js', 1, 1)], remove: [] } };
  const cases = [
    ['POST', '/ingest', bearer, ingestBody],
    ['GET', '/radar', bearer, null, { repo: ['bitbucket.org/acme/shop'] }],
    ['POST', '/heartbeat', bearer, { repoId: 'bitbucket.org/acme/shop', sessionId: 's1' }],
    ['POST', '/clear', bearer, { repoId: 'bitbucket.org/acme/shop', branch: 'feat-s1', headSha: sha('a') }],
    ['POST', '/clear', app2, { repo: 'acme/shop', branch: 'feat-s1', headSha: sha('a') }],
    ['POST', '/merged', app2, { repo: 'acme/shop', branch: 'feat-s1' }],
    ['POST', '/admin/tokens', admin, { label: 'x' }],
    ['GET', '/admin/tokens', admin, null],
    ['POST', '/admin/revoke', admin, { hash: 'a'.repeat(64) }],
    ['POST', '/admin/decide', admin, { decisionId: 'd1', choice: 'BOTH' }],
    ['POST', '/admin/scheduled', admin, null],
    ['POST', '/admin/mcp', admin, { tool: 'airspace-brief', accountId: 'acc-1', inputs: {} }],
  ];
  for (const [method, userPath, headers, body, queryParameters = {}] of cases) {
    const res = await router({ method, userPath, headers, queryParameters, body: body == null ? '' : JSON.stringify(body) });
    const where = `${method} ${userPath}`;
    assert.ok(!LEAK_RE.test(res.body), `${where} leaked internals: ${res.body}`);
    const parsed = JSON.parse(res.body);
    if (res.statusCode >= 500) assert.deepEqual(parsed, { error: 'internal' }, where);
    else if (res.statusCode >= 400) assert.equal(typeof parsed.error, 'string', where);
  }
});

test('store throws: every MCP tool returns {"error"} without internals', async (t) => {
  quiet(t);
  const store = brokenStore();
  const app = await makeApp();
  const service = createService({ store, auth: app.auth, env: app.env });
  const tools = createMcpTools({ service, store });
  const inputs = { repo: 'bitbucket.org/acme/shop', branch: 'feat-x', paths: 'src', hunks: 'a.js:1-2', sessionId: 'mcp-1' };
  for (const name of ['airspace-declare', 'airspace-brief', 'airspace-check', 'airspace-clearance', 'airspace-report']) {
    const out = await tools[name]({ ...inputs, context: { cloudId: 'c' } }, { principal: { accountId: 'acc-1' } });
    assert.ok(!LEAK_RE.test(out), `${name} leaked internals: ${out}`);
    assert.deepEqual(JSON.parse(out), { error: 'internal error' }, name);
  }
});

test('store throws: every UI resolver returns {ok:false, error} without internals', async (t) => {
  quiet(t);
  const store = brokenStore();
  const app = await makeApp();
  const service = createService({ store, auth: app.auth, env: app.env });
  const settings = createSettings({ kvs: fakeKvs() });
  const ui = createUiHandlers({ service, store, settings, isAdmin: async () => true });
  const payload = { repoId: 'acme/shop', issueKey: 'AIR-1', decisionId: 'd1', choice: 'BOTH', hash: 'a'.repeat(64), label: 'l', settings: { staleAfterMin: 5 } };
  let failures = 0;
  for (const name of RESOLVER_NAMES) {
    const r = await ui[name](payload, { accountId: 'acc-1' });
    assert.ok(!LEAK_RE.test(JSON.stringify(r)), `${name} leaked internals: ${JSON.stringify(r)}`);
    if (!r.ok) {
      failures++;
      assert.equal(r.error, 'Something went wrong. Try again.', name);
    }
  }
  assert.ok(failures >= 6, `${failures} resolvers hit the store`);
});

test('scheduled job: per-repo errors name the repo, not the SQL', async (t) => {
  quiet(t);
  const app = await makeApp();
  const token = await app.issue();
  await app.call('POST', '/ingest', { token, body: { repoId: 'bitbucket.org/acme/shop', session: sessionBody('s1'), seq: 1, prevSeq: 0, full: true, hunks: { upsert: [hunk('a.js', 1, 1)], remove: [] } } });
  app.store.listSessions = async () => {
    const e = new Error(SQL_TEXT);
    e.code = 'ER_PARSE_ERROR';
    throw e;
  };
  const r = await app.call('POST', '/admin/scheduled', { headers: { 'x-admin-secret': [app.env.ADMIN_SECRET] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.errors, ['bitbucket.org/acme/shop: analysis failed (ER_PARSE_ERROR)']);
});

test('MCP report path stores metadata only: extra inputs and source text never reach SQL (D5)', async () => {
  const log = [];
  const app = await makeApp({ log });
  const tools = createMcpTools({ service: app.service, store: app.store });
  const ctx = { principal: { accountId: 'acc-1' } };
  const call = async (name, inputs) => JSON.parse(await tools[name]({ ...inputs, context: { cloudId: 'c' } }, ctx));
  const SECRET_SRC = 'const STRIPE_LIVE_KEY = "sk_fake_4eC39HqLyjWDarjtT1zdp7dc";';
  const d = await call('airspace-declare', { repo: 'bitbucket.org/acme/shop', branch: 'feat/AIR-9-x', intent: 'refunds', diff: SECRET_SRC, code: SECRET_SRC });
  assert.ok(d.sessionId);
  // Source smuggled into hunks/ids is refused, not stored.
  const bad1 = await call('airspace-report', { sessionId: d.sessionId, hunks: `src/a.js:10-2;${SECRET_SRC}` });
  assert.match(bad1.error, /not path:start-len/);
  const bad2 = await call('airspace-report', { sessionId: d.sessionId, hunks: 'src/a.js:10-2', ids: 'src/a.js:10=computeRefundLedgerQuux' });
  assert.match(bad2.error, /16 hex/);
  const ok = await call('airspace-report', {
    sessionId: d.sessionId,
    hunks: 'src/a.js:10-2;src/b.js:3',
    ids: 'src/a.js:10=0123456789abcdef',
    headSha: sha('c'),
    added: SECRET_SRC,
    removed: SECRET_SRC,
    source: SECRET_SRC,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.hunks, 2);
  const allSql = JSON.stringify(log);
  for (const w of ['sk_fake_4eC39HqLyjWDarjtT1zdp7dc', 'STRIPE_LIVE_KEY', 'computeRefundLedgerQuux']) assert.ok(!allSql.includes(w), `SQL saw ${w}`);
  // What is stored per hunk: paths, ranges, hashes.
  const rows = app.exec.db.prepare('SELECT * FROM hunks').all();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      if (typeof v !== 'string') continue;
      if (k === 'ids') assert.ok(JSON.parse(v).every((x) => /^[0-9a-f]{16}$/.test(x)), `ids ${v}`);
      else assert.ok(/^[\w./-]*$/.test(v), `hunk column ${k} = ${v}`);
    }
  }
});

test('UI resolver input limits: ids, keys, labels, repo ids, notes, settings bounds', async () => {
  const app = await makeApp();
  const settings = createSettings({ kvs: fakeKvs() });
  const ui = createUiHandlers({ service: app.service, store: app.store, settings, isAdmin: async () => true });
  const ctx = { accountId: 'acc-1' };
  assert.deepEqual(await ui.decide({ decisionId: 'd'.repeat(UI_LIMITS.decisionId + 1), choice: 'BOTH' }, ctx), { ok: false, error: 'invalid decisionId' });
  assert.deepEqual(await ui.decide({ decisionId: 'd1', choice: 'toString' }, ctx), { ok: false, error: 'choice must be one of A_FIRST, B_FIRST, KEEP_A, KEEP_B, BOTH' });
  assert.deepEqual(await ui.decide({ decisionId: 'd1', choice: 'BOTH', note: { x: 1 } }, ctx), { ok: false, error: 'note must be text' });
  assert.deepEqual(await ui.getIssue({ issueKey: `AIR-${'9'.repeat(40)}` }, ctx), { ok: false, error: 'invalid issueKey' });
  assert.deepEqual(await ui.getOverview({ repoId: 'x'.repeat(300) }, ctx), { ok: false, error: 'invalid repoId' });
  assert.deepEqual(await ui.issueToken({ label: 'l'.repeat(129) }, ctx), { ok: false, error: 'label required (max 128 characters)' });
  assert.deepEqual(await ui.issueToken({ label: 'bad\nlabel' }, ctx), { ok: false, error: 'label contains control characters' });
  assert.deepEqual(await ui.issueToken({ label: 'ok', repoId: 'r'.repeat(2000) }, ctx), { ok: false, error: 'repoId too long' });
  assert.deepEqual(await ui.issueToken({ label: 'ok', repoId: 'a/b\u0007c' }, ctx), { ok: false, error: 'invalid repoId' });
  assert.deepEqual(await ui.revokeToken({ hash: 'nothex' }, ctx), { ok: false, error: 'invalid hash' });
  for (const bad of [{ sessionTimeoutMin: 1 }, { sessionTimeoutMin: 10_000 }, { staleAfterMin: 0 }, { staleAfterMin: 1.5 }, { unknownPolicy: 'MAYBE' }, { noiseGlobs: Array(51).fill('a') }, { noiseGlobs: ['x'.repeat(201)] }, { noiseGlobs: 'dist/**' }]) {
    const r = await ui.saveSettings({ settings: bad }, ctx);
    assert.equal(r.ok, false, JSON.stringify(bad).slice(0, 60));
    assert.equal(typeof r.error, 'string');
  }
  // A long note is kept to the limit, never stored whole.
  const token = await app.issue();
  for (const [id, hunks] of [['s1', [hunk('a.js', 1, 3)]], ['s2', [hunk('a.js', 2, 1)]]]) {
    await app.call('POST', '/ingest', { token, body: { repoId: 'bitbucket.org/acme/shop', session: sessionBody(id, { issueKey: id === 's1' ? 'AIR-1' : 'AIR-2' }), seq: 1, prevSeq: 0, full: true, hunks: { upsert: hunks, remove: [] } } });
  }
  const [dec] = await app.store.listDecisions('bitbucket.org/acme/shop');
  assert.ok(dec, 'an overlap decision exists');
  const r = await ui.decide({ decisionId: dec.id, choice: 'BOTH', note: 'n'.repeat(5000) }, ctx);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.decision.note.length, UI_LIMITS.note);
});
