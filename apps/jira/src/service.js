// service.js — App 1's behaviour behind the web trigger and the scheduled trigger (D33, §7, §9.1).
// No Forge imports here: storage, KVS, Jira and the clock are injected, so all of it is unit-tested.

import { randomBytes } from 'node:crypto';
import { METADATA_FIELDS, clearanceFor, decide, CHOICES } from '@airspace/engine';
import { runAnalysis } from './analysis.js';
import { syncJira, projectKeyFor } from './jiraSync.js';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const DEFAULTS = Object.freeze({
  sessionTtlMs: 30 * MINUTE, // FR12: expire after missed heartbeats (default 30 min)
  purgeAfterMs: 7 * DAY, // FR12: purge 7 days after a session ended
  maxHunks: 5000, // per /ingest request (D41)
  maxBodyBytes: 2 * 1024 * 1024, // per request body (platform limit is 5 MB)
});
export const SESSION_STATUSES = Object.freeze(['active', 'expired', 'merged', 'abandoned']);

export class HttpError extends Error {
  constructor(status, body) {
    super(body?.error ?? `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

const bad = (msg) => new HttpError(400, { error: msg });
const ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const HASH16_RE = /^[0-9a-f]{16}$/;
const FP_RE = /^[0-9a-f]{1,64}$/;

/**
 * Add what a merge-check message needs to each clearance reason (D60): a DECISION reason gets the
 * decision's Jira key, path and state; an ORDER reason gets the other session's branch and issue key.
 * Additive only: `code`, `message` and `ref` are unchanged.
 */
export function enrichReasons(reasons = [], { decisions = [], sessionsById = {} } = {}) {
  return reasons.map((r) => {
    if (r.code === 'DECISION') {
      const d = decisions.find((x) => x.id === r.ref);
      return d ? { ...r, jiraKey: d.jiraKey ?? null, path: d.path ?? null, state: d.state } : r;
    }
    if (r.code === 'ORDER') {
      const s = sessionsById[r.ref];
      return s ? { ...r, branch: s.branch ?? null, issueKey: s.issueKey ?? null } : r;
    }
    return r;
  });
}

/** Repos whose ids start with `demo/` hold the simulated demo scenario (P5.5). */
export const DEMO_PREFIX = 'demo/';
export const isDemoRepo = (id) => typeof id === 'string' && id.toLowerCase().startsWith(DEMO_PREFIX);

/** Repo ids are compared case-insensitively: stored lowercase (D41). */
export const normRepoId = (id) => (typeof id === 'string' ? id.trim().toLowerCase() : id);
/** Branch names from git, Bitbucket or a remote ref compare equal: refs/heads/x, origin/x, x. */
export const normBranch = (b) =>
  typeof b === 'string' ? b.trim().replace(/^refs\/heads\//, '').replace(/^refs\/remotes\/[^/]+\//, '').replace(/^origin\//, '') : b;
const SHA_RE = /^[0-9a-f]{4,64}$/i;
const str = (v, max) => (v == null ? null : String(v).slice(0, max));
const ISSUE_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

/** Only metadata fields leave the machine (D5); anything else in a hunk is dropped here too. */
export function sanitizeHunk(h) {
  if (!h || typeof h !== 'object' || typeof h.path !== 'string' || !h.path || h.path.length > 512) return null;
  for (const k of Object.keys(h)) if (!METADATA_FIELDS.includes(k)) return null; // e.g. added/removed source lines
  const out = {};
  for (const k of METADATA_FIELDS) if (h[k] !== undefined && h[k] !== null) out[k] = h[k];
  out.oldStart = Math.max(0, Math.trunc(Number(out.oldStart) || 0));
  out.oldLen = Math.max(0, Math.trunc(Number(out.oldLen) || 0));
  out.newStart = Math.max(0, Math.trunc(Number(out.newStart) || 0));
  out.newLen = Math.max(0, Math.trunc(Number(out.newLen) || 0));
  if (out.oldPath != null && (typeof out.oldPath !== 'string' || out.oldPath.length > 512)) delete out.oldPath;
  if (out.fp != null && !FP_RE.test(String(out.fp))) return null;
  if (h.ids != null && (!Array.isArray(h.ids) || !h.ids.every((x) => typeof x === 'string' && HASH16_RE.test(x)))) return null;
  out.ids = (h.ids ?? []).slice(0, 500);
  for (const b of ['ws', 'binary', 'rename']) {
    if (out[b]) out[b] = true;
    else delete out[b];
  }
  return out;
}

/**
 * @param {object} deps
 * @param {object} deps.store createStore()
 * @param {object} deps.auth createAuth()
 * @param {() => number} [deps.clock]
 * @param {object} [deps.env] ADMIN_SECRET, CLEAR_SECRET, UNKNOWN_POLICY, AIRSPACE_PROJECT, SESSION_TTL_MIN
 * @param {() => Promise<object|null>} [deps.jiraModules]
 * @param {Function} [deps.requestJira]
 * @param {() => string} [deps.newSalt]
 */
export function createService({
  store,
  auth,
  clock = () => Date.now(),
  env = {},
  jiraModules = async () => null,
  requestJira = null,
  newSalt = () => randomBytes(16).toString('hex'),
  getSettings = null,
}) {
  const envTtlMs = Number(env.SESSION_TTL_MIN) > 0 ? Number(env.SESSION_TTL_MIN) * MINUTE : DEFAULTS.sessionTtlMs;
  // `policy` is live: refreshed from the admin settings (P5.4) before every analysis.
  const policy = { unknown: String(env.UNKNOWN_POLICY ?? '').toLowerCase() === 'block' ? 'BLOCK' : 'ALLOW' };
  let generatedGlobs = [];
  let ttlMs = envTtlMs;
  async function refreshSettings() {
    if (!getSettings) return;
    try {
      const st = await getSettings();
      if (st?.unknownPolicy === 'BLOCK' || st?.unknownPolicy === 'ALLOW') policy.unknown = st.unknownPolicy;
      generatedGlobs = Array.isArray(st?.noiseGlobs) ? st.noiseGlobs : [];
      ttlMs = Number(st?.sessionTimeoutMin) > 0 ? Number(st.sessionTimeoutMin) * MINUTE : envTtlMs;
    } catch (e) {
      console.warn('settings unavailable', e?.message ?? e);
    }
  }

  const checkRepoScope = (client, repoId) => {
    if (client?.repoId && normRepoId(client.repoId) !== repoId) throw new HttpError(403, { error: 'forbidden' });
  };

  async function analyseAndSync(repoId, now, { bump = 'ifChanged', force = false, extraEvents = [], fresh = true } = {}) {
    if (fresh) await refreshSettings();
    const result = await runAnalysis(store, repoId, { now, bump, policy, generatedGlobs });
    if (extraEvents.length) result.events = [...result.events, ...extraEvents];
    // The demo scenario (P5.5) never touches Jira: no decision issues, no Blocks links.
    const mods = isDemoRepo(repoId) ? null : await jiraModules();
    let jira = { issues: 'skipped', links: 'skipped', errors: [] };
    if (mods && requestJira) {
      const repo = await store.getRepo(repoId);
      jira = await syncJira({
        mods,
        requestJira,
        store,
        repoId,
        result,
        projectKey: projectKeyFor(repo, Object.values(result.sessionsById), env),
        codeowners: repo?.codeowners ?? null,
        now,
        force,
      });
    }
    // New Jira keys are part of the radar: bump so clients holding the old version refetch.
    if (jira.keysChanged) result.version = await store.bumpRadar(repoId, result.plan, now);
    return { ...result, jira };
  }

  /**
   * App 2 sends a Bitbucket full name (`ws/repo`); clients send `host/ws/repo`. Exact id first, then
   * `bitbucket.org/ws/repo` (what the CLI derives for a Bitbucket clone, D62), then a suffix match
   * only when exactly one repo has it: an ambiguous name is unknown rather than a pick by row order (#74).
   */
  async function resolveRepoId(body) {
    const given = normRepoId(body?.repoId ?? body?.repo);
    if (typeof given !== 'string' || !given || given.length > 255) throw bad('repoId required');
    if (await store.getRepo(given)) return given;
    const want = given.replace(/\.git$/, '').toLowerCase();
    const ids = await store.listRepoIds();
    const exact = ids.find((id) => id.toLowerCase() === want) ?? ids.find((id) => id.toLowerCase() === `bitbucket.org/${want}`);
    if (exact) return exact;
    const suffix = ids.filter((id) => id.toLowerCase().endsWith(`/${want}`));
    return suffix.length === 1 ? suffix[0] : given;
  }

  /** The commit a caller names, if it is a (possibly abbreviated) SHA. */
  const shaOf = (v) => (typeof v === 'string' && SHA_RE.test(v) ? v.toLowerCase() : undefined);
  const hasCommit = (s, sha) => sha && sha.length >= 7 && [s.headSha, s.lastSyncSha].some((x) => x && x.toLowerCase().startsWith(sha));

  return {
    policy,

    /** Re-run the engine on a repo's stored metadata (demo scenario, UI). */
    analyse: (repoId, opts = {}) => analyseAndSync(repoId, clock(), { bump: 'always', ...opts }),

    async ingest(client, body) {
      const now = clock();
      const { session, seq, prevSeq, full, hunks } = body ?? {};
      const repoId = normRepoId(body?.repoId);
      if (typeof repoId !== 'string' || !repoId || repoId.length > 255) throw bad('repoId required');
      if (!session || typeof session.id !== 'string' || !ID_RE.test(session.id)) throw bad('session.id required');
      checkRepoScope(client, repoId);
      const upsert = Array.isArray(hunks?.upsert) ? hunks.upsert : [];
      const remove = Array.isArray(hunks?.remove) ? hunks.remove : [];
      if (upsert.length + remove.length > DEFAULTS.maxHunks) {
        throw new HttpError(413, { error: 'too_large', maxHunks: DEFAULTS.maxHunks, maxBytes: DEFAULTS.maxBodyBytes });
      }
      const clean = upsert.map(sanitizeHunk);
      const badAt = clean.indexOf(null);
      if (badAt >= 0) throw bad(`invalid hunk at upsert[${badAt}]: metadata fields only (${METADATA_FIELDS.join(', ')})`);

      await store.ensureRepo(repoId, { salt: newSalt(), now });
      // Work on the base branch itself is not a session (nothing to merge): ignore it (D41).
      if (session.branch && session.baseBranch && normBranch(session.branch) === normBranch(session.baseBranch)) {
        const ver = await store.getRadarVer(repoId);
        return { ok: true, ignored: 'base_branch', radarVersion: ver?.version ?? 0 };
      }
      const prev = await store.getSession(session.id);
      if (prev && prev.repoId !== repoId) throw new HttpError(403, { error: 'forbidden' });
      // A session belongs to the token that created it, unless that token was revoked (rotation).
      if (prev?.clientHash && client?.hash && prev.clientHash !== client.hash && (await auth.isLive(prev.clientHash))) {
        throw new HttpError(403, { error: 'forbidden' });
      }
      // MCP sessions (no token, owned by an accountId) are not writable with a bearer token,
      // and CLI sessions are not writable over MCP (#70, D47).
      if (prev && !prev.clientHash && prev.accountId && client?.hash) throw new HttpError(403, { error: 'forbidden' });
      if (prev?.clientHash && client?.mcp) throw new HttpError(403, { error: 'forbidden' });
      const storedSeq = prev && prev.status !== 'expired' ? prev.seq : 0;
      if (!full && storedSeq !== Number(prevSeq)) throw new HttpError(409, { error: 'resync', expectedSeq: storedSeq });

      const headSha = SHA_RE.test(session.headSha ?? '') ? session.headSha : null;
      const dirty = !!session.dirty;
      const stillMerged = prev?.status === 'merged' && prev.headSha === headSha;
      const s = {
        id: session.id,
        repoId,
        kind: session.kind === 'human' ? 'human' : 'agent',
        label: str(session.label, 128),
        accountId: client?.accountId ?? prev?.accountId ?? null,
        clientHash: client?.hash ?? null,
        issueKey: ISSUE_RE.test(session.issueKey ?? '') ? session.issueKey : null,
        branch: str(session.branch, 255),
        baseBranch: str(session.baseBranch, 255),
        baseSha: SHA_RE.test(session.baseSha ?? '') ? session.baseSha : null,
        headSha,
        // Only a clean sync proves the stored hunks are exactly headSha (D34).
        lastSyncSha: dirty ? (prev?.lastSyncSha ?? null) : headSha,
        dirty,
        intent: str(session.intent ?? '', 280),
        status: stillMerged ? 'merged' : 'active',
        seq: Number.isInteger(seq) ? seq : storedSeq + 1,
        lead: prev?.lead ?? null,
        startedAt: Number(session.startedAt) || prev?.startedAt || now,
        mergedAt: stillMerged ? prev.mergedAt : null,
        lastSync: now,
        heartbeat: now,
        createdAt: prev?.createdAt ?? now,
        expiredAt: null,
      };
      await store.upsertSession(s);
      if (full) await store.replaceHunks(s.id, clean);
      else {
        await store.removeHunks(s.id, remove.filter((k) => k && typeof k.path === 'string'));
        await store.upsertHunks(s.id, clean);
      }
      const r = await analyseAndSync(repoId, now, { bump: 'always' });
      return { ok: true, radarVersion: r.version };
    },

    async radar(client, query) {
      const now = clock();
      const repoId = normRepoId(query?.repo);
      if (typeof repoId !== 'string' || !repoId || repoId.length > 255) throw bad('repo required');
      checkRepoScope(client, repoId);
      const repo = await store.ensureRepo(repoId, { salt: newSalt(), now });
      let ver = await store.getRadarVer(repoId);
      if (!ver) ver = { version: await store.bumpRadar(repoId, { order: [], edges: [], cycles: [] }, now), plan: null };
      const since = query?.since;
      if (since != null && since !== '' && Number(since) === ver.version) return { unchanged: true, version: ver.version };

      const [sessions, hunks, overlaps, decisions, unknownBranches] = await Promise.all([
        store.listSessions(repoId),
        store.hunksByActiveSession(repoId),
        store.listOverlaps(repoId),
        store.listDecisions(repoId),
        store.unknownBranches(repoId),
      ]);
      const known = new Set(sessions.filter((s) => s.status === 'active').map((s) => normBranch(s.branch)));
      return {
        version: ver.version,
        repo: { id: repo.id, salt: repo.salt },
        sessions: sessions
          .filter((s) => s.status !== 'expired')
          .map((s) => ({
            id: s.id,
            kind: s.kind,
            label: s.label,
            issueKey: s.issueKey,
            intent: s.intent,
            branch: s.branch,
            baseSha: s.baseSha,
            headSha: s.headSha,
            status: s.status,
            lastSync: s.lastSync,
            heartbeat: s.heartbeat,
            hunks: hunks[s.id] ?? [],
          })),
        overlaps,
        decisions: decisions.map((d) => ({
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
        plan: { order: ver.plan?.order ?? [] },
        unknown: unknownBranches.filter((b) => !known.has(normBranch(b))).map((branch) => ({ branch })),
      };
    },

    async heartbeat(client, body) {
      const now = clock();
      const { sessionId } = body ?? {};
      const repoId = normRepoId(body?.repoId);
      if (typeof repoId !== 'string' || !repoId) throw bad('repoId required');
      checkRepoScope(client, repoId);
      const s = typeof sessionId === 'string' ? await store.getSession(sessionId) : null;
      if (!s || s.repoId !== repoId || s.status === 'expired') throw new HttpError(404, { error: 'unknown_session' });
      await store.touchHeartbeat(s.id, now);
      const ver = await store.getRadarVer(repoId);
      return { ok: true, radarVersion: ver?.version ?? 0 };
    },

    /** Exact clearance (§7). Callers: CLI (`airspace clearance`) and App 2's merge check. */
    async clear(client, body) {
      const now = clock();
      const repoId = await resolveRepoId(body);
      checkRepoScope(client, repoId);
      const branch = normBranch(body?.branch);
      if (typeof branch !== 'string' || !branch) throw bad('branch required');
      let headSha = shaOf(body?.headSha);
      const run = await analyseAndSync(repoId, now);
      const { analysis } = run;
      const live = analysis.sessions.filter((s) => s.mergedAt == null && s.abandoned !== true);
      // By (normalised) branch name; else by the pushed commit (App 2 knows the remote branch only).
      // A fork PR's branch name belongs to another repo, so only its commit can match (#74).
      const session =
        (body?.fork === true ? undefined : live.find((s) => normBranch(s.branch) === branch)) ??
        (headSha && headSha.length >= 7 ? live.find((s) => hasCommit(s, headSha)) : undefined);
      // App 2 may only know an abbreviated SHA (spike 0.5): expand it from what the client synced.
      if (session && headSha && headSha.length < 40) {
        const full = [session.lastSyncSha, session.headSha].find((x) => x && x.toLowerCase().startsWith(headSha));
        if (full) headSha = full;
      }
      const verdict = session
        ? clearanceFor(analysis, { sessionId: session.id, headSha, policy })
        : clearanceFor(analysis, { headSha, policy }); // no session → UNKNOWN (policy decides)
      verdict.reasons = enrichReasons(verdict.reasons, run);
      await store.saveClearance(repoId, branch, verdict.headSha ?? headSha ?? '', verdict, now);
      return { ...verdict, repoId, branch, sessionId: session?.id ?? null };
    },

    /** A branch was merged (CLI post-merge, App 2 on-merge, or admin): closes its decisions, re-plans (FR10). */
    async merged(client, body) {
      const now = clock();
      const repoId = await resolveRepoId(body);
      checkRepoScope(client, repoId);
      const sessions = (await store.listSessions(repoId)).filter((x) => x.status !== 'merged');
      // By id (CLI); else like /clear: branch name (not for a fork PR), then the merged head commit (#74).
      const headSha = shaOf(body?.headSha);
      const s = body?.sessionId
        ? sessions.find((x) => x.id === body.sessionId)
        : ((body?.fork === true ? undefined : sessions.find((x) => normBranch(x.branch) === normBranch(body?.branch))) ??
          (headSha && headSha.length >= 7 ? sessions.find((x) => hasCommit(x, headSha)) : undefined));
      if (!s) throw new HttpError(404, { error: 'unknown session' });
      // App 2 reports every merged PR; only a merge into the session's base branch lands its work (#74).
      const target = typeof body?.target === 'string' ? normBranch(body.target) : null;
      if (target && s.baseBranch && target !== normBranch(s.baseBranch)) {
        return { ok: true, ignored: 'not_base_branch', sessionId: s.id };
      }
      await store.markMerged(s.id, now);
      const r = await analyseAndSync(repoId, now, { bump: 'always' });
      return { ok: true, sessionId: s.id, radarVersion: r.version };
    },

    /** Record the owner's choice (admin route now; the Jira UI calls this from P5). */
    async decide(body, { accountId = null } = {}) {
      const now = clock();
      const { decisionId, choice, note } = body ?? {};
      if (!CHOICES.includes(choice)) throw bad(`choice must be one of ${CHOICES.join(', ')}`);
      const found = typeof decisionId === 'string' ? await store.getDecision(decisionId) : null;
      if (!found) throw new HttpError(404, { error: 'unknown decision' });
      let next;
      try {
        next = decide(found.decision, { choice, note: note == null ? undefined : str(note, 1000), now });
      } catch (e) {
        throw new HttpError(409, { error: e.message });
      }
      if (accountId) next.decidedBy = accountId;
      await store.saveDecisions(found.repoId, [next], now);
      // The engine has no 'decided' event; the Jira adapter comments + clears the stale label on it.
      const r = await analyseAndSync(found.repoId, now, { bump: 'always', extraEvents: [{ type: 'decided', decisionId }] });
      const d = r.decisions.find((x) => x.id === decisionId);
      return { ok: true, decision: { id: d.id, state: d.state, choice: d.choice ?? null, jiraKey: d.jiraKey ?? null }, radarVersion: r.version };
    },

    async issueToken(body, { accountId = null } = {}) {
      const repoId = body?.repoId ? String(body.repoId).slice(0, 255) : null;
      const r = await auth.issue({ label: body?.label ?? 'client', repoId, accountId: body?.accountId ?? accountId, now: clock() });
      return { token: r.token, hash: r.hash, label: r.label, repoId: r.repoId };
    },

    async revokeToken(body) {
      const hash = await auth.revoke({ token: body?.token, hash: body?.hash });
      if (!hash) throw bad('token or hash required');
      return { revoked: hash };
    },

    listTokens: (query) => store.listClients(query?.repo),

    /** Live checks (test/live): an issue's summary, status, labels, assignee and links. */
    async readIssue(query) {
      if (!requestJira) throw new HttpError(503, { error: 'jira unavailable' });
      const key = query?.key;
      if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(key ?? '')) throw bad('key required');
      const res = await requestJira(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,status,labels,assignee,issuelinks,issuetype`);
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new HttpError(res.status === 404 ? 404 : 502, { error: 'jira error', status: res.status });
      const f = data.fields ?? {};
      return {
        key: data.key,
        summary: f.summary,
        type: f.issuetype?.name ?? null,
        status: f.status?.name ?? null,
        labels: f.labels ?? [],
        assignee: f.assignee?.accountId ?? null,
        links: (f.issuelinks ?? []).map((l) =>
          l.outwardIssue ? `${l.type?.outward} ${l.outwardIssue.key}` : `${l.type?.inward} ${l.inwardIssue?.key}`,
        ),
      };
    },

