// App 2 merge check: the whole flow with Bitbucket and App 1 faked (no Forge runtime needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCheck,
  createMerged,
  configFrom,
  repoNameOf,
  readPullRequest,
  askClearance,
  toMergeCheckResult,
  describeReason,
  MAX_MESSAGE,
} from '../src/check.js';

const FULL = 'abcdef123456' + '0'.repeat(28);
const URL = 'https://abc.webtrigger.atlassian.app/public/xyz';
const SECRET = 'clear-secret-abcdefghijklmnopqrstuvwxyz';

// Same contract as @forge/api's route``: interpolated values are URL-encoded.
const route = (strings, ...vals) =>
  strings.reduce((acc, s, i) => acc + s + (i < vals.length ? encodeURIComponent(String(vals[i])) : ''), '');
const resp = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
});
const event = (trigger = 'on-merge') => ({
  workspace: { uuid: '{ws-1}' },
  repository: { uuid: '{repo-1}' },
  pullrequest: { id: 7 },
  trigger: { type: trigger },
});
const pr = (branch, { hash = FULL.slice(0, 12), repo } = {}) => ({
  source: { branch: { name: branch }, commit: { hash }, repository: { uuid: '{repo-1}' } },
  destination: {
    branch: { name: 'main' },
    repository: repo ?? { full_name: 'Airspace-Demo/Airspace Demo', links: { html: { href: 'https://bitbucket.org/airspace-demo/airspace-demo' } } },
  },
});

function harness({ branch = 'feat-a', clear, bb, env } = {}) {
  const bbCalls = [];
  const fetchCalls = [];
  const logs = [];
  const bbGet = async (path) => {
    bbCalls.push(path);
    if (bb) return bb(path);
    if (path.endsWith('/pullrequests/7')) return pr(branch);
    if (path.includes('/commit/')) return { hash: FULL };
    throw new Error('Bitbucket API 404');
  };
  const fetch = async (url, opts) => {
    fetchCalls.push({ url, opts, body: JSON.parse(opts.body) });
    return clear ? clear(url, opts) : resp(200, { verdict: 'CLEARED', allowed: true, reasons: [] });
  };
  const check = createCheck({
    bbGet,
    route,
    fetch,
    env: env ?? { CLEARANCE_URL: URL, CLEARANCE_SECRET: SECRET },
    log: (l) => logs.push(l),
  });
  return { check, bbCalls, fetchCalls, logs };
}

test('config: URL gets /clear once, policies default to fail-open and follow-App-1', () => {
  assert.equal(configFrom({ CLEARANCE_URL: `${URL}/` }).url, `${URL}/clear`);
  assert.equal(configFrom({ CLEARANCE_URL: `${URL}/clear` }).url, `${URL}/clear`);
  assert.equal(configFrom({}).url, '');
  const c = configFrom({});
  assert.equal(c.errorPolicy, 'allow');
  assert.equal(c.unknownPolicy, null);
  assert.equal(c.timeoutMs, 10000);
  const d = configFrom({ ERROR_POLICY: ' BLOCK ', UNKNOWN_POLICY: 'allow', CLEARANCE_TIMEOUT_MS: '2500', JIRA_BASE_URL: 'https://s.atlassian.net/' });
  assert.deepEqual([d.errorPolicy, d.unknownPolicy, d.timeoutMs, d.jiraBaseUrl], ['block', 'allow', 2500, 'https://s.atlassian.net']);
  assert.equal(configFrom({ ERROR_POLICY: 'maybe', CLEARANCE_TIMEOUT_MS: '-1' }).errorPolicy, 'allow');
  assert.equal(configFrom({ CLEARANCE_TIMEOUT_MS: '-1' }).timeoutMs, 10000);
});

test('repo name: lowercase workspace/slug from the web link (matches the CLI repo id suffix, D62)', () => {
  assert.equal(repoNameOf({ links: { html: { href: 'https://bitbucket.org/Airspace-Demo/Airspace-Demo' } } }), 'airspace-demo/airspace-demo');
  assert.equal(repoNameOf({ full_name: 'Acme/Shop' }), 'acme/shop');
  assert.equal(repoNameOf({ full_name: 'noslash' }), null);
  assert.equal(repoNameOf(undefined), null);
});

