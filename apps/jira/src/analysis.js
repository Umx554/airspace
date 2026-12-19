// analysis.js — run the engine (D30) on a repo's stored metadata and persist the result.
//
// Session states on the server: active (in the analysis with its hunks), merged (in the
// analysis as done, no hunks: closes its decisions, leaves the plan), expired (left out: an
// idle agent must not close decisions; they resume when it syncs again).

import { analyse } from '@airspace/engine';
import { createHash } from 'node:crypto';

const stable = (v) => JSON.stringify(v);

/** Engine input session from a stored session (+ its hunks). */
export function engineSession(s, hunks) {
  const out = {
    id: s.id,
    kind: s.kind === 'human' ? 'human' : 'agent',
    issueKey: s.issueKey ?? undefined,
    branch: s.branch ?? undefined,
    baseSha: s.baseSha ?? undefined,
    headSha: s.headSha ?? undefined,
    lastSyncSha: s.lastSyncSha ?? undefined,
    startedAt: s.startedAt ?? undefined,
    hunks: s.status === 'active' ? (hunks ?? []) : [],
  };
  if (s.lead) out.lead = s.lead;
  if (s.status === 'merged') out.mergedAt = s.mergedAt ?? 0;
  return out;
}

export const planHash = (plan) =>
  createHash('sha256')
    .update(stable({ order: plan?.order ?? [], edges: plan?.edges ?? [] }))
    .digest('hex')
    .slice(0, 32);

/**
 * Load → analyse → persist. Returns everything callers (radar, clear, Jira sync) need.
 * @param {object} store createStore()
 * @param {string} repoId
 * @param {{now:number, bump?:'always'|'ifChanged', policy?:object}} o
 */
export async function runAnalysis(store, repoId, { now, bump = 'ifChanged', policy = {} }) {
  const [all, hunksBySession, stored, prevVer] = await Promise.all([
    store.listSessions(repoId),
    store.hunksByActiveSession(repoId),
    store.listDecisions(repoId),
    store.getRadarVer(repoId),
  ]);
  const inAnalysis = all.filter((s) => s.status === 'active' || s.status === 'merged');
  const jiraKeys = Object.fromEntries(stored.map((d) => [d.id, d.jiraKey ?? null]));
  const before = new Map(stored.map((d) => [d.id, stable(strip(d))]));

  const analysis = analyse({
    sessions: inAnalysis.map((s) => engineSession(s, hunksBySession[s.id])),
    decisions: stored.map(strip),
    now,
    policy,
  });
  // Decisions on expired/purged sessions are carried through by the engine untouched.
  const decisions = analysis.decisions.map((d) => ({ ...d, jiraKey: jiraKeys[d.id] ?? null }));
  const changedDecisions = decisions.filter((d) => before.get(d.id) !== stable(strip(d)));
  if (changedDecisions.length) await store.saveDecisions(repoId, changedDecisions, now);

  const prevOverlaps = await store.listOverlaps(repoId);
  const nextOverlaps = analysis.overlaps.map((o) => ({
    a: o.a,
    b: o.b,
    path: o.path,
    ...(o.pathB ? { pathB: o.pathB } : {}),
    severity: o.severity,
    action: o.route?.action,
  }));
  const sortKey = (o) => `${o.a}\0${o.b}\0${o.path}\0${o.pathB ?? ''}`;
  const overlapSig = (list) => stable([...list].sort((x, y) => (sortKey(x) < sortKey(y) ? -1 : 1)));
  const overlapsDiffer = overlapSig(prevOverlaps) !== overlapSig(nextOverlaps);
  if (overlapsDiffer) await store.replaceOverlaps(repoId, analysis.overlaps, now);

  const plan = { order: analysis.plan?.order ?? [], edges: analysis.plan?.edges ?? [], cycles: analysis.plan?.cycles ?? [] };
  const planChanged = !prevVer || planHash(prevVer.plan) !== planHash(plan);
  const changed = changedDecisions.length > 0 || overlapsDiffer || planChanged;

  let version = prevVer?.version ?? 0;
  if (bump === 'always' || changed || !prevVer) version = await store.bumpRadar(repoId, plan, now);

  const sessionsById = Object.fromEntries(all.map((s) => [s.id, s]));
  return {
    analysis: { ...analysis, decisions },
    decisions,
    events: analysis.events,
    plan,
    sessionsById,
    version,
    changed,
    planChanged,
  };
}

/** Decision without server-only fields (what the engine sees). */
function strip(d) {
  const { jiraKey, ...rest } = d; // eslint-disable-line no-unused-vars
  return rest;
}
