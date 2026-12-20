#!/usr/bin/env node
// mock-server.js — local fake of App 1's web trigger for Phase 2 (PLAN.md: "Server is
// mocked in Phase 2"). Speaks the same wire contract as the Forge app will (D33):
//   POST /ingest  GET /radar  POST /heartbeat  POST /clear
// and runs the real engine (analyse/clearanceFor) on metadata-only hunks, exactly as
// the server will: it never sees source lines. Every request body is recorded so tests
// can audit what left the client (TESTING.md rule 5).
//
// CLI: node packages/cli/dev/mock-server.js [--port 8787] [--token T]...  (prints URL)
import http from 'node:http';
import crypto from 'node:crypto';
import { analyse, clearanceFor, decide, METADATA_FIELDS } from '@airspace/engine';

/** Server-side limits and validation, as App 1 enforces them (D41): defense in depth for D5. */
export const LIMITS = Object.freeze({ maxBodyBytes: 2 * 1024 * 1024, maxHunks: 5000, maxPath: 512, maxIds: 200 });
const SESSION_FIELDS = ['id', 'kind', 'label', 'issueKey', 'intent', 'branch', 'remoteBranch', 'baseBranch', 'baseSha', 'headSha', 'dirty', 'startedAt'];
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const isStr = (v, max) => typeof v === 'string' && v.length <= max && !v.includes('\0');
const isNat = (v) => Number.isInteger(v) && v >= 0;

/** Problems with one ingest body, [] when valid. */
export function validateIngest(body) {
  const errs = [];
  const s = body?.session ?? {};
  for (const k of Object.keys(s)) if (!SESSION_FIELDS.includes(k)) errs.push(`session.${k} not allowed`);
  if (!isStr(s.id, 64) || !s.id) errs.push('session.id');
  if (!['agent', 'human'].includes(s.kind)) errs.push('session.kind');
  if (s.label != null && !isStr(s.label, 100)) errs.push('session.label');
  if (s.issueKey != null && !/^[A-Z][A-Z0-9]{0,9}-\d+$/.test(s.issueKey)) errs.push('session.issueKey');
  if (s.intent != null && !isStr(s.intent, 280)) errs.push('session.intent');
  for (const k of ['branch', 'remoteBranch', 'baseBranch']) if (s[k] != null && !isStr(s[k], 255)) errs.push(`session.${k}`);
  if (!s.branch) errs.push('session.branch');
  for (const k of ['baseSha', 'headSha']) if (s[k] != null && !SHA.test(s[k])) errs.push(`session.${k}`);
  for (const h of body?.hunks?.upsert ?? []) {
    for (const k of Object.keys(h)) if (!METADATA_FIELDS.includes(k)) errs.push(`hunk.${k} not allowed`);
    if (!isStr(h.path, LIMITS.maxPath) || !h.path) errs.push('hunk.path');
    if (h.oldPath != null && !isStr(h.oldPath, LIMITS.maxPath)) errs.push('hunk.oldPath');
    for (const k of ['oldStart', 'oldLen', 'newStart', 'newLen']) if (!isNat(h[k])) errs.push(`hunk.${k}`);
    if (h.fp != null && !/^[0-9a-f]{1,64}$/.test(h.fp)) errs.push('hunk.fp');
    if (h.ids != null && (!Array.isArray(h.ids) || h.ids.length > LIMITS.maxIds || h.ids.some((x) => !/^[0-9a-f]{16}$/.test(x)))) errs.push('hunk.ids');
    for (const k of ['ws', 'binary', 'rename']) if (h[k] != null && typeof h[k] !== 'boolean') errs.push(`hunk.${k}`);
  }
  for (const r of body?.hunks?.remove ?? []) if (!isStr(r?.path, LIMITS.maxPath) || !isNat(r?.oldStart)) errs.push('remove');
  return [...new Set(errs)];
}

const json = (res, status, body) => {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
};

const keyOf = (h) => `${h.path}\u0000${h.oldStart}`;

/**
 * @param {{tokens?:string[], now?:() => number, salt?:string, prefix?:string}} [o]
 *   prefix: path the routes live under (a web trigger URL has /public/<id>).
 */
