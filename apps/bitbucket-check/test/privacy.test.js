// P7.3 privacy audit for App 2 (D5): the pull request Bitbucket hands us carries a title, a
// description, commit messages, author names; only {repo, branch, headSha, target, fork?} may reach
// App 1 (the same body for /clear and /merged, D70), and the logs carry neither PR text nor the secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCheck, createMerged } from '../src/check.js';

const FULL = '0123456789abcdef0123456789abcdef01234567';
const SECRET = 'clear-secret-abcdefghijklmnopqrstuvwxyz';
const PR_TEXT = [
  'Refactor computeRefundLedgerQuux',
  'const STRIPE_LIVE_KEY = "sk_fake_4eC39HqLyjWDarjtT1zdp7dc";',
  'Jane Customer <jane@example.invalid>',
  'PROJECT_NIGHTJAR',
];
const route = (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (i < vals.length ? encodeURIComponent(String(vals[i])) : ''), '');
const event = { workspace: { uuid: '{ws}' }, repository: { uuid: '{repo}' }, pullrequest: { id: 3 }, trigger: { type: 'on-merge' } };

function harness({ srcRepoUuid = '{repo}' } = {}) {
  const sent = [];
  const logs = [];
  const bbGet = async (path) => {
    if (path.includes('/commit/')) return { hash: FULL, message: PR_TEXT[1], author: { raw: PR_TEXT[2] } };
    return {
      title: PR_TEXT[0],
      description: PR_TEXT.join('\n'),
      summary: { raw: PR_TEXT[1], html: `<p>${PR_TEXT[1]}</p>` },
      author: { display_name: PR_TEXT[2] },
      rendered: { description: { raw: PR_TEXT[3] } },
      source: { branch: { name: 'feat/AIR-9-refunds' }, commit: { hash: FULL.slice(0, 12) }, repository: { uuid: srcRepoUuid } },
      destination: { branch: { name: 'main' }, repository: { full_name: 'Acme/Shop', links: { html: { href: 'https://bitbucket.org/acme/shop' } } } },
    };
  };
  const fetch = async (url, opts) => {
    sent.push({ url, headers: opts.headers, body: opts.body });
    return { ok: true, status: 200, json: async () => ({ verdict: 'CLEARED', allowed: true, reasons: [] }) };
  };
  const env = { CLEARANCE_URL: 'https://x.example.invalid/public/t', CLEARANCE_SECRET: SECRET };
  return { sent, logs, check: createCheck({ bbGet, route, fetch, env, log: (l) => logs.push(l) }), merged: createMerged({ bbGet, route, fetch, env, log: (l) => logs.push(l) }) };
}

test('App 2 sends only repo/branch/headSha/target to /clear and /merged; logs carry no PR text or secret', async () => {
  const h = harness();
  const out = await h.check(event);
  assert.equal(out.success, true);
  await h.merged(event);
  assert.equal(h.sent.length, 2);
  const [clear, merged] = h.sent;
  assert.match(clear.url, /\/clear$/);
  assert.deepEqual(JSON.parse(clear.body), { repo: 'acme/shop', branch: 'feat/AIR-9-refunds', headSha: FULL, target: 'main' });
  assert.match(merged.url, /\/merged$/);
  assert.deepEqual(JSON.parse(merged.body), { repo: 'acme/shop', branch: 'feat/AIR-9-refunds', headSha: FULL, target: 'main' });
  for (const s of h.sent) {
    assert.deepEqual(Object.keys(s.headers).sort(), ['Accept', 'Authorization', 'Content-Type']);
    const wire = JSON.stringify(s);
    for (const t of PR_TEXT) assert.ok(!wire.includes(t), `sent PR text "${t}"`);
    for (const w of ['computeRefundLedgerQuux', 'sk_fake', 'NIGHTJAR', 'Jane']) assert.ok(!wire.includes(w), w);
  }
  const logText = h.logs.join('\n');
  assert.ok(!logText.includes(SECRET), 'secret not logged');
  for (const w of ['computeRefundLedgerQuux', 'sk_fake', 'NIGHTJAR', 'Jane']) assert.ok(!logText.includes(w), `logged ${w}`);
});

test('App 2 adds only fork:true for a fork PR; no fork repo name or PR text reaches App 1', async () => {
  const h = harness({ srcRepoUuid: '{someone-elses-fork}' });
  await h.check(event);
  await h.merged(event);
  assert.equal(h.sent.length, 2);
  for (const s of h.sent) {
    assert.deepEqual(JSON.parse(s.body), { repo: 'acme/shop', branch: 'feat/AIR-9-refunds', headSha: FULL, target: 'main', fork: true });
    const wire = JSON.stringify(s);
    for (const t of PR_TEXT) assert.ok(!wire.includes(t), `sent PR text "${t}"`);
    assert.ok(!wire.includes('someone-elses-fork'), 'fork repo uuid not sent');
  }
  const logText = h.logs.join('\n');
  assert.ok(!logText.includes(SECRET), 'secret not logged');
});
