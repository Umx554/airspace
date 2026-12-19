import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIGRATIONS, TABLES } from '../src/schema.js';
import { migrateWith, isDupKey, bindValue } from '../src/sql.js';
import { createAuth, sha256, newToken, bearerOf, safeEqual, adminOk, TOKEN_PREFIX } from '../src/auth.js';
import { createStore } from '../src/store.js';
import { header, queryOf, respond } from '../src/api.js';
import { createRequestJira } from '../src/jiraClient.js';
import { projectKeyFor } from '../src/jiraSync.js';
import { sanitizeHunk, normBranch, normRepoId } from '../src/service.js';
import { sqliteExec, fakeKvs, makeApp } from './helpers.js';

test('schema: every table from ARCHITECTURE §8, no FKs, no AUTO_INCREMENT, idempotent DDL', async () => {
  const ddl = MIGRATIONS.map(([, q]) => q).join('\n');
  assert.doesNotMatch(ddl, /AUTO_INCREMENT|FOREIGN KEY|REFERENCES/i);
  for (const [, q] of MIGRATIONS) assert.match(q, /IF NOT EXISTS/);
  assert.equal(new Set(MIGRATIONS.map(([n]) => n)).size, MIGRATIONS.length, 'unique migration names');
  const exec = sqliteExec();
  await migrateWith(exec);
  await migrateWith(exec); // re-run is a no-op
  const rows = await exec("SELECT name FROM sqlite_master WHERE type = 'table'");
  const names = rows.map((r) => r.name);
  for (const t of TABLES) assert.ok(names.includes(t), `table ${t}`);
  for (const t of ['repos', 'clients', 'sessions', 'hunks', 'overlaps', 'decisions', 'clearances', 'radar_ver']) assert.ok(TABLES.includes(t));
});

test('sql helpers: duplicate-key detection and boolean binding', () => {
  assert.equal(isDupKey({ code: 'SQL_EXECUTION_ERROR', context: { debug: { errno: 1062 } } }), true);
  assert.equal(isDupKey({ code: 'SQL_EXECUTION_ERROR', context: { debug: { errno: 1064 } } }), false);
  assert.equal(isDupKey(null), false);
  assert.equal(bindValue(true), 1);
  assert.equal(bindValue(false), 0);
  assert.equal(bindValue(undefined), null);
  assert.equal(bindValue('x'), 'x');
});

test('auth: tokens are as_ + 32 bytes, stored only as SHA-256 hashes, revocable', async () => {
  const exec = sqliteExec();
  await migrateWith(exec);
  const store = createStore(exec);
  const kvs = fakeKvs();
  const auth = createAuth({ kvs, store });
  const t = newToken();
  assert.ok(t.startsWith(TOKEN_PREFIX));
  assert.equal(Buffer.from(t.slice(3), 'base64url').length, 32);

  const r = await auth.issue({ label: 'alice', repoId: 'github.com/o/r', accountId: 'acc-1', now: 5 });
  assert.equal(r.hash, sha256(r.token));
  // Plaintext token appears nowhere in storage.
  assert.ok(![...kvs.map.keys()].some((k) => k.includes(r.token)));
  assert.ok(!JSON.stringify([...kvs.map.values()]).includes(r.token));
  const rows = await exec('SELECT * FROM clients');
  assert.ok(!JSON.stringify(rows).includes(r.token));
  assert.equal(rows[0].token_hash, r.hash);
  assert.ok(kvs.map.has(`tok:${r.hash}`));

  const who = await auth.verify(`Bearer ${r.token}`);
  assert.equal(who.label, 'alice');
  assert.equal(who.repoId, 'github.com/o/r');
  assert.equal(await auth.isLive(r.hash), true);
  assert.equal(await auth.verify(`Basic ${r.token}`), null);
  assert.equal(await auth.verify('Bearer short'), null);
  assert.equal(await auth.verify(undefined), null);
  assert.equal(await auth.verify(`Bearer ${newToken()}`), null);

  assert.deepEqual((await store.listClients('github.com/o/r')).map((c) => c.hash), [r.hash]);
  assert.equal((await store.listClients()).length, 1);
  assert.equal(await auth.revoke({ token: r.token }), r.hash);
  assert.equal(await auth.verify(`Bearer ${r.token}`), null);
  assert.equal(await auth.isLive(r.hash), false);
  assert.equal((await store.listClients()).length, 0);
  assert.equal(await auth.revoke({ hash: 'nothex' }), null);
  assert.equal(await auth.revoke({}), null);
  assert.equal(await auth.isLive(null), false);
});

