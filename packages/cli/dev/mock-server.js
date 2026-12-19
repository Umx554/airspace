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
import { analyse, clearanceFor, decide } from '@airspace/engine';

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
export function createMockServer({ tokens = ['test-token'], now = () => Date.now(), salt, prefix = '/public/mock' } = {}) {
  const valid = new Set(tokens);
  const repos = new Map();
  const requests = [];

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
      repo: { id: r.id, salt: r.salt },
      sessions: [...r.sessions.values()].map((s) => ({
        id: s.id,
        kind: s.kind,
        label: s.label,
        issueKey: s.issueKey,
        intent: s.intent,
        branch: s.branch,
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
        ...(d.members ? { members: d.members } : {}),
      })),
      plan: { order: a.plan?.order ?? [] },
    };
  }

  function auth(req) {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/.exec(h);
    return m && valid.has(m[1].trim());
  }

  const handlers = {
    'POST /ingest': (body) => {
      const { repoId, session, seq, prevSeq, full, hunks } = body ?? {};
      if (!repoId || !session?.id) return [400, { error: 'repoId and session.id required' }];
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
        status: 'active',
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
    'GET /radar': (_b, q) => {
      const r = repo(q.get('repo') || '');
      const since = q.get('since');
      if (since != null && since !== '' && Number(since) === r.version) return [200, { unchanged: true, version: r.version }];
      return [200, radarOf(r)];
    },
    'POST /heartbeat': (body) => {
      const r = repo(body?.repoId || '');
      const s = r.sessions.get(body?.sessionId);
      if (!s) return [404, { error: 'unknown session' }];
      s.heartbeat = now();
      return [200, { ok: true, radarVersion: r.version }];
    },
    'POST /clear': (body) => {
      const r = repo(body?.repoId || '');
      if (!r.analysis) evaluate(r);
      const v = clearanceFor(r.analysis, { branch: body?.branch, headSha: body?.headSha });
      return [200, v];
    },
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const route = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
      requests.push({ method: req.method, route, query: url.search, body: raw, authorized: auth(req) });
      if (!auth(req)) {
        res.setHeader('www-authenticate', 'Bearer');
        return json(res, 401, { error: 'unauthorized' });
      }
      const h = handlers[`${req.method} ${route}`];
      if (!h) return json(res, 404, { error: `no route ${req.method} ${route}` });
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        return json(res, 400, { error: 'invalid JSON' });
      }
      try {
        const [status, out] = h(body, url.searchParams);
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
