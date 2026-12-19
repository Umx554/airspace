import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jiraClient, JiraError, MAX_RETRY_WAIT_MS } from '../../src/jira/http.js';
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