test('auth helpers: bearer parsing and constant-time compare', () => {
  assert.equal(bearerOf('Bearer abcdefghijklmnopqrstu'), 'abcdefghijklmnopqrstu');
  assert.equal(bearerOf('  Bearer   abcdefghijklmnopqrstu  '), 'abcdefghijklmnopqrstu');
  assert.equal(bearerOf('Bearer has spaces in it ok?'), null);
  assert.equal(bearerOf(null), null);
  assert.equal(safeEqual('a', 'a'), true);
  assert.equal(safeEqual('a', 'b'), false);
  assert.equal(safeEqual('', ''), false);
  assert.equal(safeEqual(undefined, 'x'), false);
  assert.equal(adminOk('s', 's'), true);
  assert.equal(adminOk('s', undefined), false);
  assert.equal(adminOk(undefined, undefined), false);
});

test('api helpers: headers are case-insensitive, query takes first value, responses are dynamic-trigger shaped', () => {
  const req = { headers: { authorization: ['Bearer x'], 'X-Admin-Secret': 's' }, queryParameters: { a: ['1', '2'], b: 'z' } };
  assert.equal(header(req, 'Authorization'), 'Bearer x');
  assert.equal(header(req, 'x-admin-secret'), 's');
  assert.equal(header(req, 'missing'), undefined);
  assert.deepEqual(queryOf(req), { a: '1', b: 'z' });
  const r = respond(200, { ok: true }, { 'X-T': ['1'] });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.headers['Content-Type'], ['application/json']);
  assert.deepEqual(r.headers['X-T'], ['1']);
  assert.equal(r.body, '{"ok":true}');
});

test('sanitizeHunk keeps metadata only and rejects source lines / bad hashes', () => {
  const ok = sanitizeHunk({ path: 'a.js', oldStart: '3', oldLen: 2, newStart: 3, newLen: 4, fp: 'abcdef0123456789', ids: ['0123456789abcdef'], ws: false, rename: true });
  assert.deepEqual(ok, { path: 'a.js', oldStart: 3, oldLen: 2, newStart: 3, newLen: 4, fp: 'abcdef0123456789', ids: ['0123456789abcdef'], rename: true });
  assert.equal(sanitizeHunk({ path: 'a.js', oldStart: 1, oldLen: 1, added: ['secret()'] }), null);
  assert.equal(sanitizeHunk({ path: 'a.js', oldStart: 1, ids: ['notahash'] }), null);
  assert.equal(sanitizeHunk({ path: 'a.js', oldStart: 1, ids: 'x' }), null);
  assert.equal(sanitizeHunk({ path: 'a.js', oldStart: 1, fp: 'ZZ' }), null);
  assert.equal(sanitizeHunk({ path: 'x'.repeat(513), oldStart: 1 }), null);
  assert.equal(sanitizeHunk({ path: '', oldStart: 1 }), null);
  assert.equal(sanitizeHunk(null), null);
  const neg = sanitizeHunk({ path: 'b', oldStart: -4, oldLen: 'x', oldPath: 5 });
  assert.equal(neg.oldStart, 0);
  assert.equal(neg.oldLen, 0);
  assert.equal(neg.oldPath, undefined);
  assert.deepEqual(neg.ids, []);
});

test('normalisation: repo ids lowercase, branch refs stripped', () => {
  assert.equal(normRepoId(' GitHub.com/O/R '), 'github.com/o/r');
  assert.equal(normRepoId(5), 5);
  assert.equal(normBranch('refs/heads/feat/x'), 'feat/x');
  assert.equal(normBranch('origin/feat/x'), 'feat/x');
  assert.equal(normBranch('refs/remotes/upstream/feat'), 'feat');
  assert.equal(normBranch('feat'), 'feat');
  assert.equal(normBranch(null), null);
});

