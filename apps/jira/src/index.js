// index.js — Forge entry points for App 1 (manifest.yml `function` handlers).
//   api       — web trigger `airspace-api` (CLI ↔ app, App 2 → /clear)
//   scheduled — scheduledTrigger: expiry, 7-day purge, re-evaluation (P3.7)
//   mcp*      — rovo:mcp tools airspace-declare/brief/check/clearance/report (§9.2, D46)
import { kvs } from '@forge/kvs';
import { forgeExec, migrateForge } from './sql.js';
import { createStore } from './store.js';
import { createAuth } from './auth.js';
import { createService } from './service.js';
import { createRouter } from './api.js';
import { createRequestJira } from './jiraClient.js';
import { loadJiraModules } from './jiraSync.js';
import { createMcpTools } from './mcp.js';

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
  const tools = createMcpTools({ service, store });
  ctx = { store, auth, service, tools, router: createRouter({ service, auth, env: process.env, tools }) };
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

async function tool(name, payload, invocation) {
  try {
    await migrateForge();
  } catch (e) {
    console.error('migration failed', e?.code ?? '', e?.message ?? e);
    return '{"error":"unavailable, retry in a few seconds"}';
  }
  return context().tools[name](payload, invocation);
}

export const mcpDeclare = (payload, invocation) => tool('airspace-declare', payload, invocation);
export const mcpBrief = (payload, invocation) => tool('airspace-brief', payload, invocation);
export const mcpCheck = (payload, invocation) => tool('airspace-check', payload, invocation);
export const mcpClearance = (payload, invocation) => tool('airspace-clearance', payload, invocation);
export const mcpReport = (payload, invocation) => tool('airspace-report', payload, invocation);
