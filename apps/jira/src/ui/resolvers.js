// resolvers.js — the UI Kit backend (P5, docs/UI_CONTRACT.md). Forge resolver `ui` (index.ui)
// exposes these 11 handlers to the project page, issue panel and admin page.
//
// createUiHandlers() is pure wiring over the service and store, so it is unit-tested without
// Forge. Every handler returns {ok:true, ...} or {ok:false, error} and never throws to the UI.

import { normRepoId, isDemoRepo, HttpError } from '../service.js';
import { overlapId } from '../store.js';
import { decisionId as engineDecisionId } from '@airspace/engine';
import { DEMO_REPO, loadDemo, resetDemo } from './demo.js';

const ISSUE_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Input limits of the UI resolvers (D67); the settings bounds live in settings.js LIMITS. */
export const UI_LIMITS = Object.freeze({ decisionId: 128, issueKey: 32, note: 1000, label: 128, repoId: 255 });

/** UI choice vocabulary ↔ engine choices (the engine says DROP_x for "keep the other one"). */
export const UI_TO_ENGINE = Object.freeze({ A_FIRST: 'A_FIRST', B_FIRST: 'B_FIRST', KEEP_A: 'DROP_B', KEEP_B: 'DROP_A', BOTH: 'BOTH' });
export const ENGINE_TO_UI = Object.freeze({ A_FIRST: 'A_FIRST', B_FIRST: 'B_FIRST', DROP_B: 'KEEP_A', DROP_A: 'KEEP_B', BOTH: 'BOTH' });

const nameOf = (s) => s?.label || s?.branch || (s?.id ? String(s.id).slice(0, 8) : 'unknown');

export function sessionRef(s, id = null) {
  if (!s) return { id, label: id ? String(id).slice(0, 8) : 'unknown', branch: null, issueKey: null, kind: 'agent', intent: '' };
  return { id: s.id, label: nameOf(s), branch: s.branch ?? null, issueKey: s.issueKey ?? null, kind: s.kind === 'human' ? 'human' : 'agent', intent: s.intent ?? '' };
}

/** "18-24" for lines 18..24, "22" for one line, "after 7" for a pure insertion. */
export function rangeText(h) {
  const start = Number(h.oldStart) || 0;
  const len = Number(h.oldLen) || 0;
  if (len <= 0) return `after ${start}`;
  return len === 1 ? `${start}` : `${start}-${start + len - 1}`;
}

function linesOn(hunks, path, max = 5) {
  const list = (hunks ?? []).filter((h) => h.path === path || h.oldPath === path).sort((x, y) => x.oldStart - y.oldStart);
  const parts = list.slice(0, max).map(rangeText);
  if (list.length > max) parts.push('…');
  return parts.join(', ');
}

/** One span covering both sides' hunks on a path, e.g. "18-24". */
function spanOn(hunksA, hunksB, path) {
  const list = [...(hunksA ?? []), ...(hunksB ?? [])].filter((h) => h.path === path || h.oldPath === path);
  if (!list.length) return '';
  const lo = Math.min(...list.map((h) => Number(h.oldStart) || 0));
  const hi = Math.max(...list.map((h) => (Number(h.oldStart) || 0) + Math.max(1, Number(h.oldLen) || 0) - 1));
  return lo === hi ? `${lo}` : `${lo}-${hi}`;
}

export function decisionOptions(d, a, b) {
  const A = nameOf(a);
  const B = nameOf(b);
  if (d.reason === 'cycle') {
    return [
      { choice: 'A_FIRST', label: `Merge ${A} first` },
      { choice: 'B_FIRST', label: `Merge ${B} first` },
      { choice: 'BOTH', label: 'No fixed order: both can merge, the second one rebases' },
    ];
  }
  return [
    { choice: 'A_FIRST', label: `Merge ${A} first, then ${B} rebases onto it` },
    { choice: 'B_FIRST', label: `Merge ${B} first, then ${A} rebases onto it` },
    { choice: 'KEEP_A', label: `Keep ${A}'s change; ${B} drops its change here` },
    { choice: 'KEEP_B', label: `Keep ${B}'s change; ${A} drops its change here` },
    { choice: 'BOTH', label: 'Keep both: whoever merges second combines the changes' },
  ];
}

