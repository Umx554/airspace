// index.js — Forge entry points for App 1 (manifest.yml `function` handlers).
//   api       — web trigger `airspace-api` (CLI ↔ app, App 2 → /clear)
//   scheduled — scheduledTrigger: expiry, 7-day purge, re-evaluation (P3.7)
//   mcp*      — rovo:mcp tools airspace-declare/brief/check/clearance/report (§9.2, D46)
//   ui        — @forge/resolver for the UI Kit project page, issue panel, admin page (P5, docs/UI_CONTRACT.md)
import { kvs } from '@forge/kvs';
import { forgeExec, migrateForge } from './sql.js';
import { createStore } from './store.js';
import { createAuth } from './auth.js';
import { createService } from './service.js';
import { createRouter } from './api.js';
import { createRequestJira } from './jiraClient.js';
import { loadJiraModules } from './jiraSync.js';
import { createMcpTools } from './mcp.js';
import { createSettings } from './settings.js';
import { createUiHandlers, RESOLVER_NAMES } from './ui/resolvers.js';

let ctx = null;
const context_ = () => context();
function context() {
  if (ctx) return ctx;
  const store = createStore(forgeExec());
  const auth = createAuth({ kvs, store });
  const settings = createSettings({ kvs, env: process.env });
  const requestJira = createRequestJira();
  const service = createService({
    store,
    auth,
    env: process.env,
    jiraModules: loadJiraModules,
    requestJira,
    getSettings: () => settings.get(),
  });
  const tools = createMcpTools({ service, store });
  const uiHandlers = createUiHandlers({ service, store, settings, isAdmin: isJiraAdmin, displayName: displayNameVia(requestJira) });
  ctx = { store, auth, service, tools, uiHandlers, router: createRouter({ service, auth, env: process.env, tools }) };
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

/** Jira global ADMINISTER for the user calling the resolver (asUser). */
async function isJiraAdmin() {
  const api = await import('@forge/api');
  const res = await api.asUser().requestJira(api.route`/rest/api/3/mypermissions?permissions=ADMINISTER`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) return false;
  const body = await res.json().catch(() => null);
  return body?.permissions?.ADMINISTER?.havePermission === true;
}

function displayNameVia(requestJira) {
  return async (accountId) => {
    const res = await requestJira(`/rest/api/3/user?accountId=${encodeURIComponent(accountId)}`);
    if (!res.ok) return null;
    const u = await res.json().catch(() => null);
    return u?.displayName ?? null;
  };
}

let uiDefs = null;
async function uiDefinitions() {
  if (uiDefs) return uiDefs;
  // @forge/resolver is CommonJS with exports.default: under ESM import() the class is mod.default.default.
  const mod = await import('@forge/resolver');
  const Resolver = mod.default?.default ?? mod.default;
  const resolver = new Resolver();
  for (const name of RESOLVER_NAMES) {
    resolver.define(name, async ({ payload, context }) => {
      try {
        await migrateForge();
      } catch (e) {
        console.error('migration failed', e?.code ?? '', e?.message ?? e);
        return { ok: false, error: 'Airspace is starting up; try again in a few seconds' };
      }
      return context_().uiHandlers[name](payload ?? {}, { accountId: context?.accountId ?? null });
    });
  }
  uiDefs = resolver.getDefinitions();
  return uiDefs;
}

/** UI Kit resolver (manifest function `ui`). */
export const ui = async (...args) => (await uiDefinitions())(...args);