export function createMockServer({ tokens = ['test-token'], now = () => Date.now(), salt, prefix = '/public/mock', projectKeys } = {}) {
  const valid = new Set(tokens);
  const repos = new Map();
  const requests = [];
  // D33: a client token belongs to one repo (bound on first use if issued without one);
  // a session belongs to the token that created it.
  const tokenRepo = new Map();
  const sessionOwner = new Map();

  function repo(id) {
    if (!repos.has(id)) {
      repos.set(id, {
        id,
        salt: salt ?? crypto.randomBytes(16).toString('hex'),
        version: 1,
        sessions: new Map(), // id → session (with seq, lastSyncSha, heartbeat)
        hunks: new Map(), // session id → Map(key → meta)
        decisions: [],
        analysis: null,
      });
    }
    return repos.get(id);
  }

  function evaluate(r) {
    const sessions = [...r.sessions.values()].map((s) => ({
      id: s.id,
      kind: s.kind,
      issueKey: s.issueKey,
      branch: s.branch,
      baseSha: s.baseSha,
      headSha: s.headSha,
      lastSyncSha: s.lastSyncSha,
      startedAt: s.startedAt,
      mergedAt: s.mergedAt,
      abandoned: s.abandoned,
      lead: s.lead,
      hunks: [...(r.hunks.get(s.id)?.values() ?? [])],
    }));
    const before = JSON.stringify(r.decisions);
    r.analysis = analyse({ sessions, decisions: r.decisions, now: now() });
    r.decisions = r.analysis.decisions;
    return before !== JSON.stringify(r.decisions);
  }

  function radarOf(r) {
    const a = r.analysis ?? { overlaps: [], plan: { order: [] } };
    return {
      version: r.version,
      repo: { id: r.id, salt: r.salt, ...(projectKeys ? { projectKeys } : {}) },
      sessions: [...r.sessions.values()].map((s) => ({
        id: s.id,
        kind: s.kind,
        label: s.label,
        issueKey: s.issueKey,
        intent: s.intent,
        branch: s.branch,
        remoteBranch: s.remoteBranch ?? null,
        baseSha: s.baseSha,
        headSha: s.headSha,
        status: s.status ?? 'active',
        lastSync: s.lastSync,
        heartbeat: s.heartbeat,
        hunks: [...(r.hunks.get(s.id)?.values() ?? [])],
      })),
      overlaps: a.overlaps.map((o) => ({
        a: o.a,
        b: o.b,
        path: o.path,
        ...(o.pathB ? { pathB: o.pathB } : {}),
        severity: o.severity,
        action: o.route?.action,
      })),
      decisions: r.decisions.map((d) => ({
        id: d.id,
        a: d.a,
        b: d.b,
        path: d.path,
        reason: d.reason,
        state: d.state,
        owner: d.owner ?? null,
        jiraKey: d.jiraKey ?? null,
        ...(d.choice ? { choice: d.choice } : {}),
        ...(d.members ? { members: d.members } : {}),
      })),
      plan: { order: a.plan?.order ?? [] },
    };
  }

  function tokenOf(req) {
    const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
    const t = m ? m[1].trim() : null;
    return t && valid.has(t) ? t : null;
  }

  /** 403 unless this token may use repoId (binds an unbound token). */
  function repoAllowed(token, repoId) {
    if (!repoId) return true;
    if (!tokenRepo.has(token)) tokenRepo.set(token, repoId);
    return tokenRepo.get(token) === repoId;
  }

  const FORBIDDEN = [403, { error: 'forbidden' }];
  const handlers = {
    'POST /ingest': (body, _q, token, size) => {
      const { repoId, session, seq, prevSeq, full, hunks } = body ?? {};
      if (!repoId || !session?.id) return [400, { error: 'invalid', detail: ['repoId and session.id required'] }];
      if (size > LIMITS.maxBodyBytes || (hunks?.upsert?.length ?? 0) + (hunks?.remove?.length ?? 0) > LIMITS.maxHunks) {
        return [413, { error: 'too_large', maxHunks: LIMITS.maxHunks, maxBytes: LIMITS.maxBodyBytes }];
      }
      const errs = validateIngest(body);
      if (errs.length) return [400, { error: 'invalid', detail: errs }];
      if (!repoAllowed(token, repoId)) return FORBIDDEN;
      const owner = sessionOwner.get(session.id);
      if (owner && owner !== token) return FORBIDDEN;
      // The target branch is never a work session (the client skips it too): accepted, not stored.
      if (session.baseBranch && session.branch === session.baseBranch) return [200, { ok: true, ignored: 'base_branch', radarVersion: repo(repoId).version }];
      sessionOwner.set(session.id, token);
      const r = repo(repoId);
      const prev = r.sessions.get(session.id);
      if (!full && (prev?.seq ?? 0) !== prevSeq) return [409, { error: 'resync', expectedSeq: prev?.seq ?? 0 }];
      const t = now();
      const s = {
        ...prev,
        ...session,
        seq,
        lastSync: t,
        heartbeat: t,
        status: 'active', // an ingest revives an expired session
        // Only a clean sync proves the hunks are exactly headSha (clearance RESYNC rule).
        lastSyncSha: session.dirty ? (prev?.lastSyncSha ?? null) : session.headSha,
      };
      r.sessions.set(s.id, s);
      const map = full ? new Map() : (r.hunks.get(s.id) ?? new Map());
      for (const k of hunks?.remove ?? []) map.delete(keyOf(k));
      for (const h of hunks?.upsert ?? []) map.set(keyOf(h), h);
      r.hunks.set(s.id, map);
      evaluate(r);
      r.version += 1;
      return [200, { ok: true, radarVersion: r.version }];
    },
    'GET /radar': (_b, q, token) => {
      if (!repoAllowed(token, q.get('repo'))) return FORBIDDEN;
      const r = repo(q.get('repo') || '');
      const since = q.get('since');
      if (since != null && since !== '' && Number(since) === r.version) return [200, { unchanged: true, version: r.version }];
      return [200, radarOf(r)];
    },
    'POST /heartbeat': (body, _q, token) => {
      if (!repoAllowed(token, body?.repoId)) return FORBIDDEN;
      const r = repo(body?.repoId || '');
      const s = r.sessions.get(body?.sessionId);
      if (!s) return [404, { error: 'unknown_session' }];
      if (sessionOwner.get(s.id) !== token) return FORBIDDEN;
      s.heartbeat = now();
      return [200, { ok: true, radarVersion: r.version }];
    },
    'POST /clear': (body, _q, token) => {
      // App 2 sends {repo:'workspace/name'}; the CLI sends {repoId}. Branch names are normalised.
      const repoId = body?.repoId ?? (body?.repo ? `bitbucket.org/${String(body.repo).toLowerCase()}` : '');
      if (!repoAllowed(token, repoId)) return FORBIDDEN;
      const r = repo(repoId);
      if (!r.analysis) evaluate(r);
      const branch = String(body?.branch ?? '').replace(/^refs\/heads\//, '').replace(/^origin\//, '');
      // A push to a differently named remote branch (git push origin HEAD:x) is recorded as remoteBranch.
      const live = [...r.sessions.values()].filter((s) => s.mergedAt == null && !s.abandoned);
      const s = live.find((x) => x.remoteBranch === branch) ?? live.find((x) => x.branch === branch);
      const v = clearanceFor(r.analysis, s ? { sessionId: s.id, headSha: body?.headSha } : { branch, headSha: body?.headSha });
      return [200, { ...v, repoId, branch, sessionId: s?.id ?? null }];
    },
    'POST /merged': (body, _q, token) => {
      if (!repoAllowed(token, body?.repoId)) return FORBIDDEN;
      const r = repo(body?.repoId || '');
      const s = r.sessions.get(body?.sessionId) ?? [...r.sessions.values()].find((x) => x.branch === body?.branch);
      if (!s) return [404, { error: 'unknown_session' }];
      s.mergedAt = now();
      s.status = 'merged';
      evaluate(r);
      r.version += 1;
      return [200, { ok: true, radarVersion: r.version }];
    },
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const route = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
      const token = tokenOf(req);
      requests.push({ method: req.method, route, query: url.search, requestHeaders: { ...req.headers }, body: raw, authorized: !!token });
      if (!token) {
        res.setHeader('www-authenticate', 'Bearer');
        return json(res, 401, { error: 'unauthorized' });
      }
      const h = handlers[`${req.method} ${route}`];
      if (!h) return json(res, 404, { error: 'no_route' });
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        return json(res, 400, { error: 'invalid JSON' });
      }
      try {
        const [status, out] = h(body, url.searchParams, token, Buffer.byteLength(raw));
        return json(res, status, out);
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    });
  });

  return {
    server,
    requests,
    repos,
    /** Simulate the owner's choice in Jira (Phase 3 does this for real). */
    decideFor(repoId, decisionIdOrIndex, choice = 'A_FIRST') {
      const r = repo(repoId);
      const i = typeof decisionIdOrIndex === 'number' ? decisionIdOrIndex : r.decisions.findIndex((d) => d.id === decisionIdOrIndex);
      r.decisions[i] = decide(r.decisions[i], { choice, now: now() });
      evaluate(r);
      r.version += 1;
      return r.decisions[i];
    },
    radar: (repoId) => radarOf(repo(repoId)),
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          const { port: p } = server.address();
          resolve(`http://${host}:${p}${prefix}`);
        });
      });
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const tokens = [];
  let port = 8787;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') port = Number(args[++i]);
    else if (args[i] === '--token') tokens.push(args[++i]);
  }
  const m = createMockServer({ tokens: tokens.length ? tokens : ['dev-token'] });
  m.listen(port).then((url) => {
    console.log(`airspace mock server: ${url}  (tokens: ${tokens.length ? tokens.length : 'dev-token'})`);
  });
}