test('reads the PR and expands the abbreviated hash through encoded Bitbucket routes', async () => {
  const h = harness();
  await h.check(event());
  assert.deepEqual(h.bbCalls, [
    '/2.0/repositories/%7Bws-1%7D/%7Brepo-1%7D/pullrequests/7',
    '/2.0/repositories/%7Bws-1%7D/%7Brepo-1%7D/commit/abcdef123456',
  ]);
});

test('posts {repo, branch, headSha, target} to /clear with the bearer secret; CLEARED passes', async () => {
  const h = harness({ branch: 'feat/x' });
  const r = await h.check(event());
  assert.deepEqual(r, { success: true, message: 'Airspace: cleared at abcdef1. No open decisions, merge order satisfied.' });
  assert.equal(h.fetchCalls.length, 1);
  const { url, opts, body } = h.fetchCalls[0];
  assert.equal(url, `${URL}/clear`);
  assert.equal(opts.method, 'POST');
  assert.equal(opts.headers.Authorization, `Bearer ${SECRET}`);
  assert.deepEqual(body, { repo: 'airspace-demo/airspace-demo', branch: 'feat/x', headSha: FULL, target: 'main' });
});

test('commit lookup failure keeps the short hash (App 1 prefix-matches it)', async () => {
  const h = harness({
    bb: (p) => {
      if (p.endsWith('/pullrequests/7')) return pr('feat-a');
      throw new Error('Bitbucket API 403');
    },
  });
  const r = await h.check(event());
  assert.equal(r.success, true);
  assert.equal(h.fetchCalls[0].body.headSha, 'abcdef123456');
  assert.match(h.logs[0], /"headShaFull":false/);
});

test('a full 40-char hash in the PR needs no commit lookup', async () => {
  const h = harness({ bb: (p) => (p.endsWith('/pullrequests/7') ? pr('feat-a', { hash: FULL.toUpperCase() }) : assert.fail('no lookup')) });
  await h.check(event());
  assert.equal(h.bbCalls.length, 1);
  assert.equal(h.fetchCalls[0].body.headSha, FULL);
});

test('BLOCKED lists every reason, numbered, with Jira links when App 1 sends keys (D60)', async () => {
  const h = harness({
    env: { CLEARANCE_URL: URL, CLEARANCE_SECRET: SECRET, JIRA_BASE_URL: 'https://site.atlassian.net' },
    clear: () =>
      resp(200, {
        verdict: 'BLOCKED',
        allowed: false,
        headSha: FULL,
        reasons: [
          { code: 'RESYNC', message: 'Re-sync needed: last synced x, head is y.', ref: FULL },
          { code: 'DECISION', message: 'Decision d1 on src/billing.js is OPEN; it must be decided before merging.', ref: 'd1', jiraKey: 'AIR-12', path: 'src/billing.js', state: 'OPEN' },
          { code: 'ORDER', message: 'Merge plan: s2 (AIR-2) must merge first.', ref: 's2', branch: 'feat-b', issueKey: 'AIR-2' },
        ],
      }),
  });
  const r = await h.check(event('on-code-pushed'));
  assert.equal(r.success, false);
  assert.equal(
    r.message,
    'Airspace: blocked at abcdef1. ' +
      "1) Airspace has not seen commit abcdef1: run `airspace sync` in the branch's clone, or push again (the pre-push hook syncs), then re-run the check. " +
      '2) Decision AIR-12 (https://site.atlassian.net/browse/AIR-12) on src/billing.js is OPEN: the owner must decide it in Jira first. ' +
      '3) Merge order: branch feat-b (AIR-2) must merge first (or the decision owner overrides the order).',
  );
  assert.match(h.logs[0], /"codes":\["RESYNC","DECISION","ORDER"\]/);
});

