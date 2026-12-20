// mcp.js — the `rovo:mcp` tools (ARCHITECTURE §9.2, D46): airspace-declare, -brief, -check,
// -clearance, -report. For agents with no CLI. They call the same service functions as the
// web trigger (ingest, radar, clear), so behaviour is identical; only identity differs:
// an MCP caller has no bearer token, it is the Atlassian accountId from the invocation
// context (spike 0.4: `context.principal.accountId`, 2nd handler argument).
//
// Inputs are strings/numbers/booleans only (Forge action inputs). Outputs are compact strings:
// the briefing as text (≤ 300 tokens, engine brief()), everything else as one-line JSON.
// Privacy (D5): `hunks` is metadata only ("path:start-len;…"), never source lines.

import { createHash } from 'node:crypto';
import { brief } from '@airspace/engine';
import { HttpError, normBranch, normRepoId } from './service.js';

export const MAX_REPORT_HUNKS = 5000;
const HASH16_RE = /^[0-9a-f]{16}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const ISSUE_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

/** A tool error the caller sees as {"error": …}. */
export class ToolError extends Error {}

/** Normalise a repo given as a URL or id: `git@bitbucket.org:Acme/Shop.git` → `bitbucket.org/acme/shop`. */
export function normRepoInput(repo) {
  let r = String(repo ?? '').trim();
  if (!r) return '';
  r = r.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''); // scheme
  r = r.replace(/^[^@/]+@/, ''); // user@
  r = r.replace(/^([^/:]+):(?!\d+\/)/, '$1/'); // scp-like host:path
  r = r.replace(/^([^/:]+):\d+\//, '$1/'); // host:port/
  r = r.replace(/\/+$/, '').replace(/\.git$/i, '');
  return normRepoId(r);
}

/** Deterministic session id for (accountId, repo, branch): a re-declare updates, never duplicates. */
export function mcpSessionId(accountId, repoId, branch) {
  const h = createHash('sha256').update(`${accountId}\u0000${repoId}\u0000${normBranch(branch)}`).digest('hex');
  return `mcp-${h.slice(0, 32)}`;
}

