#!/usr/bin/env node
// demo/mock.js — the offline server for `demo/run.sh --local`.
// It is packages/cli/dev/mock-server.js (same wire contract as the Jira app, real engine)
// plus the one admin route the live app also has, so the demo decides the same way:
//   POST /admin/decide  X-Admin-Secret  {decisionId, choice, note?}
// Env: DEMO_TOKENS (comma-separated client tokens), DEMO_ADMIN_SECRET. Prints the URL.
import { createMockServer } from '../packages/cli/dev/mock-server.js';

const tokens = String(process.env.DEMO_TOKENS || '').split(',').filter(Boolean);
const adminSecret = process.env.DEMO_ADMIN_SECRET || '';
if (!tokens.length || !adminSecret) {
  console.error('demo/mock.js: set DEMO_TOKENS and DEMO_ADMIN_SECRET');
  process.exit(64);
}

const m = createMockServer({ tokens, prefix: '/public/demo' });
const base = m.server.listeners('request')[0];
m.server.removeAllListeners('request');

const reply = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

m.server.on('request', (req, res) => {
  if (!(req.method === 'POST' && new URL(req.url, 'http://x').pathname.endsWith('/admin/decide'))) return base(req, res);
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (req.headers['x-admin-secret'] !== adminSecret) return reply(res, 401, { error: 'unauthorized' });
    try {
      const { decisionId, choice } = JSON.parse(raw || '{}');
      const repoId = [...m.repos.values()].find((r) => r.decisions.some((d) => d.id === decisionId))?.id;
      if (!repoId) return reply(res, 404, { error: 'unknown decision' });
      const d = m.decideFor(repoId, decisionId, choice);
      return reply(res, 200, { ok: true, decision: { id: d.id, state: d.state, choice: d.choice ?? null } });
    } catch (e) {
      return reply(res, 409, { error: e.message });
    }
  });
});

const url = await m.listen(Number(process.env.DEMO_PORT || 0));
console.log(url);
