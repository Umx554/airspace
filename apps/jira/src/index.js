// index.js — Forge entry points for App 1 (manifest.yml `function` handlers).
//   api       — web trigger `airspace-api` (CLI ↔ app, App 2 → /clear)
//   scheduled — scheduledTrigger: expiry, 7-day purge, re-evaluation (P3.7)
//   mcpEcho   — placeholder rovo:mcp tool so the MCP exposure set up in spike 0.4 survives
//               until Phase 4 adds the real tools (D41)
import { kvs } from '@forge/kvs';
import { forgeExec, migrateForge } from './sql.js';
import { createStore } from './store.js';
import { createAuth } from './auth.js';
import { createService } from './service.js';
import { createRouter } from './api.js';
import { createRequestJira } from './jiraClient.js';
import { loadJiraModules } from './jiraSync.js';

let ctx = null;
function context() {
  if (ctx) return ctx;
  const store = createStore(forgeExec());
  const auth = createAuth({ kvs, store });
  const service = createService({
    store,
    auth,
    env: process.env,
    jiraModules: loadJiraModules,
    requestJira: createRequestJira(),
  });
  ctx = { store, auth, service, router: createRouter({ service, auth, env: process.env }) };
  return ctx;
}

export async function api(req) {
  try {
    await migrateForge();
  } catch (e) {
    console.error('migration failed', e?.code ?? '', e?.message ?? e);
    return { statusCode: 503, headers: { 'Content-Type': ['application/json'], 'Retry-After': ['2'] }, body: '{"error":"unavailable"}' };
  }
  return context().router(req);
}

export async function scheduled() {
  await migrateForge();
  const r = await context().service.scheduled();
  console.log(JSON.stringify({ scheduled: { ...r, evaluated: r.evaluated.length } }));
  return r;
}

export async function mcpEcho(payload) {
  return { echoed: String(payload?.message ?? ''), app: 'airspace' };
}
