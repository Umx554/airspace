// App 2's real merge-check and on-merge handlers wired to App 1's real router (SQLite, fake KVS).
// The seams between the two apps (#74): fork PRs, merges into a branch other than the base, branches
// pushed under another name, and which repo a Bitbucket `ws/repo` resolves to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, sessionBody, hunk, sha } from '../../jira/test/helpers.js';
import { createCheck, createMerged } from '../src/check.js';

const REPO = 'bitbucket.org/ws/repo'; // what the CLI derives from https://bitbucket.org/ws/repo.git
const A = '1111111111111111';
const B = '2222222222222222';
const route = (s, ...v) => s.reduce((a, x, i) => a + x + (i < v.length ? encodeURIComponent(String(v[i])) : ''), '');

async function setup({ env } = {}) {
  const app = await makeApp({ env });
  const token = await app.issue();
  const ingest = (tok, repoId, id, hunks, o) =>
    app.call('POST', '/ingest', {
      token: tok,
      body: {
        repoId,
        session: { ...sessionBody(id, o), ...(o.remoteBranch ? { remoteBranch: o.remoteBranch } : {}) },
        seq: 1,
        prevSeq: 0,
        full: true,
        hunks: { upsert: hunks, remove: [] },
      },
    });
  // A: local feat-a, pushed as feature/a (`git push origin HEAD:feature/a`). B: feat-b. Same lines.
  let r = await ingest(token, REPO, A, [hunk('src/billing.js', 10, 5)], {
    branch: 'feat-a',
    remoteBranch: 'feature/a',
    headSha: sha('a'),
    issueKey: 'AIR-1',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await ingest(token, REPO, B, [hunk('src/billing.js', 12, 2)], { branch: 'feat-b', headSha: sha('c'), issueKey: 'AIR-2' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const fetch = async (url, opts) => {
    const path = url.endsWith('/merged') ? '/merged' : '/clear';
    const res = await app.call('POST', path, { headers: { Authorization: [opts.headers.Authorization] }, body: JSON.parse(opts.body) });
    return { ok: res.status < 300, status: res.status, json: async () => res.body };
  };
  const appEnv = { CLEARANCE_URL: 'https://x.webtrigger.atlassian.app/public/t', CLEARANCE_SECRET: app.env.CLEAR_SECRET.trim() };
  const prs = {};
  const bbGet = async (p) => {
    const m = /pullrequests\/(\d+)$/.exec(p);
    if (m && prs[m[1]]) return prs[m[1]];
    throw new Error('Bitbucket API 404');
  };
  const pr = (id, { src, dst = 'main', hash, srcRepo = '{repo-1}', srcFull = 'ws/repo' }) => {
    prs[id] = {
      source: { branch: { name: src }, commit: { hash }, repository: { uuid: srcRepo, full_name: srcFull } },
      destination: {
        branch: { name: dst },
        repository: { uuid: '{repo-1}', full_name: 'ws/repo', links: { html: { href: 'https://bitbucket.org/ws/repo' } } },
      },
    };
    return { workspace: { uuid: '{ws}' }, repository: { uuid: '{repo-1}' }, pullrequest: { id }, trigger: { type: 'on-merge' } };
  };
  const log = () => {};
  const check = createCheck({ bbGet, route, fetch, env: appEnv, log });
  const merged = createMerged({ bbGet, route, fetch, env: appEnv, log });
  const status = async (id) => {
    const radar = (await app.call('GET', '/radar', { token, query: { repo: REPO } })).body;
    return radar.sessions.find((s) => s.id === id)?.status;
  };
  return { app, token, ingest, check, merged, pr, status };
}

test('a branch pushed under another name (HEAD:feature/a) is marked merged by its head commit', async () => {
  const t = await setup();
  const ev = t.pr(1, { src: 'feature/a', hash: sha('a') });
  const c = await t.check(ev);
  assert.equal(c.success, false, 'A is blocked by the open decision, found through its commit');
  assert.match(c.message, /Decision/);
  const m = await t.merged(ev);
  assert.deepEqual(m, { ok: true, status: 200 });
  assert.equal(await t.status(A), 'merged');
  assert.equal(await t.status(B), 'active');
});

test('a merge into a branch other than the base does not mark the session merged or lift the order', async () => {
  const t = await setup();
  const evA = t.pr(2, { src: 'feat-a', hash: sha('a') });
  const before = await t.check(evA);
  assert.match(before.message, /Merge order: branch feat-b/);
  const m = await t.merged(t.pr(3, { src: 'feat-b', dst: 'release/1', hash: sha('c') }));
  assert.equal(m.ok, true, 'App 1 answers, but ignores it');
  assert.equal(await t.status(B), 'active');
  const after = await t.check(evA);
  assert.match(after.message, /Merge order: branch feat-b/);
  // The same PR into main does count.
  assert.deepEqual(await t.merged(t.pr(4, { src: 'feat-b', dst: 'main', hash: sha('c') })), { ok: true, status: 200 });
  assert.equal(await t.status(B), 'merged');
});

test('a fork PR is not matched to an upstream session that has the same branch name', async () => {
  const t = await setup();
  const ev = t.pr(5, { src: 'feat-b', hash: sha('f'), srcRepo: '{fork-repo}', srcFull: 'someone/repo' });
  const c = await t.check(ev);
  assert.doesNotMatch(c.message, /Decision|Merge order|has not seen commit/, c.message);
  assert.match(c.message, /unknown/i);
  const m = await t.merged(ev);
  assert.equal(m.ok, false);
  assert.equal(await t.status(B), 'active');
});

test('a fork PR whose head commit an upstream session synced is still that session (commits are content-addressed)', async () => {
  const t = await setup();
  const ev = t.pr(6, { src: 'my-copy', hash: sha('c'), srcRepo: '{fork-repo}', srcFull: 'someone/repo' });
  const c = await t.check(ev);
  assert.match(c.message, /Decision/);
  assert.deepEqual(await t.merged(ev), { ok: true, status: 200 });
  assert.equal(await t.status(B), 'merged');
});

test('ws/repo resolves to the bitbucket.org repo even when another host (sorting first) has the same ws/repo', async () => {
  const app = await makeApp();
  const gh = await app.issue();
  const r = await app.call('POST', '/ingest', {
    token: gh,
    body: {
      repoId: 'bb.internal/ws/repo',
      session: sessionBody('3333333333333333', { branch: 'feat-a', headSha: sha('a') }),
      seq: 1,
      prevSeq: 0,
      full: true,
      hunks: { upsert: [hunk('x.js', 1, 1)], remove: [] },
    },
  });
  assert.equal(r.status, 200);
  const bb = await app.issue();
  for (const [id, branch, h] of [
    [A, 'feat-a', sha('a')],
    [B, 'feat-b', sha('c')],
  ]) {
    const res = await app.call('POST', '/ingest', {
      token: bb,
      body: {
        repoId: REPO,
        session: sessionBody(id, { branch, headSha: h }),
        seq: 1,
        prevSeq: 0,
        full: true,
        hunks: { upsert: [hunk('src/billing.js', 10, 5)], remove: [] },
      },
    });
    assert.equal(res.status, 200);
  }
  const auth = { Authorization: [`Bearer ${app.env.CLEAR_SECRET}`] };
  const c = await app.call('POST', '/clear', { headers: auth, body: { repo: 'ws/repo', branch: 'feat-a', headSha: sha('a') } });
  assert.equal(c.status, 200);
  assert.equal(c.body.repoId, REPO);
  assert.equal(c.body.sessionId, A);
});

test('App 1 accepts the shared secret when its CLEAR_SECRET variable has stray whitespace', async () => {
  const t = await setup({ env: { CLEAR_SECRET: 'clear-secret-abcdefghijklmnopqrstuvwxyz\n' } });
  const c = await t.check(t.pr(7, { src: 'feat-a', hash: sha('a') }));
  assert.doesNotMatch(c.message, /rejected the shared secret/, c.message);
  assert.match(c.message, /blocked/);
});

test('an ambiguous ws/repo (two other hosts, no bitbucket.org) is unknown, not a pick by row order', async () => {
  const app = await makeApp();
  for (const repoId of ['x.example/ws/repo', 'y.example/ws/repo']) {
    const tok = await app.issue();
    const res = await app.call('POST', '/ingest', {
      token: tok,
      body: { repoId, session: sessionBody(repoId.startsWith('x') ? A : B, { branch: 'feat-a' }), seq: 1, prevSeq: 0, full: true, hunks: { upsert: [hunk('a.js', 1, 1)], remove: [] } },
    });
    assert.equal(res.status, 200);
  }
  const c = await app.call('POST', '/clear', {
    headers: { Authorization: [`Bearer ${app.env.CLEAR_SECRET}`] },
    body: { repo: 'ws/repo', branch: 'feat-a', headSha: sha('a') },
  });
  assert.equal(c.status, 200);
  assert.equal(c.body.verdict, 'UNKNOWN');
  assert.equal(c.body.sessionId, null);
});