    /** Demo/setup helper: create a work issue (Task) to attach sessions to (admin only). */
    async createWorkIssue(body) {
      if (!requestJira) throw new HttpError(503, { error: 'jira unavailable' });
      const projectKey = /^[A-Z][A-Z0-9_]+$/.test(body?.projectKey ?? '') ? body.projectKey : (env.AIRSPACE_PROJECT || 'AIR');
      const summary = str(body?.summary, 200);
      if (!summary) throw bad('summary required');
      const res = await requestJira('/rest/api/3/issue', {
        method: 'POST',
        body: { fields: { project: { key: projectKey }, issuetype: { name: 'Task' }, summary } },
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new HttpError(502, { error: 'jira error', status: res.status, detail: data?.errors ?? data?.errorMessages ?? null });
      return { key: data.key };
    },

    /**
     * Scheduled trigger (P3.7): expire idle sessions, purge old data, re-evaluate every repo
     * (re-ask/escalate STALE decisions, retry failed Jira syncs).
     */
    async scheduled({ budgetMs = 40_000 } = {}) {
      const t0 = clock();
      const now = t0;
      await refreshSettings();
      const expired = await store.expireSessions(now - ttlMs, now);
      const purged = await store.purgeSessions(now - DEFAULTS.purgeAfterMs);
      const oldDecisions = await store.closedDecisionIdsBefore(now - DEFAULTS.purgeAfterMs);
      await store.deleteDecisions(oldDecisions);
      await store.purgeClearances(now - DEFAULTS.purgeAfterMs);
      const touched = new Set([...expired, ...purged].map((x) => x.repoId));
      const repos = await store.listRepoIds();
      const evaluated = [];
      const errors = [];
      for (const repoId of repos) {
        if (clock() - t0 > budgetMs) break;
        try {
          const r = await analyseAndSync(repoId, now, { bump: touched.has(repoId) ? 'always' : 'ifChanged', fresh: false });
          evaluated.push({ repoId, events: r.events.length, version: r.version });
        } catch (e) {
          // The admin route returns this list: no driver/SQL text in it, the log has the detail.
          console.error('scheduled: analysis failed', repoId, e?.code ?? '', e?.message ?? e);
          errors.push(`${repoId}: analysis failed${e?.code ? ` (${String(e.code).slice(0, 40)})` : ''}`);
        }
      }
      return { expired: expired.length, purged: purged.length, purgedDecisions: oldDecisions.length, evaluated, errors };
    },
  };
}