test('projectKeyFor: repo setting → env → session issue keys → AIR', () => {
  assert.equal(projectKeyFor({ projectKey: 'ZED' }, [], { AIRSPACE_PROJECT: 'ENV' }), 'ZED');
  assert.equal(projectKeyFor({}, [], { AIRSPACE_PROJECT: 'ENV' }), 'ENV');
  assert.equal(projectKeyFor(null, [{ issueKey: 'nope' }, { issueKey: 'KAN-4' }], {}), 'KAN');
  assert.equal(projectKeyFor(null, [], {}), 'AIR');
});

test('requestJira wrapper: asApp + trusted route, JSON bodies, rejects relative paths', async () => {
  const calls = [];
  const fakeApi = {
    assumeTrustedRoute: (p) => ({ route: p }),
    default: { asApp: () => ({ requestJira: async (route, opts) => (calls.push({ route, opts }), { status: 201, ok: true }) }) },
  };
  const rj = createRequestJira({ load: async () => fakeApi });
  const res = await rj('/rest/api/3/issue', { method: 'POST', body: { a: 1 } });
  assert.equal(res.status, 201);
  assert.deepEqual(calls[0].route, { route: '/rest/api/3/issue' });
  assert.equal(calls[0].opts.body, '{"a":1}');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
  await rj('/rest/api/3/myself');
  assert.equal(calls[1].opts.body, undefined);
  await rj('/x', { body: 'raw', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(calls[2].opts.body, 'raw');
  assert.equal(calls[2].opts.headers['Content-Type'], 'text/plain');
  await assert.rejects(rj('rest/api'), /bad path/);
});

test('router: 401 with WWW-Authenticate, admin 403, unknown routes, bad JSON, size limit, internal errors', async () => {
  const app = await makeApp();
  let r = await app.call('GET', '/radar', { query: { repo: 'r' } });
  assert.equal(r.status, 401);
  assert.deepEqual(r.body, { error: 'unauthorized' });
  assert.deepEqual(r.headers['WWW-Authenticate'], ['Bearer']);
  r = await app.call('POST', '/admin/tokens', { body: {} });
  assert.equal(r.status, 403);
  r = await app.call('POST', '/admin/tokens', { body: {}, headers: { 'X-Admin-Secret': ['wrong'] } });
  assert.equal(r.status, 403);
  r = await app.call('POST', '/admin/nope', { body: {}, headers: { 'X-Admin-Secret': [app.env.ADMIN_SECRET] } });
  assert.deepEqual([r.status, r.body], [404, { error: 'no_route' }]);

  const token = await app.issue();
  assert.match(token, /^as_/);
  r = await app.call('GET', '/nope', { token });
  assert.deepEqual([r.status, r.body], [404, { error: 'no_route' }]);
  r = await app.call('POST', '/ingest', { token, body: '{not json' });
  assert.equal(r.status, 400);
  r = await app.call('POST', '/ingest', { token, body: 'x'.repeat(2 * 1024 * 1024 + 1) });
  assert.equal(r.status, 413);
  assert.equal(r.body.error, 'too_large');
  // Trailing slash and an inline query string still route.
  r = await app.call('GET', '/radar/?repo=r', { token, query: { repo: 'r' } });
  assert.equal(r.status, 200);

  app.service.radar = async () => {
    throw new Error('boom');
  };
  const { createRouter } = await import('../src/api.js');
  const router = createRouter({ service: app.service, auth: app.auth, env: app.env });
  const res = await router({ method: 'GET', userPath: '/radar', headers: { authorization: [`Bearer ${token}`] }, queryParameters: { repo: ['r'] }, body: '' });
  assert.equal(res.statusCode, 500);
  assert.equal(res.body, '{"error":"internal"}');

  // Admin list + revoke via routes.
  const adm = { 'X-Admin-Secret': [app.env.ADMIN_SECRET] };
  r = await app.call('GET', '/admin/tokens', { headers: adm });
  assert.equal(r.body.clients.length, 1);
  assert.ok(!JSON.stringify(r.body).includes(token));
  r = await app.call('POST', '/admin/revoke', { headers: adm, body: { token } });
  assert.equal(r.status, 200);
  r = await app.call('POST', '/admin/revoke', { headers: adm, body: {} });
  assert.equal(r.status, 400);
  r = await app.call('GET', '/radar', { token, query: { repo: 'r' } });
  assert.equal(r.status, 401);
});
