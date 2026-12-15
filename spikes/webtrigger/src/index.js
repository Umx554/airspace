// Airspace spike 0.3: Forge web trigger with bearer-token auth.
// Routes (userPath = segments after the web trigger id):
//   POST /echo          Bearer <token>             -> 200 echo of JSON body
//   POST /admin/issue   X-Admin-Secret: <secret>   -> 201 {token, hash} (token shown once)
//   POST /admin/revoke  X-Admin-Secret: <secret>   -> 200 {revoked} body {token} or {hash}
// Tokens are stored only as SHA-256 hashes: kvs key "tok:<hex sha256>".
import { kvs } from '@forge/kvs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const json = (statusCode, obj, extra = {}) => ({
  statusCode,
  headers: { 'Content-Type': ['application/json'], ...extra },
  body: JSON.stringify(obj),
});

// Header names arrive as given by the client / proxy; match case-insensitively.
const header = (req, name) => {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (k.toLowerCase() === want) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
};

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

const adminOk = (req) => {
  const secret = process.env.ADMIN_SECRET;
  const given = header(req, 'x-admin-secret');
  return Boolean(secret && given && safeEqual(given, secret));
};

const bearer = async (req) => {
  const auth = header(req, 'authorization') || '';
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(auth.trim());
  if (!m) return null;
  const hash = sha256(m[1]);
  const rec = await kvs.get(`tok:${hash}`);
  return rec ? { hash, ...rec } : null;
};

const parseBody = (req) => {
  if (!req.body) return {};
  try {
    return JSON.parse(req.body);
  } catch {
    return undefined;
  }
};

export const handler = async (req) => {
  const t0 = Date.now();
  const path = req.userPath || '/';
  const method = (req.method || 'GET').toUpperCase();

  try {
    if (path.startsWith('/admin/')) {
      if (!adminOk(req)) return json(403, { error: 'forbidden' });
      const body = parseBody(req);
      if (body === undefined) return json(400, { error: 'invalid json' });

      if (method === 'POST' && path === '/admin/issue') {
        const token = `as_${randomBytes(32).toString('base64url')}`;
        const hash = sha256(token);
        await kvs.set(`tok:${hash}`, {
          label: String(body.label || 'spike').slice(0, 64),
          createdAt: new Date().toISOString(),
        });
        return json(201, { token, hash });
      }
      if (method === 'POST' && path === '/admin/revoke') {
        const hash = body.hash || (body.token ? sha256(body.token) : null);
        if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return json(400, { error: 'token or hash required' });
        await kvs.delete(`tok:${hash}`);
        return json(200, { revoked: hash });
      }
      return json(404, { error: 'not found' });
    }

    const who = await bearer(req);
    if (!who) {
      return json(401, { error: 'unauthorized' }, { 'WWW-Authenticate': ['Bearer'] });
    }

    if (method === 'POST' && path === '/echo') {
      const body = parseBody(req);
      if (body === undefined) return json(400, { error: 'invalid json' });
      return json(200, {
        ok: true,
        client: who.label,
        receivedBytes: Buffer.byteLength(req.body || '', 'utf8'),
        handlerMs: Date.now() - t0,
        echo: body,
      });
    }
    if (method === 'GET' && path === '/ping') {
      return json(200, {
        ok: true,
        client: who.label,
        handlerMs: Date.now() - t0,
        // spike-only introspection of the request envelope
        request: {
          method: req.method,
          path: req.path,
          userPath: req.userPath,
          queryParameters: req.queryParameters,
          headerNames: Object.keys(req.headers || {}),
          topLevelKeys: Object.keys(req),
        },
      });
    }
    return json(404, { error: 'not found', method, path });
  } catch (err) {
    console.error('handler error', err);
    return json(500, { error: 'internal' });
  }
};