function staleReasonOf(d) {
  if (d.state === 'STALE') return d.escalated ? 'The code changed again after it was re-asked; escalated' : 'The code changed since this was decided';
  if (d.state === 'OPEN' && (d.reasks ?? []).length) return 'Asked again: the code changed after the earlier decision';
  return null;
}

/** View model of one repo, in the contract's getOverview shape. */
async function repoView({ store, repoId, owners }) {
  const [sessions, hunks, overlaps, decisions, ver, unknown] = await Promise.all([
    store.listSessions(repoId),
    store.hunksByActiveSession(repoId),
    store.listOverlaps(repoId),
    store.listDecisions(repoId),
    store.getRadarVer(repoId),
    store.unknownActivity ? store.unknownActivity(repoId) : Promise.resolve([]),
  ]);
  const byId = Object.fromEntries(sessions.map((s) => [s.id, s]));
  const ref = (id) => sessionRef(byId[id], id);
  const decisionIds = new Set(decisions.map((d) => d.id));

  const outDecisions = [];
  for (const d of decisions) outDecisions.push(await decisionView(d, { byId, hunks, owners }));

  const edges = ver?.plan?.edges ?? [];
  const steps = (ver?.plan?.order ?? []).map((id, i) => {
    const into = edges.filter((e) => e.to === id);
    return {
      position: i + 1,
      session: ref(id),
      blockedBy: [...new Set(into.map((e) => e.from))].map(ref),
      reason: into.some((e) => e.why === 'decision') ? 'decision' : into.length ? 'heuristic' : 'none',
    };
  });

  const live = new Set(sessions.filter((s) => s.status === 'active').map((s) => s.branch));
  return {
    repoId,
    generatedAt: ver?.analysedAt ?? null,
    sessions: sessions.map((s) => ({
      id: s.id,
      label: nameOf(s),
      kind: s.kind === 'human' ? 'human' : 'agent',
      branch: s.branch ?? null,
      issueKey: s.issueKey ?? null,
      intent: s.intent ?? '',
      status: s.status,
      lastSeen: s.heartbeat ?? s.lastSync ?? null,
      headSha: s.headSha ?? null,
      synced: !!s.headSha && !s.dirty && s.lastSyncSha === s.headSha,
      files: new Set((hunks[s.id] ?? []).map((h) => h.path)).size,
    })),
    overlaps: overlaps.map((o) => {
      const did = engineDecisionId(o.a, o.b, o.path, 'overlap');
      return {
        id: overlapId(o),
        severity: o.severity,
        path: o.path,
        pathB: o.pathB ?? null,
        a: ref(o.a),
        b: ref(o.b),
        linesA: linesOn(hunks[o.a], o.path),
        linesB: linesOn(hunks[o.b], o.pathB ?? o.path),
        decisionId: decisionIds.has(did) ? did : null,
      };
    }),
    decisions: outDecisions,
    plan: { steps },
    // FR11: branches the Bitbucket merge check saw without any Airspace session (clearance UNKNOWN).
    unknown: unknown
      .filter((u) => !live.has(u.branch))
      .map((u) => ({ branch: u.branch, lastPushAt: u.at ?? null, note: 'Checked for merge with no Airspace session; nobody knows what it changes' })),
  };
}

async function decisionView(d, { byId, hunks, owners }) {
  const a = byId[d.a];
  const b = byId[d.b];
  return {
    id: d.id,
    state: d.state,
    path: d.path ?? '',
    lines: d.reason === 'cycle' ? '' : spanOn(hunks[d.a], hunks[d.b], d.path),
    a: sessionRef(a, d.a),
    b: sessionRef(b, d.b),
    jiraKey: d.jiraKey ?? null,
    owner: d.owner ? await owners(d.owner) : null,
    choice: d.choice ? (ENGINE_TO_UI[d.choice] ?? null) : null,
    note: d.note ?? null,
    staleReason: staleReasonOf(d),
    escalated: !!d.escalated,
    createdAt: d.createdAt ?? null,
    decidedAt: d.decidedAt ?? null,
    options: decisionOptions(d, a, b),
  };
}