test('reasons from an App 1 without D60 fields fall back to its message text', () => {
  const dec = describeReason({ code: 'DECISION', message: 'Decision 1dda575bb0b3 on src/a.js is STALE; it must be decided before merging.', ref: '1dda575bb0b3' });
  assert.equal(dec, 'Decision 1dda575bb0b3 on src/a.js is STALE (stale: the edits changed since it was decided, so it needs a fresh answer): the owner must decide it in Jira first.');
  assert.equal(describeReason({ code: 'DECISION', jiraKey: 'AIR-3', state: 'OPEN' }), 'Decision AIR-3 is OPEN: the owner must decide it in Jira first.');
  assert.equal(
    describeReason({ code: 'ORDER', message: 'Merge plan: s2 (AIR-2) must merge first.', ref: 's2' }),
    'Merge order: s2 (AIR-2) must merge first (or the decision owner overrides the order).',
  );
  assert.match(describeReason({ code: 'ORDER', issueKey: 'AIR-9' }), /^Merge order: AIR-9 must merge first/);
  assert.equal(describeReason({ code: 'NEW_THING', message: 'something new' }), 'something new');
  assert.equal(describeReason({ code: 'NEW_THING' }), 'NEW_THING');
  assert.match(describeReason({ code: 'NO_SESSION' }, { branch: 'hotfix' }), /No Airspace session for branch hotfix/);
});

test('one reason is not numbered; a blocked answer without reasons still says where to look', () => {
  const one = toMergeCheckResult({ verdict: 'BLOCKED', reasons: [{ code: 'ORDER', branch: 'feat-b' }] }, { headSha: FULL }, configFrom({}));
  assert.equal(one.message, 'Airspace: blocked at abcdef1. Merge order: branch feat-b must merge first (or the decision owner overrides the order).');
  const none = toMergeCheckResult({ verdict: 'BLOCKED', reasons: [] }, {}, configFrom({}));
  assert.equal(none.success, false);
  assert.match(none.message, /see the Airspace page in Jira/);
});

test('UNKNOWN (no session): UNKNOWN_POLICY wins, else App 1 `allowed`, else allow', async () => {
  const noSession = { verdict: 'UNKNOWN', allowed: false, reasons: [{ code: 'NO_SESSION', message: 'No Airspace session…' }] };
  const input = { branch: 'hotfix', headSha: FULL };
  let r = toMergeCheckResult(noSession, input, configFrom({}));
  assert.equal(r.success, false);
  assert.match(r.message, /^Airspace: unknown at abcdef1\. No Airspace session for branch hotfix .* Merge blocked by the Airspace policy\.$/);
  r = toMergeCheckResult(noSession, input, configFrom({ UNKNOWN_POLICY: 'allow' }));
  assert.equal(r.success, true);
  assert.match(r.message, /Merge allowed by UNKNOWN_POLICY=allow\.$/);
  r = toMergeCheckResult({ ...noSession, allowed: true }, input, configFrom({ UNKNOWN_POLICY: 'block' }));
  assert.equal(r.success, false);
  r = toMergeCheckResult({ verdict: 'UNKNOWN', reasons: [] }, input, configFrom({}));
  assert.equal(r.success, true);
  assert.match(r.message, /No Airspace session for branch hotfix\. Merge allowed by default policy\.$/);
});

test('fail-open by default on every way Airspace can fail to answer; ERROR_POLICY=block fails closed (D61)', async () => {
  const failures = [
    [() => Promise.reject(new Error('ECONNRESET')), /clearance service unreachable \(ECONNRESET\)/],
    [() => resp(401, {}), /rejected the shared secret \(HTTP 401\)/],
    [() => resp(403, {}), /rejected the shared secret \(HTTP 403\)/],
    [() => resp(500, {}), /clearance service failed \(HTTP 500\)/],
    [() => resp(200, 'not json'), /not JSON/],
    [() => resp(200, { ok: true }), /returned no verdict/],
    [() => resp(200, { verdict: 'MAYBE' }), /returned no verdict/],
  ];
  for (const [clear, re] of failures) {
    const open = await harness({ clear }).check(event());
    assert.equal(open.success, true, String(re));
    assert.match(open.message, re);
    assert.match(open.message, /Merge allowed by ERROR_POLICY=allow; re-run the check once Airspace is reachable\.$/);
    const closed = await harness({ clear, env: { CLEARANCE_URL: URL, CLEARANCE_SECRET: SECRET, ERROR_POLICY: 'block' } }).check(event());
    assert.equal(closed.success, false, String(re));
    assert.match(closed.message, /Merge blocked by ERROR_POLICY=block/);
  }
});

