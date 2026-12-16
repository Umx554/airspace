// pipeline.js — one pure entry point for clients (CLI, Forge app, MCP tools).
//
//   diff text ─parseDiff→ hunks ─attachFingerprints→ ─attachIdentifiers→ ─filterNoise→ kept hunks
//   kept hunks of all sessions ─findOverlaps→ overlaps ─reconcile (+ re-ask)→ decisions
//   sessions + overlaps + decisions ─buildPlan→ plan (+ cycle decisions) ─clearance→ verdict
//
// Pure: no I/O, no clock. Base file contents come in through `baseLinesFor`, time through `now`.

import { parseDiff } from './diff.js';
import { attachFingerprints } from './fingerprint.js';
import { attachIdentifiers } from './identifiers.js';
import { filterNoise } from './noise.js';
import { findOverlaps } from './overlap.js';
import { decisionId, reask, reconcile, close } from './decisions.js';
import { buildPlan, cycleDecisions } from './mergeplan.js';
import { clearance } from './clearance.js';

const byStr = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

/** Hunk fields that may leave the machine (D5): positions and hashes, never source lines. */
export const METADATA_FIELDS = Object.freeze([
  'path', 'oldPath', 'oldStart', 'oldLen', 'newStart', 'newLen', 'fp', 'ids', 'ws', 'binary', 'rename',
]);

/** Copy of a hunk with only METADATA_FIELDS (drops `added`/`removed` source lines). */
export function hunkMetadata(h) {
  const out = {};
  for (const k of METADATA_FIELDS) if (h[k] !== undefined) out[k] = h[k];
  return out;
}

/** Changed line count of a hunk list (removed + added, from the hunk header lengths). */
export function linesChanged(hunks) {
  return (hunks ?? []).reduce((n, h) => n + (Number(h.oldLen) || 0) + (Number(h.newLen) || 0), 0);
}

/**
 * Turn one session's raw input into analysed hunks.
 * Input: `session.diff` (text of `git diff --unified=0 -M <merge-base>`) or `session.hunks`.
 * Fingerprints are computed only when `baseLinesFor` is given and identifiers only when `salt`
 * is given; otherwise the hunks' own `fp`/`ids` are kept (metadata already computed by a client).
 * @returns session copy with `hunks` (kept), `dropped` (noise, with `noise` reason), `linesChanged`
 */
export function prepareSession(session, { baseLinesFor, salt, generatedGlobs = [], lockfiles, context } = {}) {
  const { diff, ...rest } = session;
  let hunks = session.hunks ?? parseDiff(diff ?? '');
  if (typeof baseLinesFor === 'function') {
    hunks = attachFingerprints(hunks, (path) => baseLinesFor(session.id, path, session), context ? { context } : {});
  } else {
    hunks = hunks.map((h) => ({ ...h, fp: h.fp ?? null }));
  }
  if (typeof salt === 'string') hunks = attachIdentifiers(hunks, salt);
  else hunks = hunks.map((h) => ({ ...h, ids: h.ids ?? [] }));
  const { kept, dropped } = filterNoise(hunks, lockfiles ? { generatedGlobs, lockfiles } : { generatedGlobs });
  return { ...rest, hunks: kept, dropped, linesChanged: session.linesChanged ?? linesChanged(kept) };
}

/**
 * Current fingerprints per session and base path, for decisions whose overlap disappeared.
 * Each hunk is indexed under its base path (oldPath for renames) and its new path.
 */
export function fpIndex(sessions) {
  const out = {};
  for (const s of sessions ?? []) {
    const byPath = {};
    for (const h of s.hunks ?? []) {
      if (h.fp == null) continue;
      for (const p of new Set([h.oldPath ?? h.path, h.path])) (byPath[p] ??= []).push(h.fp);
    }
    for (const p of Object.keys(byPath)) byPath[p] = [...new Set(byPath[p])].sort();
    out[s.id] = byPath;
  }
  return out;
}

/** Per-recipient routing: one entry per session that should hear about an overlap. */
function routesFor(overlaps) {
  const routes = [];
  for (const o of overlaps) {
    for (const sid of o.route?.nudge ?? []) {
      const r = {
        session: sid,
        other: sid === o.a ? o.b : o.a,
        path: o.path,
        severity: o.severity,
        action: o.route.action,
      };
      if (o.pathB) r.pathB = o.pathB;
      if (o.route.humanPriority) r.humanPriority = o.route.humanPriority;
      if (o.route.action === 'decision') r.decisionId = decisionId(o.a, o.b, o.path, 'overlap');
      routes.push(r);
    }
  }
  return routes.sort((x, y) => byStr(x.session, y.session) || byStr(x.other, y.other) || byStr(x.path, y.path));
}

