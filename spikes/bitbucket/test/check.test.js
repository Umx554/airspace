// Local harness: the real handler with @forge/api mocked (requestBitbucket + fetch).
// node --test --experimental-test-module-mocks test/
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const FULL = 'abcdef123456' + '0'.repeat(28);
let bbCalls, fetchCalls, bbImpl, fetchImpl;

// route`` mimics @forge/api: interpolations are URL-encoded.
const route = (strings, ...vals) =>
  strings.reduce((acc, s, i) => acc + s + (i < vals.length ? encodeURIComponent(String(vals[i])) : ''), '');
const resp = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
});

mock.module('@forge/api', {
  exports: {
    default: { asApp: () => ({ requestBitbucket: async (path, opts) => { bbCalls.push(path); return bbImpl(path, opts); } }) },
    route, fetch: async (url, opts) => { fetchCalls.push({ url, opts }); return fetchImpl(url, opts); },
  },
});
const { check, askClearance } = await import('../src/index.js');

const event = (trigger = 'on-merge') => ({
  workspace: { uuid: '{ws-1}' }, repository: { uuid: '{repo-1}' }, pullrequest: { id: 7 }, trigger: { type: trigger },
});
const pr = (branch) => ({
  source: { branch: { name: branch }, commit: { hash: FULL.slice(0, 12) }, repository: { uuid: '{repo-1}' } },
  destination: { branch: { name: 'main' }, repository: { full_name: 'airspace-demo/airspace-demo' } },
});
const bitbucketWith = (branch) => (path) => {
  if (path.endsWith('/pullrequests/7')) return resp(200, pr(branch));
  if (path.includes('/commit/')) return resp(200, { hash: FULL });
  return resp(404, {});
};

beforeEach(() => {
  bbCalls = []; fetchCalls = [];
  bbImpl = bitbucketWith('feature-ok');
  fetchImpl = async () => resp(200, { verdict: 'CLEARED', reasons: [] });
  for (const k of ['CLEARANCE_URL', 'CLEARANCE_SECRET', 'UNKNOWN_POLICY', 'CLEARANCE_TIMEOUT_MS']) delete process.env[k];
});

const live = () => {
  process.env.CLEARANCE_URL = 'https://x.webtrigger.atlassian.app/public/abc/clear';
  process.env.CLEARANCE_SECRET = 'as_secretsecretsecretsecret';
};

test('mock mode: branch containing "blocked" is blocked, others cleared, no outbound fetch', async () => {
  bbImpl = bitbucketWith('feature-blocked');
  const r1 = await check(event());
  assert.equal(r1.success, false);
  assert.match(r1.message, /blocked @ abcdef1 \[mock\]/);

  bbImpl = bitbucketWith('feature-ok');
  const r2 = await check(event('on-code-pushed'));
  assert.equal(r2.success, true);
  assert.match(r2.message, /cleared @ abcdef1 \[mock\]/);
  assert.equal(fetchCalls.length, 0);
});

test('reads PR + expands abbreviated hash via encoded Bitbucket routes', async () => {
  live();
  await check(event());
  assert.deepEqual(bbCalls, [
    '/2.0/repositories/%7Bws-1%7D/%7Brepo-1%7D/pullrequests/7',
    '/2.0/repositories/%7Bws-1%7D/%7Brepo-1%7D/commit/abcdef123456',
  ]);
});

test('posts {repo, branch, headSha, target} with bearer secret', async () => {
  live();
  bbImpl = bitbucketWith('feat/x');
  const r = await check(event());
  assert.deepEqual(r, { success: true, message: 'Airspace: cleared @ abcdef1' });
  assert.equal(fetchCalls.length, 1);
  const { url, opts } = fetchCalls[0];
  assert.equal(url, process.env.CLEARANCE_URL);
  assert.equal(opts.method, 'POST');
  assert.equal(opts.headers.Authorization, 'Bearer as_secretsecretsecretsecret');
  assert.deepEqual(JSON.parse(opts.body), { repo: 'airspace-demo/airspace-demo', branch: 'feat/x', headSha: FULL, target: 'main' });
});

test('falls back to abbreviated hash if commit lookup fails', async () => {
  live();
  bbImpl = (path) => (path.includes('/commit/') ? resp(500, {}) : resp(200, pr('b')));
  await check(event());
  assert.equal(JSON.parse(fetchCalls[0].opts.body).headSha, FULL.slice(0, 12));
});

test('BLOCKED maps to success=false with reasons', async () => {
  live();
  fetchImpl = async () => resp(200, { verdict: 'BLOCKED', reasons: ['open decision AS-12', 're-sync needed'] });
  const r = await check(event());
  assert.equal(r.success, false);
  assert.equal(r.message, 'Airspace: blocked @ abcdef1: open decision AS-12; re-sync needed');
});

test('UNKNOWN: allowed by default, blocked with UNKNOWN_POLICY=block', async () => {
  live();
  fetchImpl = async () => resp(200, { verdict: 'unknown', reasons: ['no session for branch'] });
  const a = await check(event());
  assert.equal(a.success, true);
  assert.match(a.message, /unknown @ abcdef1: no session for branch \(merge allowed by UNKNOWN_POLICY=allow\)/);
  process.env.UNKNOWN_POLICY = 'block';
  const b = await check(event());
  assert.equal(b.success, false);
  assert.match(b.message, /merge blocked by UNKNOWN_POLICY=block/);
});

test('transport/protocol failures become UNKNOWN (never throw)', async () => {
  live();
  const cases = [
    [async () => { throw new Error('ECONNRESET'); }, /unreachable \(ECONNRESET\)/],
    [async () => resp(401, {}), /rejected the shared secret \(HTTP 401\)/],
    [async () => resp(500, {}), /failed \(HTTP 500\)/],
    [async () => resp(200, 'not json'), /non-JSON/],
    [async () => resp(200, { ok: true, echo: {} }), /no verdict/], // e.g. spike /echo route
  ];
  for (const [impl, re] of cases) {
    fetchImpl = impl;
    const r = await check(event());
    assert.equal(r.success, true);
    assert.match(r.message, re);
  }
});

test('timeout becomes UNKNOWN', async () => {
  const r = await askClearance(
    { repo: 'r', branch: 'b', headSha: 's', target: 't' },
    { url: 'https://x', secret: '', unknownPolicy: 'allow', timeoutMs: 20 },
  );
  // fetchImpl default resolves immediately; force a hang:
  assert.equal(r.verdict, 'CLEARED');
  fetchImpl = () => new Promise(() => {});
  const h = await askClearance(
    { repo: 'r', branch: 'b', headSha: 's', target: 't' },
    { url: 'https://x', secret: '', unknownPolicy: 'allow', timeoutMs: 20 },
  );
  assert.equal(h.verdict, 'UNKNOWN');
  assert.match(h.reasons[0], /timeout after 20 ms/);
});

test('Bitbucket API failure follows UNKNOWN_POLICY', async () => {
  bbImpl = () => resp(403, {});
  const a = await check(event());
  assert.equal(a.success, true);
  assert.match(a.message, /could not read pull request \(Bitbucket API 403\)/);
  process.env.UNKNOWN_POLICY = 'block';
  assert.equal((await check(event())).success, false);
});

test('malformed event does not throw', async () => {
  const r = await check({});
  assert.equal(r.success, true);
  assert.match(r.message, /lacks workspace/);
});

test('long messages are clipped', async () => {
  live();
  fetchImpl = async () => resp(200, { verdict: 'BLOCKED', reasons: ['x'.repeat(2000)] });
  const r = await check(event());
  assert.ok(r.message.length <= 500);
});