test('timeout: a hanging /clear is cut off after CLEARANCE_TIMEOUT_MS', async () => {
  const h = harness({ clear: () => new Promise(() => {}), env: { CLEARANCE_URL: URL, CLEARANCE_SECRET: SECRET, CLEARANCE_TIMEOUT_MS: '20' } });
  const t0 = Date.now();
  const r = await h.check(event());
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(r.success, true);
  assert.match(r.message, /unreachable \(timeout after 20 ms\)/);
});

test('not configured: no outbound call, message says which variables to set', async () => {
  const h = harness({ env: {} });
  const r = await h.check(event());
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(r.success, true);
  assert.match(r.message, /not configured \(set the CLEARANCE_URL and CLEARANCE_SECRET Forge variables\)/);
  const blocked = await harness({ env: { CLEARANCE_URL: URL, ERROR_POLICY: 'block' } }).check(event());
  assert.equal(blocked.success, false, 'URL without secret is not configured either');
});

test('bad event or unreadable PR never throws; follows ERROR_POLICY', async () => {
  let r = await harness().check({});
  assert.equal(r.success, true);
  assert.match(r.message, /could not read the pull request \(merge-check event lacks/);
  r = await harness({ bb: () => Promise.reject(new Error('Bitbucket API 404')) }).check(event());
  assert.match(r.message, /could not read the pull request \(Bitbucket API 404\)/);
  r = await harness({ bb: () => ({ source: {}, destination: {} }) }).check(event());
  assert.match(r.message, /lacks source branch/);
  r = await harness({ bb: () => pr('x', { repo: {} }) }).check(event());
  assert.match(r.message, /lacks the repository name/);
  r = await harness({ env: { ERROR_POLICY: 'block' }, bb: () => Promise.reject(new Error('boom')) }).check(event());
  assert.equal(r.success, false);
});

test('askClearance accepts legacy string reasons; reads `allowed` and `headSha`', async () => {
  const cfg = configFrom({ CLEARANCE_URL: URL, CLEARANCE_SECRET: SECRET });
  const r = await askClearance({ repo: 'a/b', branch: 'x', headSha: FULL, target: 'main' }, cfg, {
    fetch: async () => resp(200, { verdict: 'blocked', allowed: false, headSha: FULL, reasons: ['old style', 5, null] }),
  });
  assert.deepEqual(r, { verdict: 'BLOCKED', allowed: false, headSha: FULL, reasons: [{ code: 'OTHER', message: 'old style' }] });
});

test('messages are clipped and logs never contain the secret or payload', async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ code: 'ORDER', branch: `feature-branch-number-${i}` }));
  const h = harness({ clear: () => resp(200, { verdict: 'BLOCKED', reasons: many }) });
  const r = await h.check(event());
  assert.equal(r.message.length, MAX_MESSAGE);
  assert.ok(r.message.endsWith('…'));
  assert.equal(h.logs.length, 1);
  assert.ok(!h.logs[0].includes(SECRET));
  assert.ok(!h.logs[0].includes('feature-branch-number'));
});

test('readPullRequest rejects events without ids', async () => {
  await assert.rejects(readPullRequest({ workspace: { uuid: 'w' } }, { bbGet: async () => ({}), route }), /lacks/);
});

