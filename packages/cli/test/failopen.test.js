// P7.3: the CLI fails open. A server that answers 5xx, or 429 with a long Retry-After, never
// blocks git: hooks exit 0 within a bounded time, and manual commands report a clean error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HAS_GIT, makeOrigin, cli, tmpDir, startMock, sh, editLines, initClone } from './helpers.js';

const skip = !HAS_GIT && 'git not installed';
const Z = '0'.repeat(40);

/** An HTTP server that answers every request with `status` (and optional headers). */
async function failing(t, status, headers = {}) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      res.writeHead(status, { 'content-type': 'text/html', ...headers });
      res.end('<html><body>Internal Server Error at /var/task/index.js:42</body></html>');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  return { url: `http://127.0.0.1:${srv.address().port}/public/x`, hits };
}

async function configured(t) {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone('fay', 'feat/AIR-5-f');
  const configDir = tmpDir('airspace-fo-');
  const r = await initClone(repo, { url, configDir });
  assert.equal(r.code, 0, r.err);
  editLines(repo, 'src/engine.c', 5, 5, ['int changed = 5;']);
  return { repo, env: { AIRSPACE_CONFIG_DIR: configDir, AIRSPACE_KIND: 'agent', AIRSPACE_SYNC_INTERVAL_MS: '0' } };
}

for (const [status, headers] of [[500, {}], [502, {}], [503, {}], [429, { 'retry-after': '120' }]]) {
  test(`server answers ${status}: hooks exit 0 fast, sync reports a clean error`, { skip }, async (t) => {
    const { repo, env: base } = await configured(t);
    const bad = await failing(t, status, headers);
    const env = { ...base, AIRSPACE_SERVER: bad.url, AIRSPACE_PRE_PUSH_BUDGET_MS: '1500' };
    const head = sh(repo, ['rev-parse', 'HEAD']);

    let t0 = Date.now();
    const push = await cli(['hook-git', 'pre-push', 'origin', 'x'], { cwd: repo, env, stdin: `HEAD ${head} refs/heads/feat/AIR-5-f ${Z}\n` });
    assert.equal(push.code, 0, 'pre-push never fails the push');
    assert.ok(Date.now() - t0 < 2500, `pre-push took ${Date.now() - t0} ms`);
    assert.ok(bad.hits.length >= 1 && bad.hits.length <= 2, `pre-push made ${bad.hits.length} request(s): no retry loop`);

    // Background sync (what post-commit / post-edit spawn, detached): one retry per request at
    // most, Retry-After capped at 5 s (D33), so bounded even for "retry-after: 120".
    t0 = Date.now();
    const before = bad.hits.length;
    const quiet = await cli(['sync', '--force', '--quiet'], { cwd: repo, env });
    assert.equal(quiet.code, 0);
    assert.equal(quiet.out, '');
    const requests = bad.hits.length - before;
    assert.ok(requests <= 4, `${requests} requests`);
    assert.ok(Date.now() - t0 < requests * 5000 + 2000, `quiet sync took ${Date.now() - t0} ms for ${requests} requests`);

    const loud = await cli(['sync', '--force'], { cwd: repo, env });
    assert.equal(loud.code, 1);
    assert.match(loud.err, new RegExp(`→ ${status}`));
    assert.ok(!/\n\s+at /.test(loud.err), 'no stack trace');
  });
}
