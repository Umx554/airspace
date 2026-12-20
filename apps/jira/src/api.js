// api.js — the web trigger router (ARCHITECTURE §9.1, wire contract D33/D41).
//
// Request: {method, userPath, queryParameters:{k:[v]}, headers:{name:[v]}, body:string}.
// Response: {statusCode, headers:{Name:[v]}, body:string} (dynamic web trigger, spike 0.3).
//
// Routes                         Auth
//   POST /ingest                 client bearer token
//   GET  /radar?repo=&since=     client bearer token
//   POST /heartbeat              client bearer token
//   POST /clear                  client bearer token, or CLEAR_SECRET (App 2)
//   POST /merged                 client bearer token, or CLEAR_SECRET (App 2 on-merge)
//   POST /admin/tokens           X-Admin-Secret  → issue {token} (shown once)
//   GET  /admin/tokens           X-Admin-Secret  → list (hashes only)
//   POST /admin/revoke           X-Admin-Secret  {token}|{hash}
//   POST /admin/decide           X-Admin-Secret  {decisionId, choice, note?}
//   POST /admin/scheduled        X-Admin-Secret  run the scheduled job now
//   GET  /admin/issue?key=       X-Admin-Secret  issue summary/status/labels/links (live checks)
//   POST /admin/work-issue       X-Admin-Secret  {summary, projectKey?} → create a Task (demo setup)
//   POST /admin/mcp              X-Admin-Secret  {tool, accountId, inputs} → run an MCP tool handler
//                                                 as that account (live checks of the deployed tools)

import { HttpError, DEFAULTS } from './service.js';
import { adminOk, bearerOf, safeEqual } from './auth.js';

const JSON_HEADERS = { 'Content-Type': ['application/json'], 'Cache-Control': ['no-store'] };

export const respond = (statusCode, obj, extra = {}) => ({
  statusCode,
  headers: { ...JSON_HEADERS, ...extra },
  body: JSON.stringify(obj),
});

/** Case-insensitive header lookup; values arrive as string[]. */
export function header(req, name) {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(req?.headers ?? {})) {
    if (k.toLowerCase() === want) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

/** Query parameters as single strings (first value). */
export function queryOf(req) {
  const out = {};
  for (const [k, v] of Object.entries(req?.queryParameters ?? {})) out[k] = Array.isArray(v) ? v[0] : v;
  return out;
}

function routeOf(req) {
  let p = String(req?.userPath ?? req?.path ?? '/');
  const q = p.indexOf('?');
  if (q >= 0) p = p.slice(0, q);
  p = p.replace(/\/+$/, '') || '/';
  return p;
}

const unauthorized = () => respond(401, { error: 'unauthorized' }, { 'WWW-Authenticate': ['Bearer'] });

/**
 * @param {{service:object, auth:object, env?:object, tools?:object}} deps  tools = createMcpTools()
 * @returns {(req:object) => Promise<object>}
 */
export function createRouter({ service, auth, env = {}, tools = null }) {
  const clientRoutes = {
    'POST /ingest': (c, body) => service.ingest(c, body),
    'GET /radar': (c, _b, q) => service.radar(c, q),
    'POST /heartbeat': (c, body) => service.heartbeat(c, body),
    'POST /clear': (c, body) => service.clear(c, body),
    'POST /merged': (c, body) => service.merged(c, body),
  };
  const appRoutes = new Set(['POST /clear', 'POST /merged']); // also open to App 2's shared secret
  const adminRoutes = {
    'POST /admin/tokens': (body) => service.issueToken(body).then((r) => [201, r]),
    'GET /admin/tokens': (_b, q) => service.listTokens(q).then((r) => [200, { clients: r }]),
    'POST /admin/revoke': (body) => service.revokeToken(body).then((r) => [200, r]),
    'POST /admin/decide': (body) => service.decide(body).then((r) => [200, r]),
    'POST /admin/scheduled': () => service.scheduled().then((r) => [200, r]),
    'POST /admin/work-issue': (body) => service.createWorkIssue(body).then((r) => [201, r]),
    'GET /admin/issue': (_b, q) => service.readIssue(q).then((r) => [200, r]),
    'POST /admin/mcp': async (body) => {
      const fn = tools && typeof body?.tool === 'string' && Object.hasOwn(tools, body.tool) ? tools[body.tool] : null;
      if (!fn) return [404, { error: 'unknown tool' }];
      if (typeof body.accountId !== 'string' || !body.accountId) return [400, { error: 'accountId required' }];
      const out = await fn({ ...(body.inputs ?? {}), context: { cloudId: 'admin', moduleKey: body.tool } }, { principal: { accountId: body.accountId } });
      return [200, { tool: body.tool, out }];
    },
  };

  return async function handle(req) {
    const t0 = Date.now();
    const method = String(req?.method ?? 'GET').toUpperCase();
    const key = `${method} ${routeOf(req)}`;
    try {
      const raw = typeof req?.body === 'string' ? req.body : req?.body == null ? '' : JSON.stringify(req.body);
      if (Buffer.byteLength(raw, 'utf8') > DEFAULTS.maxBodyBytes) {
        return respond(413, { error: 'too_large', maxBytes: DEFAULTS.maxBodyBytes, maxHunks: DEFAULTS.maxHunks });
      }
      let body = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          return respond(400, { error: 'invalid JSON' });
        }
      }
      const query = queryOf(req);

      if (key.startsWith(`${method} /admin/`)) {
        const fn = adminRoutes[key];
        if (!adminOk(header(req, 'x-admin-secret'), env.ADMIN_SECRET)) return respond(403, { error: 'forbidden' });
        if (!fn) return respond(404, { error: 'no_route' });
        const [status, out] = await fn(body, query);
        return respond(status, out);
      }

      const fn = clientRoutes[key];
      let client = null;
      const bearer = bearerOf(header(req, 'authorization'));
      if (appRoutes.has(key) && bearer && env.CLEAR_SECRET && safeEqual(bearer, String(env.CLEAR_SECRET).trim())) {
        client = { app: true, label: 'app2', repoId: null };
      } else {
        client = await auth.verify(header(req, 'authorization'));
      }
      if (!client) return unauthorized();
      if (!fn) return respond(404, { error: 'no_route' });
      const out = await fn(client, body, query);
      console.log(JSON.stringify({ route: key, status: 200, ms: Date.now() - t0 }));
      return respond(200, out);
    } catch (e) {
      if (e instanceof HttpError) {
        console.log(JSON.stringify({ route: key, status: e.status, ms: Date.now() - t0 }));
        return respond(e.status, e.body);
      }
      console.error('handler error', key, e?.code ?? '', e?.message ?? e, e?.context?.debug?.message ?? '');
      return respond(500, { error: 'internal' });
    }
  };
}