test('PR merged event: POST /merged {repo, branch, headSha, target} with the secret; 404 and failures never throw (D63)', async () => {
  const calls = [];
  const logs = [];
  const bbGet = async (p) => (p.endsWith('/pullrequests/7') ? pr('feat-a') : { hash: FULL });
  const mk = (fetch, env = { CLEARANCE_URL: `${URL}/clear`, CLEARANCE_SECRET: SECRET }) =>
    createMerged({ bbGet, route, fetch, env, log: (l) => logs.push(l) });
  let r = await mk(async (url, opts) => (calls.push({ url, opts }), resp(200, { ok: true })))(event());
  assert.deepEqual(r, { ok: true, status: 200 });
  assert.equal(calls[0].url, `${URL}/merged`);
  assert.equal(calls[0].opts.headers.Authorization, `Bearer ${SECRET}`);
  assert.deepEqual(JSON.parse(calls[0].opts.body), { repo: 'airspace-demo/airspace-demo', branch: 'feat-a', headSha: FULL, target: 'main' });
  r = await mk(async () => resp(404, { error: 'unknown session' }))(event());
  assert.deepEqual(r, { ok: false, status: 404 });
  r = await mk(async () => Promise.reject(new Error('down')))(event());
  assert.equal(r.ok, false);
  r = await mk(async () => assert.fail('no call'), {})(event());
  assert.equal(r.ok, false);
  r = await mk(async () => assert.fail('no call'))({});
  assert.equal(r.ok, false);
  assert.ok(logs.every((l) => !l.includes(SECRET)));
});

test('a network error never puts the web-trigger URL in the PR message or the logs (#74)', async () => {
  const leaky = (code) =>
    Object.assign(new Error(`request to ${URL}/clear failed, reason: getaddrinfo ENOTFOUND abc.webtrigger.atlassian.app`), code ? { code } : {});
  for (const [err, re] of [
    [leaky('ENOTFOUND'), /clearance service unreachable \(ENOTFOUND\)/],
    [leaky(), /clearance service unreachable \(network error\)/],
    [Object.assign(new TypeError(`fetch failed: ${URL}`), {}), /clearance service unreachable \(TypeError\)/],
  ]) {
    const h = harness({ clear: () => Promise.reject(err) });
    const out = await h.check(event());
    assert.match(out.message, re);
    assert.ok(!out.message.includes('webtrigger'), out.message);
    assert.ok(h.logs.every((l) => !l.includes('webtrigger')), h.logs.join('\n'));
  }
  const m = [];
  const merged = createMerged({
    bbGet: async (p) => (p.endsWith('/pullrequests/7') ? pr('feat-a') : { hash: FULL }),
    route,
    fetch: () => Promise.reject(leaky()),
    env: { CLEARANCE_URL: URL, CLEARANCE_SECRET: SECRET },
    log: (l) => m.push(l),
  });
  assert.equal((await merged(event())).ok, false);
  assert.ok(m.every((l) => !l.includes('webtrigger')), m.join('\n'));
});

test('fork PR: flagged as a fork, and the commit is looked up in the source repo (#74)', async () => {
  const forkPr = {
    ...pr('feat-a'),
    source: { branch: { name: 'feat-a' }, commit: { hash: FULL.slice(0, 12) }, repository: { uuid: '{fork-1}', full_name: 'Someone/Airspace-Demo' } },
  };
  const h = harness({
    bb: (path) => {
      if (path.endsWith('/pullrequests/7')) return forkPr;
      if (path === `/2.0/repositories/someone/airspace-demo/commit/${FULL.slice(0, 12)}`) return { hash: FULL };
      throw new Error(`Bitbucket API 404 ${path}`);
    },
  });
  await h.check(event());
  assert.equal(h.fetchCalls[0].body.fork, true);
  assert.equal(h.fetchCalls[0].body.headSha, FULL);
  assert.equal(h.fetchCalls[0].body.repo, 'airspace-demo/airspace-demo');
  // Same repo: not a fork, no flag.
  const same = harness();
  await same.check(event());
  assert.equal(same.fetchCalls[0].body.fork, undefined);
});