/**
 * @param {object} deps
 * @param {object} deps.service createService()
 * @param {object} deps.store createStore()
 * @param {object} deps.settings createSettings()
 * @param {(ctx:object) => Promise<boolean>} deps.isAdmin  Jira global ADMINISTER for the calling user
 * @param {(accountId:string) => Promise<string|null>} [deps.displayName]
 * @param {() => number} [deps.clock]
 */
export function createUiHandlers({ service, store, settings, isAdmin, displayName = async () => null, clock = () => Date.now() }) {
  const ownersCache = () => {
    const cache = new Map();
    return async (accountId) => {
      if (!cache.has(accountId)) {
        let name = null;
        try {
          name = await displayName(accountId);
        } catch {
          name = null;
        }
        cache.set(accountId, { accountId, displayName: name || 'Jira user' });
      }
      return cache.get(accountId);
    };
  };

  async function pickRepo(given) {
    if (given != null && given !== '') {
      const id = normRepoId(String(given));
      if (!id || id.length > UI_LIMITS.repoId || CONTROL_RE.test(id)) throw new UiError('invalid repoId');
      return id;
    }
    const ids = await store.listRepoIds();
    return ids.find((x) => !isDemoRepo(x)) ?? ids[0] ?? null;
  }

  async function requireAdmin(ctx) {
    let ok = false;
    try {
      ok = await isAdmin(ctx);
    } catch (e) {
      console.warn('admin check failed', e?.message ?? e);
    }
    if (!ok) throw new UiError('admin only');
  }

  const handlers = {
    async getRepos() {
      const ids = await store.listRepoIds();
      const repos = [];
      for (const repoId of ids) {
        const [sessions, decisions] = await Promise.all([store.listSessions(repoId), store.listDecisions(repoId)]);
        repos.push({
          repoId,
          sessions: sessions.filter((s) => s.status === 'active').length,
          openDecisions: decisions.filter((d) => d.state === 'OPEN' || d.state === 'STALE').length,
        });
      }
      return { repos, demo: ids.includes(DEMO_REPO) };
    },

    async getOverview(payload) {
      const repoId = await pickRepo(payload?.repoId);
      if (!repoId) return { repoId: null, generatedAt: null, sessions: [], overlaps: [], decisions: [], plan: { steps: [] }, unknown: [] };
      if (!(await store.getRepo(repoId))) throw new UiError('unknown repo');
      return repoView({ store, repoId, owners: ownersCache() });
    },

    async getIssue(payload) {
      const issueKey = String(payload?.issueKey ?? '').trim().toUpperCase();
      if (issueKey.length > UI_LIMITS.issueKey || !ISSUE_RE.test(issueKey)) throw new UiError('invalid issueKey');
      const owners = ownersCache();
      const out = { issueKey, repoId: null, generatedAt: null, sessions: [], overlaps: [], decisions: [], plan: { steps: [] }, unknown: [] };
      for (const repoId of await store.listRepoIds()) {
        const v = await repoView({ store, repoId, owners });
        // The issue's own sessions, plus the two sides when this issue is a decision issue.
        const mine = new Set(v.sessions.filter((s) => s.issueKey === issueKey).map((s) => s.id));
        for (const d of v.decisions) if (d.jiraKey === issueKey) [d.a.id, d.b.id].forEach((id) => mine.add(id));
        if (!mine.size) continue;
        out.repoId ??= repoId;
        out.generatedAt = Math.max(out.generatedAt ?? 0, v.generatedAt ?? 0) || null;
        out.sessions.push(...v.sessions.filter((s) => mine.has(s.id)));
        out.overlaps.push(...v.overlaps.filter((o) => mine.has(o.a.id) || mine.has(o.b.id)));
        out.decisions.push(...v.decisions.filter((d) => d.jiraKey === issueKey || mine.has(d.a.id) || mine.has(d.b.id)));
        out.plan.steps.push(...v.plan.steps.filter((s) => mine.has(s.session.id) || s.blockedBy.some((x) => mine.has(x.id))));
      }
      return out;
    },

    async decide(payload, ctx) {
      const { decisionId, choice, note } = payload ?? {};
      if (typeof decisionId !== 'string' || !decisionId) throw new UiError('decisionId required');
      if (decisionId.length > UI_LIMITS.decisionId) throw new UiError('invalid decisionId');
      if (note != null && typeof note !== 'string') throw new UiError('note must be text');
      const engineChoice = Object.hasOwn(UI_TO_ENGINE, choice) ? UI_TO_ENGINE[choice] : null;
      if (!engineChoice) throw new UiError(`choice must be one of ${Object.keys(UI_TO_ENGINE).join(', ')}`);
      const found = await store.getDecision(decisionId);
      if (!found) throw new UiError('unknown decision');
      const allowed = decisionOptions(found.decision, null, null).map((o) => o.choice);
      if (!allowed.includes(choice)) throw new UiError('that choice is not available for this decision');
      await service.decide(
        { decisionId, choice: engineChoice, ...(note && note.trim() ? { note: note.trim().slice(0, UI_LIMITS.note) } : {}) },
        { accountId: ctx?.accountId ?? null },
      );
      const after = await store.getDecision(decisionId);
      const [sessions, hunks] = await Promise.all([store.listSessions(after.repoId), store.hunksByActiveSession(after.repoId)]);
      const byId = Object.fromEntries(sessions.map((s) => [s.id, s]));
      return { decision: await decisionView(after.decision, { byId, hunks, owners: ownersCache() }) };
    },

    async listTokens(_payload, ctx) {
      await requireAdmin(ctx);
      const rows = await store.listClients();
      // Revoking deletes the row, so every listed token is live; last use is not tracked yet.
      return { clients: rows.map((c) => ({ hash: c.hash, label: c.label, repoId: c.repoId ?? null, createdAt: c.createdAt, lastUsedAt: null, revoked: false })) };
    },

    async issueToken(payload, ctx) {
      await requireAdmin(ctx);
      const label = typeof payload?.label === 'string' ? payload.label.trim() : '';
      if (!label || label.length > UI_LIMITS.label) throw new UiError(`label required (max ${UI_LIMITS.label} characters)`);
      if (CONTROL_RE.test(label)) throw new UiError('label contains control characters');
      let repoId = null;
      if (payload?.repoId != null && String(payload.repoId).trim() !== '') {
        if (String(payload.repoId).length > 4 * UI_LIMITS.repoId) throw new UiError('repoId too long');
        repoId = normRepoId(String(payload.repoId));
        if (repoId.length > UI_LIMITS.repoId) throw new UiError('repoId too long');
        if (!repoId || CONTROL_RE.test(repoId)) throw new UiError('invalid repoId');
      }
      const r = await service.issueToken({ label, repoId }, { accountId: ctx?.accountId ?? null });
      return { token: r.token, client: { hash: r.hash, label: r.label, repoId: r.repoId ?? null, createdAt: clock(), lastUsedAt: null, revoked: false } };
    },

    async revokeToken(payload, ctx) {
      await requireAdmin(ctx);
      const hash = String(payload?.hash ?? '');
      if (!HASH_RE.test(hash)) throw new UiError('invalid hash');
      await service.revokeToken({ hash });
      return {};
    },

    async getSettings() {
      return { settings: await settings.get() };
    },

    async saveSettings(payload, ctx) {
      await requireAdmin(ctx);
      const r = await settings.save(payload?.settings);
      if (!r.ok) throw new UiError(r.error);
      return { settings: r.settings };
    },

    async loadDemo() {
      return loadDemo({ store, service, clock });
    },

    async resetDemo() {
      await resetDemo({ store });
      return {};
    },
  };

  // {ok:true, ...} or {ok:false, error}: never throw to the UI.
  const wrapped = {};
  for (const [name, fn] of Object.entries(handlers)) {
    wrapped[name] = async (payload = {}, ctx = {}) => {
      try {
        return { ok: true, ...(await fn(payload ?? {}, ctx ?? {})) };
      } catch (e) {
        if (e instanceof UiError) return { ok: false, error: e.message };
        if (e instanceof HttpError) return { ok: false, error: e.body?.error ?? e.message };
        console.error('ui resolver error', name, e?.message ?? e);
        return { ok: false, error: 'Something went wrong. Try again.' };
      }
    };
  }
  return wrapped;
}

export class UiError extends Error {}

export const RESOLVER_NAMES = Object.freeze([
  'getRepos', 'getOverview', 'getIssue', 'decide', 'listTokens', 'issueToken', 'revokeToken', 'getSettings', 'saveSettings', 'loadDemo', 'resetDemo',
]);
