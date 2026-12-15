// Local harness: runs the real handler with @forge/kvs mocked by an in-memory Map.
// node --test --experimental-test-module-mocks test/
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const store = new Map();
mock.module('@forge/kvs', {
  exports: {
    kvs: {
      get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
      set: async (k, v) => void store.set(k, structuredClone(v)),
      delete: async (k) => void store.delete(k),
    },
  },
});
process.env.ADMIN_SECRET = 'test-admin-secret-' + Math.random().toString(36).slice(2);
const { handler } = await import('../src/index.js');

// Shape mirrors the documented WebTriggerRequest: headers are name -> string[].
const req = (method, userPath, headers = {}, body = '') => ({
  method, userPath, path: `/public/XYZ${userPath}`, queryParameters: {},
  headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])),
  body,
});
const admin = { 'X-Admin-Secret': process.env.ADMIN_SECRET };

test('401 without / with bad bearer', async () => {
  for (const h of [{}, { Authorization: 'Basic abc' }, { authorization: 'Bearer as_' + 'x'.repeat(43) }]) {
    const r = await handler(req('POST', '/echo', h, '{}'));
    assert.equal(r.statusCode, 401);
    assert.deepEqual(r.headers['WWW-Authenticate'], ['Bearer']);
  }
});

test('admin routes need the admin secret', async () => {
  assert.equal((await handler(req('POST', '/admin/issue', {}, '{}'))).statusCode, 403);
  assert.equal((await handler(req('POST', '/admin/issue', { 'x-admin-secret': 'nope' }, '{}'))).statusCode, 403);
});

test('issue -> echo 200 -> hash-only storage -> revoke -> 401', async () => {
  const iss = await handler(req('POST', '/admin/issue', admin, '{"label":"cli-test"}'));
  assert.equal(iss.statusCode, 201);
  const { token, hash } = JSON.parse(iss.body);
  assert.equal(hash, createHash('sha256').update(token).digest('hex'));
  // Only the hash is persisted; plaintext never appears in storage.
  assert.deepEqual([...store.keys()], [`tok:${hash}`]);
  assert.ok(!JSON.stringify([...store]).includes(token));

  const payload = { session: 's1', hunks: { upsert: [{ p: 'a.js', s: 1, l: 2 }], remove: [] }, headSha: 'abc' };
  const ok = await handler(req('POST', '/echo', { authorization: `Bearer ${token}` }, JSON.stringify(payload)));
  assert.equal(ok.statusCode, 200);
  const out = JSON.parse(ok.body);
  assert.equal(out.client, 'cli-test');
  assert.deepEqual(out.echo, payload);

  const rev = await handler(req('POST', '/admin/revoke', admin, JSON.stringify({ token })));
  assert.equal(rev.statusCode, 200);
  assert.equal((await handler(req('POST', '/echo', { Authorization: `Bearer ${token}` }, '{}'))).statusCode, 401);
});

test('~200 KB ingest-like body', async () => {
  const { token } = JSON.parse((await handler(req('POST', '/admin/issue', admin, '{}'))).body);
  const upsert = [];
  while (upsert.length < 2400) {
    upsert.push({ path: `packages/engine/src/file${upsert.length}.js`, start: upsert.length, len: 12, fp: 'f'.repeat(16) });
  }
  const body = JSON.stringify({ session: 's', hunks: { upsert, remove: [] }, headSha: 'a'.repeat(40) });
  const t0 = performance.now();
  const r = await handler(req('POST', '/echo', { Authorization: `Bearer ${token}` }, body));
  const ms = performance.now() - t0;
  assert.equal(r.statusCode, 200);
  const out = JSON.parse(r.body);
  assert.equal(out.receivedBytes, Buffer.byteLength(body));
  assert.equal(out.echo.hunks.upsert.length, upsert.length);
  console.log(`200KB: body=${body.length}B response=${r.body.length}B handler=${ms.toFixed(1)}ms`);
});

test('400 on invalid json, 404 on unknown route', async () => {
  const { token } = JSON.parse((await handler(req('POST', '/admin/issue', admin, '{}'))).body);
  const auth = { Authorization: `Bearer ${token}` };
  assert.equal((await handler(req('POST', '/echo', auth, '{nope'))).statusCode, 400);
  assert.equal((await handler(req('POST', '/nope', auth, '{}'))).statusCode, 404);
});