const cycleKey = (members) => [...members].sort(byStr).join('\0');

/**
 * Run the whole engine once.
 * @param {object} input
 * @param {object[]} input.sessions  { id, kind:'agent'|'human', issueKey, lead?, branch?, baseSha?,
 *   headSha?, lastSyncSha?, startedAt?, mergedAt?, abandoned?, overrides?, diff | hunks }
 * @param {(sessionId:string, path:string, session:object) => string[]|string|null} [input.baseLinesFor]
 *   merge-base content of a file for a session (null when unknown)
 * @param {string} [input.salt] per-repo identifier salt
 * @param {string[]} [input.generatedGlobs]
 * @param {string[]} [input.lockfiles]
 * @param {object[]} [input.decisions] stored decisions from the previous run
 * @param {number} input.now  time in ms (the engine never reads the clock)
 * @param {{medGap?:number, autoReask?:boolean, cycleOwner?:string, unknown?:'ALLOW'|'BLOCK'}} [input.policy]
 * @returns {{sessions, overlaps, routes, decisions, events, plan}}
 *   events: [{type:'created'|'stale'|'reask'|'escalate'|'closed', decisionId}] in the order they happened
 */
export function analyse({
  sessions = [],
  baseLinesFor,
  salt,
  generatedGlobs = [],
  lockfiles,
  decisions = [],
  now,
  policy = {},
} = {}) {
  if (typeof now !== 'number') throw new Error('analyse: now (ms) required');
  const prepared = sessions
    .map((s) => prepareSession(s, { baseLinesFor, salt, generatedGlobs, lockfiles }))
    .sort((x, y) => byStr(x.id, y.id));
  const sessionsById = Object.fromEntries(prepared.map((s) => [s.id, s]));
  const overlaps = findOverlaps(prepared, policy.medGap != null ? { medGap: policy.medGap } : {});
  const fps = fpIndex(prepared);

  const first = reconcile(decisions, overlaps, sessionsById, fps, now);
  const events = [...first.events];
  let current = first.decisions;

  // STALE → re-ask the owner (≤ 1/h), else escalate once (D8).
  if (policy.autoReask !== false) {
    let changed = false;
    current = current.map((d) => {
      if (d.state !== 'STALE') return d;
      const r = reask(d, now);
      if (r.action) {
        events.push({ type: r.action, decisionId: d.id });
        changed = true;
      }
      return r.decision;
    });
    // Re-pin reopened decisions to the regions as they are now (no events expected).
    if (changed) current = reconcile(current, overlaps, sessionsById, fps, now).decisions;
  }

  // DECIDED cycle decisions already break their cycles inside buildPlan.
  const plan = buildPlan(prepared, overlaps, current);

  // Cycles in the merge plan become decisions; an OPEN cycle decision whose cycle is gone closes.
  const live = new Set(plan.cycles.map(cycleKey));
  const known = new Set(current.map((d) => d.id));
  current = current.map((d) => {
    if (d.reason !== 'cycle' || d.state !== 'OPEN' || live.has(cycleKey(d.members ?? [d.a, d.b]))) return d;
    events.push({ type: 'closed', decisionId: d.id });
    return close(d, now);
  });
  for (const d of cycleDecisions(plan.cycles, now, { owner: policy.cycleOwner })) {
    if (known.has(d.id)) continue;
    current.push(d);
    events.push({ type: 'created', decisionId: d.id });
  }
  current.sort((x, y) => byStr(x.id, y.id));

  return { sessions: prepared, overlaps, routes: routesFor(overlaps), decisions: current, events, plan };
}

/**
 * Clearance verdict for one session of an `analyse` result.
 * @param {object} analysis result of analyse()
 * @param {{sessionId?:string, branch?:string, headSha?:string, policy?:object}} q
 *   headSha defaults to the session's headSha.
 */
export function clearanceFor(analysis, { sessionId, branch, headSha, policy = {} } = {}) {
  const sessions = analysis?.sessions ?? [];
  const session =
    sessions.find((s) => sessionId != null && s.id === sessionId) ??
    sessions.find((s) => branch != null && s.branch === branch && s.mergedAt == null && s.abandoned !== true);
  const sessionsById = Object.fromEntries(sessions.map((s) => [s.id, s]));
  return clearance({
    session,
    headSha: headSha ?? session?.headSha,
    decisions: analysis?.decisions ?? [],
    plan: analysis?.plan,
    sessionsById,
    policy,
  });
}
