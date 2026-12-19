// Test helpers: the app's real SQL runs on in-memory SQLite (node:sqlite) through a tiny
// MySQL → SQLite translation of the only non-portable syntax we use (ON DUPLICATE KEY UPDATE).
import { DatabaseSync } from 'node:sqlite';
import { createStore } from '../src/store.js';
import { createAuth } from '../src/auth.js';
import { createService } from '../src/service.js';
import { createRouter } from '../src/api.js';
import { migrateWith, bindValue } from '../src/sql.js';
import { createMcpTools } from '../src/mcp.js';

export function toSqlite(q) {
  return q
    .replace(/ON DUPLICATE KEY UPDATE/g, 'ON CONFLICT DO UPDATE SET')
    .replace(/VALUES\((\w+)\)/g, 'excluded.$1');
}

export function sqliteExec({ log } = {}) {
  const db = new DatabaseSync(':memory:');
  const exec = async (query, params = []) => {
    log?.push({ query, params });
    const q = toSqlite(query);
    const stmt = db.prepare(q);
    const bound = params.map(bindValue);
    if (/^\s*(SELECT)/i.test(q)) return stmt.all(...bound).map((r) => ({ ...r }));
    if (/^\s*(CREATE|ALTER|DROP)/i.test(q)) {
      db.exec(q);
      return { affectedRows: 0 };
    }
    const r = stmt.run(...bound);
    return { affectedRows: Number(r.changes) };
  };
  exec.db = db;
  return exec;
}

export function fakeKvs() {
  const m = new Map();
  return {
    map: m,
    get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : undefined),
    set: async (k, v) => void m.set(k, structuredClone(v)),
    delete: async (k) => void m.delete(k),
  };
}

/** A whole app instance on SQLite + fake KVS with a controllable clock. */
export async function makeApp({ now = 1_800_000_000_000, env = {}, jiraModules, requestJira, log } = {}) {
  const exec = sqliteExec({ log });
  await migrateWith(exec);
  const store = createStore(exec);
  const kvs = fakeKvs();
  const auth = createAuth({ kvs, store });
  const clock = { t: now };
  let saltN = 0;
  const fullEnv = { ADMIN_SECRET: 'admin-secret-xyz', CLEAR_SECRET: 'clear-secret-abcdefghijklmnopqrstuvwxyz', ...env };
  const service = createService({
    store,
    auth,
    clock: () => clock.t,
    env: fullEnv,
    jiraModules: jiraModules ?? (async () => null),
    requestJira: requestJira ?? null,
    newSalt: () => `salt${++saltN}`.padEnd(32, '0'),
  });
  const tools = createMcpTools({ service, store });
  const router = createRouter({ service, auth, env: fullEnv, tools });
  const call = async (method, path, { body, token, headers = {}, query } = {}) => {
    const h = { ...headers };
    if (token) h.Authorization = [`Bearer ${token}`];
    const qp = {};
    for (const [k, v] of Object.entries(query ?? {})) qp[k] = [String(v)];
    const res = await router({
      method,
      userPath: path,
      headers: h,
      queryParameters: qp,
      body: body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.statusCode, headers: res.headers, body: res.body ? JSON.parse(res.body) : null };
  };
  const issue = async (extra = {}) => {
    const r = await call('POST', '/admin/tokens', { body: { label: 'test', ...extra }, headers: { 'x-admin-secret': [fullEnv.ADMIN_SECRET] } });
    return r.body.token;
  };
  return { exec, store, kvs, auth, service, tools, router, clock, env: fullEnv, call, issue };
}

export const sha = (c) => c.repeat(40).slice(0, 40);

export function sessionBody(id, { branch = `feat-${id}`, issueKey = null, kind = 'agent', headSha = sha('a'), dirty = false, baseSha = sha('b') } = {}) {
  return { id, kind, label: `${id}-label`, issueKey, intent: `intent of ${id}`, branch, baseBranch: 'main', baseSha, headSha, dirty, startedAt: 1 };
}

export const hunk = (path, oldStart, oldLen, extra = {}) => ({
  path,
  oldStart,
  oldLen,
  newStart: oldStart,
  newLen: oldLen,
  fp: (path.length.toString(16) + oldStart.toString(16) + oldLen.toString(16)).padEnd(16, '0').slice(0, 16),
  ids: [],
  ...extra,
});