/** Split a comma-separated list, trimming blanks. */
export function splitList(s) {
  return String(s ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * Compact hunks → metadata hunks. Grammar: `path:start-len` joined by `;` (old-side numbers
 * from `git diff -U0`, merge-base coordinates). `path:start` means length 1. Optional
 * identifier hashes per hunk: `ids` = `path:start=h1,h2;…` (16-hex salted hashes).
 * The last `:` separates the path, so paths may contain `:` but not `;`.
 */
export function parseHunks(hunks, ids = '') {
  const idMap = new Map();
  for (const part of String(ids ?? '').split(';').map((x) => x.trim()).filter(Boolean)) {
    const eq = part.lastIndexOf('=');
    if (eq < 0) throw new ToolError(`ids: "${part}" is not path:start=hash,hash`);
    const key = part.slice(0, eq).trim().replace(/^\.\//, '');
    const list = splitList(part.slice(eq + 1)).map((x) => x.toLowerCase());
    if (!/^.+:\d+$/.test(key)) throw new ToolError(`ids: "${key}" is not path:start`);
    if (!list.every((x) => HASH16_RE.test(x))) throw new ToolError(`ids: hashes must be 16 hex chars (in "${part}")`);
    idMap.set(key, list);
  }
  const out = [];
  const seen = new Set();
  for (const raw of String(hunks ?? '').split(';')) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(.+):(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new ToolError(`hunks: "${part.slice(0, 80)}" is not path:start-len`);
    const path = m[1].trim().replace(/^\.\//, '');
    if (!path || path.length > 512 || path.includes('\n')) throw new ToolError(`hunks: bad path in "${part.slice(0, 80)}"`);
    const oldStart = Number(m[2]);
    const oldLen = m[3] == null ? 1 : Number(m[3]);
    if (!Number.isSafeInteger(oldStart) || !Number.isSafeInteger(oldLen)) throw new ToolError(`hunks: bad numbers in "${part}"`);
    const key = `${path}:${oldStart}`;
    if (seen.has(key)) continue; // a repeated hunk is reported once
    seen.add(key);
    // No source reaches us, so the fingerprint stands for the range itself: an identical
    // re-report keeps it, a changed range changes it, and pinned decisions go STALE (#70).
    const fp = createHash('sha256').update(`mcp\u0000${path}\u0000${oldStart}\u0000${oldLen}`).digest('hex').slice(0, 16);
    out.push({ path, oldStart, oldLen, newStart: oldStart, newLen: Math.max(oldLen, 1), fp, ids: idMap.get(key) ?? [] });
    if (out.length > MAX_REPORT_HUNKS) throw new ToolError(`hunks: at most ${MAX_REPORT_HUNKS}`);
  }
  for (const k of idMap.keys()) if (!seen.has(k)) throw new ToolError(`ids: no hunk ${k} in hunks`);
  return out;
}

const json = (o) => JSON.stringify(o);

/** Payload inputs as given (top level, spike 0.4); `context` there is Forge's, not an input. */
function inputs(payload) {
  const { context: _ctx, ...rest } = payload ?? {};
  return rest;
}

function optStr(v, name, max = 255) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' && typeof v !== 'number') throw new ToolError(`${name} must be a string`);
  const s = String(v).trim();
  if (s.length > max) throw new ToolError(`${name} is longer than ${max} characters`);
  return s || null;
}

/** The caller's Atlassian accountId (2nd arg principal; payload context as a fallback). */
export function accountIdOf(payload, context) {
  return context?.principal?.accountId ?? payload?.context?.accountId ?? payload?.context?.principal?.accountId ?? null;
}

/**
 * @param {{service:object, store:object}} deps service = createService(), store = createStore()
 * @returns tool handlers `(payload, context) → Promise<string>`, keyed by tool name
 */
export function createMcpTools({ service, store }) {
  const clientOf = (accountId) => ({ mcp: true, accountId, hash: null, repoId: null, label: 'mcp' });

  /** The repo the caller means: given (as id or URL), else the only one on the site. */
  async function repoFor(given, { create = false, newRepo = false } = {}) {
    const all = await store.listRepoIds();
    const want = normRepoInput(given);
    if (want && all.includes(want)) return want;
    // The UI demo repo (demo/…, D65) is not a real repo: it never counts as the site's one repo
    // or as an existing repo when a real one is declared.
    const ids = all.filter((id) => !id.startsWith('demo/'));
    if (!want) {
      if (ids.length === 1) return ids[0];
      throw new ToolError(ids.length ? `repo required, one of: ${ids.slice(0, 10).join(', ')}` : 'repo required (no repos yet)');
    }
    if (ids.includes(want)) return want;
    const suffix = ids.find((id) => id.endsWith(`/${want}`));
    if (suffix) return suffix;
    if (create) {
      if (want.length > 255 || !/^[a-z0-9._~/-]+$/.test(want)) throw new ToolError('repo: use the origin URL as host/owner/name');
      // The first repo is created freely; another one only on purpose, so a typo can't
      // add a repo and break the one-repo default for everyone (#70).
      if (!ids.length || newRepo) return want;
      throw new ToolError(`unknown repo ${want}; this site has ${ids.slice(0, 10).join(', ')}. Use one of those, or pass newRepo: true to add it`);
    }
    throw new ToolError(`unknown repo ${want}; call airspace-declare first`);
  }

  /** The caller's session: by sessionId, else by branch (deterministic id). Must be theirs for writes. */
  async function sessionFor(accountId, repoId, { sessionId, branch }, { write = false } = {}) {
    const id = optStr(sessionId, 'sessionId', 64) ?? (branch ? mcpSessionId(accountId, repoId, branch) : null);
    if (!id) throw new ToolError('sessionId or branch required');
    const s = await store.getSession(id);
    if (!s || s.repoId !== repoId) throw new ToolError(`unknown session ${id}; call airspace-declare first`);
    if (write && (s.accountId !== accountId || s.clientHash || !String(s.id).startsWith('mcp-'))) {
      throw new ToolError(s.clientHash ? 'this is a CLI session; it is updated by its own client' : 'this session belongs to someone else');
    }
    return s;
  }

  const wireSession = (s, over = {}) => ({
    id: s.id,
    kind: 'agent',
    label: s.label,
    issueKey: s.issueKey,
    intent: s.intent,
    branch: s.branch,
    baseBranch: s.baseBranch,
    baseSha: s.baseSha,
    headSha: s.headSha,
    dirty: s.dirty,
    startedAt: s.startedAt,
    ...over,
  });

  async function briefText(repoId, opts) {
    const radar = await service.radar(null, { repo: repoId });
    return brief(radar, opts);
  }

  const tools = {
    /** Start or update the caller's session (UPDATE). Keeps already reported hunks. */
    async 'airspace-declare'(p, accountId) {
      const branch = normBranch(optStr(p.branch, 'branch'));
      if (!branch) throw new ToolError('branch required');
      const repoId = await repoFor(p.repo, { create: true, newRepo: p.newRepo === true || p.newRepo === 'true' });
      const issueKey = optStr(p.issueKey, 'issueKey', 32)?.toUpperCase() ?? null;
      if (issueKey && !ISSUE_RE.test(issueKey)) throw new ToolError('issueKey must look like AIR-12');
      const intent = optStr(p.intent, 'intent', 280) ?? '';
      const givenBase = optStr(p.baseBranch, 'baseBranch');
      const headSha = optStr(p.headSha, 'headSha', 64);
      if (headSha && !SHA_RE.test(headSha)) throw new ToolError('headSha must be a hex commit SHA');
      const id = mcpSessionId(accountId, repoId, branch);
      // A report can land between our read and write (409 resync): read again, once (#70).
      let r;
      let prev;
      for (let attempt = 0; ; attempt++) {
      prev = await store.getSession(id);
      const baseBranch = normBranch(givenBase ?? prev?.baseBranch ?? 'main');
      if (branch === baseBranch) throw new ToolError(`branch is the base branch ${baseBranch}: work on a branch first`);
      const live = prev && prev.status !== 'expired';
      const session = {
        id,
        kind: 'agent',
        label: optStr(p.label, 'label', 128) ?? prev?.label ?? 'mcp-agent',
        issueKey: issueKey ?? prev?.issueKey ?? null,
        intent: intent || prev?.intent || '',
        branch,
        baseBranch,
        baseSha: prev?.baseSha ?? null,
        headSha: headSha ?? prev?.headSha ?? null,
        // A new head with no report yet: the stored hunks are not that commit (D34).
        dirty: headSha && headSha !== prev?.lastSyncSha ? true : (prev?.dirty ?? false),
        startedAt: prev?.startedAt ?? undefined,
      };
      const body = live
        ? { repoId, session, seq: prev.seq + 1, prevSeq: prev.seq, full: false, hunks: { upsert: [], remove: [] } }
        : { repoId, session, seq: 1, prevSeq: 0, full: true, hunks: { upsert: [], remove: [] } };
      try {
        r = await service.ingest(clientOf(accountId), body);
        break;
      } catch (e) {
        if (attempt || !(e instanceof HttpError) || e.status !== 409) throw e;
      }
      }
      const b = await briefText(repoId, { sessionId: id });
      return json({ sessionId: id, repo: repoId, branch, status: prev ? 'updated' : 'declared', radarVersion: r.radarVersion, brief: b.text });
    },

    /** ≤ 300-token briefing (GET): for a session, branch, issue, paths, or the whole repo. */
    async 'airspace-brief'(p, accountId) {
      const repoId = await repoFor(p.repo);
      const sessionId = optStr(p.sessionId, 'sessionId', 64);
      const branch = optStr(p.branch, 'branch');
      const issueKey = optStr(p.issueKey, 'issueKey', 32);
      const paths = splitList(optStr(p.paths, 'paths', 4000));
      const maxTokens = p.maxTokens == null || p.maxTokens === '' ? undefined : Math.min(300, Math.max(30, Math.trunc(Number(p.maxTokens)) || 300));
      // A branch without a sessionId means "my session on that branch" when I have one.
      let sid = sessionId;
      if (!sid && branch) {
        const mine = await store.getSession(mcpSessionId(accountId, repoId, branch));
        if (mine?.repoId === repoId) sid = mine.id;
      }
      const b = await briefText(repoId, { sessionId: sid ?? undefined, branch: sid ? undefined : (branch ?? undefined), issueKey: issueKey ?? undefined, paths, maxTokens });
      return b.text;
    },

    /** Overlaps and other sessions' changes in the given paths (GET). */
    async 'airspace-check'(p, accountId) {
      const repoId = await repoFor(p.repo);
      const paths = splitList(optStr(p.paths, 'paths', 4000)).map((x) => x.replace(/^\.\//, '').replace(/\/+$/, ''));
      if (!paths.length) throw new ToolError('paths required (comma-separated files or directories)');
      const inPaths = (f) => f != null && paths.some((d) => f === d || f.startsWith(`${d}/`));
      const radar = await service.radar(null, { repo: repoId });
      let me = null;
      const sid = optStr(p.sessionId, 'sessionId', 64) ?? (p.branch ? mcpSessionId(accountId, repoId, String(p.branch)) : null);
      if (sid) me = radar.sessions.find((s) => s.id === sid) ?? null;
      const byId = new Map(radar.sessions.map((s) => [s.id, s]));
      const name = (s) => (s ? `${s.label || s.branch}${s.kind === 'human' ? ' (human)' : ''}` : 'unknown');
      const span = (s, path) => {
        const hs = (s?.hunks ?? []).filter((h) => (h.oldPath ?? h.path) === path);
        if (!hs.length) return null;
        return hs.map((h) => (h.oldLen > 1 ? `${h.oldStart}-${h.oldStart + h.oldLen - 1}` : `${h.oldStart}`)).join(',');
      };
      const overlaps = radar.overlaps
        .filter((o) => (inPaths(o.path) || inPaths(o.pathB)) && (!me || o.a === me.id || o.b === me.id))
        .map((o) => {
          const otherId = me ? (o.a === me.id ? o.b : o.a) : null;
          const other = otherId ? byId.get(otherId) : null;
          return me
            ? { path: o.path, ...(o.pathB ? { pathB: o.pathB } : {}), severity: o.severity, with: name(other), branch: other?.branch ?? null, issueKey: other?.issueKey ?? null, theirLines: span(other, o.pathB && o.a === me.id ? o.pathB : o.path) }
            : { path: o.path, ...(o.pathB ? { pathB: o.pathB } : {}), severity: o.severity, a: name(byId.get(o.a)), b: name(byId.get(o.b)) };
        });
      const others = [];
      for (const s of radar.sessions) {
        if (s.status !== 'active' || s.id === me?.id) continue;
        const files = [...new Set((s.hunks ?? []).map((h) => h.oldPath ?? h.path).filter(inPaths))];
        for (const f of files) others.push({ path: f, who: name(s), branch: s.branch, issueKey: s.issueKey ?? null, lines: span(s, f), intent: s.intent ? s.intent.slice(0, 80) : null });
      }
      const decisions = radar.decisions
        .filter((d) => d.state !== 'CLOSED' && inPaths(d.path) && (!me || d.a === me.id || d.b === me.id || d.members?.includes(me.id)))
        .map((d) => ({ path: d.path, state: d.state, jiraKey: d.jiraKey, ...(d.choice ? { choice: d.choice } : {}) }));
      return json({ repo: repoId, paths, overlaps: overlaps.slice(0, 50), others: others.slice(0, 50), decisions: decisions.slice(0, 20), ...(others.length > 50 ? { moreOthers: others.length - 50 } : {}) });
    },

    /** Exact merge verdict for a branch (GET): CLEARED / BLOCKED / UNKNOWN with reasons. */
    async 'airspace-clearance'(p, accountId) {
      const repoId = await repoFor(p.repo);
      let branch = normBranch(optStr(p.branch, 'branch'));
      const sid = optStr(p.sessionId, 'sessionId', 64);
      if (!branch && sid) branch = (await sessionFor(accountId, repoId, { sessionId: sid })).branch;
      if (!branch) throw new ToolError('branch required');
      const headSha = optStr(p.headSha, 'headSha', 64);
      if (headSha && !SHA_RE.test(headSha)) throw new ToolError('headSha must be a hex commit SHA');
      const v = await service.clear(clientOf(accountId), { repoId, branch, ...(headSha ? { headSha } : {}) });
      return json({ verdict: v.verdict, allowed: v.allowed, branch: v.branch, headSha: v.headSha ?? null, reasons: v.reasons.map((r) => r.message) });
    },

    /** Replace the session's hunks with a compact list (UPDATE); also the heartbeat for MCP agents. */
    async 'airspace-report'(p, accountId) {
      const repoId = await repoFor(p.repo);
      const s = await sessionFor(accountId, repoId, { sessionId: p.sessionId, branch: p.branch }, { write: true });
      const hunks = parseHunks(p.hunks == null ? '' : String(p.hunks), p.ids == null ? '' : String(p.ids));
      const headSha = optStr(p.headSha, 'headSha', 64);
      if (headSha && !SHA_RE.test(headSha)) throw new ToolError('headSha must be a hex commit SHA');
      // Reported against a commit = exactly that commit unless the caller says the tree is dirty (D34).
      const dirty = p.dirty === true || p.dirty === 'true' || !headSha;
      const intent = optStr(p.intent, 'intent', 280);
      const r = await service.ingest(clientOf(accountId), {
        repoId,
        session: wireSession(s, { headSha: headSha ?? s.headSha, dirty, ...(intent ? { intent } : {}) }),
        seq: s.seq + 1,
        prevSeq: s.seq,
        full: true,
        hunks: { upsert: hunks, remove: [] },
      });
      const radar = await service.radar(null, { repo: repoId });
      const mine = radar.overlaps.filter((o) => o.a === s.id || o.b === s.id);
      const counts = {};
      for (const o of mine) counts[o.severity] = (counts[o.severity] ?? 0) + 1;
      return json({ ok: true, sessionId: s.id, hunks: hunks.length, headSha: headSha ?? s.headSha ?? null, synced: !dirty, overlaps: counts, radarVersion: r.radarVersion });
    },
  };

  /** Wrap a tool: identity check, input validation, errors as {"error": …} instead of a platform failure. */
  const wrap = (name, fn) => async (payload, context) => {
    const t0 = Date.now();
    try {
      const accountId = accountIdOf(payload, context);
      if (!accountId) throw new ToolError('no Atlassian user in the MCP context');
      const out = await fn(inputs(payload), accountId);
      console.log(JSON.stringify({ tool: name, ok: true, ms: Date.now() - t0 }));
      return out;
    } catch (e) {
      if (e instanceof ToolError || e instanceof HttpError) {
        console.log(JSON.stringify({ tool: name, ok: false, ms: Date.now() - t0 }));
        return json({ error: e instanceof HttpError ? (e.body?.error ?? e.message) : e.message });
      }
      console.error('tool error', name, e?.code ?? '', e?.message ?? e);
      return json({ error: 'internal error' });
    }
  };
  return Object.fromEntries(Object.entries(tools).map(([k, fn]) => [k, wrap(k, fn)]));
}
