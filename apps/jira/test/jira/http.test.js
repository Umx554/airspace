import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jiraClient, JiraError, MAX_RETRY_WAIT_MS, DEFAULT_RETRY_BUDGET_MS, retryable } from '../../src/jira/http.js';
import { syncBlocksLinks } from '../../src/jira/blocksLinks.js';
import { fakeJira } from './fakeJira.js';

const reply = (status, body, headers) => ({
  status,
  ok: status >= 200 && status < 300,
  headers,
  json: async () => body,
});

test('429 is retried after Retry-After seconds, then succeeds', async () => {
  const waits = [];
  const seq = [reply(429, {}, { get: () => '2' }), reply(429, {}, { 'retry-after': '0' }), reply(200, { ok: 1 })];
  const sent = [];
  const call = jiraClient(async (path, opts) => (sent.push([path, opts]), seq.shift()), { sleep: async (ms) => waits.push(ms) });
  const r = await call('POST', '/x', { a: 1 });
  assert.deepEqual(r, { status: 200, data: { ok: 1 } });
  assert.deepEqual(waits, [2000, 0]);
  assert.equal(sent.length, 3);
  assert.equal(sent[0][1].body, '{"a":1}');
  assert.equal(sent[0][1].headers['Content-Type'], 'application/json');
});

test('429 without Retry-After backs off exponentially, capped, bounded retries then JiraError', async () => {
  const waits = [];
  const call = jiraClient(async () => reply(429, { errorMessages: ['Rate limit exceeded'] }), {
    sleep: async (ms) => waits.push(ms),
    maxRetries: 6,
    retryBudgetMs: Infinity, // this test is about the back-off curve, not the budget
  });
  await assert.rejects(call('GET', '/y'), (e) => e instanceof JiraError && e.status === 429 && /Rate limit exceeded/.test(e.message));
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, MAX_RETRY_WAIT_MS]);
});

test('empty and unparsable bodies read as null; allow-listed statuses do not throw', async () => {
  const call = jiraClient(async (p) =>
    p === '/a'
      ? { status: 201, ok: true, json: async () => { throw new SyntaxError('x'); } }
      : reply(404, { errorMessages: [] }),
  );
  assert.deepEqual(await call('POST', '/a', {}), { status: 201, data: null });
  assert.deepEqual(await call('GET', '/b', undefined, { allow: [404] }), { status: 404, data: { errorMessages: [] } });
  await assert.rejects(call('GET', '/b'), /GET \/b failed with 404$/);
});

test('end to end: a 429 during link sync is retried via the injected sleep', async () => {
  const j = fakeJira();
  j.addIssue('A-1');
  j.addIssue('A-2');
  j.overrides.push({ match: (m) => m === 'POST', respond: (res) => res(429, {}, { 'Retry-After': '1' }) });
  const waits = [];
  const r = await syncBlocksLinks({
    requestJira: j.requestJira,
    plan: { edges: [{ from: 'x', to: 'y' }] },
    sessionsById: { x: { issueKey: 'A-1' }, y: { issueKey: 'A-2' } },
    sleep: async (ms) => waits.push(ms),
  });
  assert.deepEqual(waits, [1000]);
  assert.equal(r.created.length, 1);
});

test('5xx: 503 retried for any method; 500/502/504 only for idempotent methods (no duplicate issues)', async () => {
  const run = async (method, status) => {
    const waits = [];
    const seq = [reply(status, {}), reply(200, { ok: 1 })];
    let n = 0;
    const call = jiraClient(async () => (n++, seq.shift()), { sleep: async (ms) => waits.push(ms) });
    try {
      await call(method, '/x', method === 'GET' ? undefined : {});
      return { ok: true, n, waits };
    } catch (e) {
      return { ok: false, n, status: e.status };
    }
  };
  assert.deepEqual(await run('POST', 503), { ok: true, n: 2, waits: [1000] });
  for (const s of [500, 502, 504]) {
    assert.deepEqual(await run('GET', s), { ok: true, n: 2, waits: [1000] }, `GET ${s}`);
    assert.deepEqual(await run('PUT', s), { ok: true, n: 2, waits: [1000] }, `PUT ${s}`);
    assert.deepEqual(await run('POST', s), { ok: false, n: 1, status: s }, `POST ${s} not retried`);
  }
  assert.deepEqual(await run('GET', 501), { ok: false, n: 1, status: 501 }, 'other 5xx are not transient');
  assert.equal(retryable('delete', 502), true);
  // An allow-listed status is an answer, not a failure: never retried.
  const call = jiraClient(async () => reply(503, {}), { sleep: async () => assert.fail('no sleep') });
  assert.equal((await call('GET', '/z', undefined, { allow: [503] })).status, 503);
});

test('retry budget: total back-off per client is bounded (a long Retry-After fails fast)', async () => {
  assert.ok(DEFAULT_RETRY_BUDGET_MS <= 10_000);
  const waits = [];
  let n = 0;
  const call = jiraClient(async () => (n++, reply(429, {}, { 'retry-after': '20' })), { sleep: async (ms) => waits.push(ms) });
  await assert.rejects(call('GET', '/slow'), (e) => e instanceof JiraError && e.status === 429);
  assert.deepEqual([n, waits], [1, []], 'Retry-After 20 s exceeds the budget: no sleep, one request');
  // The budget is shared by all calls of one client (one sync run).
  const w2 = [];
  const c2 = jiraClient(async () => reply(503, {}, { 'retry-after': '3' }), { sleep: async (ms) => w2.push(ms) });
  await assert.rejects(c2('GET', '/a'));
  await assert.rejects(c2('GET', '/b'));
  assert.deepEqual(w2, [3000, 3000], 'two 3 s waits fit in the 8 s budget, a third does not');
});

test('end to end: decision-issue sync retries a 503 on create and a 429 on search', async () => {
  const { syncDecisionIssues } = await import('../../src/jira/decisionIssues.js');
  const { createDecision } = await import('../../../../packages/engine/src/decisions.js');
  const j = fakeJira();
  j.addIssue('AIR-2', { reporter: { accountId: 'r2' } });
  j.addIssue('AIR-3', { reporter: { accountId: 'r3' } });
  j.overrides.push({ match: (m, p) => m === 'POST' && p === '/rest/api/3/issue', respond: (res) => res(503, {}, { 'Retry-After': '1' }) });
  j.overrides.push({ match: (m, p) => m === 'POST' && p === '/rest/api/3/search/jql', respond: (res) => res(429, {}, { 'Retry-After': '2' }) });
  const d = createDecision({ a: 's1', b: 's2', path: 'src/x.js', fpsA: ['f1'], fpsB: ['f2'], now: 1 });
  const waits = [];
  const r = await syncDecisionIssues({
    requestJira: j.requestJira,
    sessionsById: { s1: { id: 's1', issueKey: 'AIR-2', hunks: [] }, s2: { id: 's2', issueKey: 'AIR-3', hunks: [] } },
    projectKey: 'AIR',
    decisions: [d],
    events: [{ type: 'created', decisionId: d.id }],
    sleep: async (ms) => waits.push(ms),
  });
  assert.match(r.issueKeyByDecisionId[d.id], /^AIR-\d+$/);
  assert.deepEqual(waits.sort(), [1000, 2000]);
  assert.equal(j.calls.filter((c) => c.method === 'POST' && c.path === '/rest/api/3/issue').length, 2);
});
