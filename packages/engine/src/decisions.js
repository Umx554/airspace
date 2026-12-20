// decisions.js — decision lifecycle (ARCHITECTURE §5). Pure: no I/O, time passed in as `now` (ms).
//
// Decision: { id, a, b, path, reason:'overlap'|'cycle', state:'OPEN'|'DECIDED'|'STALE'|'CLOSED',
//   pinned:{a:string[], b:string[]}, choice?, note?, owner?, createdAt, decidedAt?, staleSince?,
//   reasks:number[], escalated?, escalatedAt?, closedAt?, members? }
//
// `a`/`b` are always stored in sorted order (a < b) so the same pair yields the same decision
// regardless of which side an overlap lists first. Every function returns a new object; inputs
// are never mutated.

import { createHash } from 'node:crypto';

export const HOUR_MS = 60 * 60 * 1000;
export const STATES = Object.freeze(['OPEN', 'DECIDED', 'STALE', 'CLOSED']);
export const CHOICES = Object.freeze(['A_FIRST', 'B_FIRST', 'BOTH', 'DROP_A', 'DROP_B']);
export const REASONS = Object.freeze(['overlap', 'cycle']);

const SWAP_CHOICE = { A_FIRST: 'B_FIRST', B_FIRST: 'A_FIRST', DROP_A: 'DROP_B', DROP_B: 'DROP_A', BOTH: 'BOTH' };

/** Sorted, de-duplicated copy of a fingerprint list. */
export function normFps(fps) {
  return [...new Set((fps ?? []).map(String))].sort();
}

function sameSet(x, y) {
  const nx = normFps(x);
  const ny = normFps(y);
  return nx.length === ny.length && nx.every((v, i) => v === ny[i]);
}

/** Deterministic id: sha256(sorted ids, path, reason) truncated to 16 hex chars. */
export function decisionId(a, b, path, reason = 'overlap') {
  const [x, y] = [String(a), String(b)].sort();
  return createHash('sha256').update(`${x}\0${y}\0${path ?? ''}\0${reason}`).digest('hex').slice(0, 16);
}

/** New OPEN decision pinned to both sides' fingerprints. */
export function createDecision({ a, b, path, reason = 'overlap', fpsA = [], fpsB = [], owner, now }) {
  if (a == null || b == null || a === b) throw new Error('createDecision: two distinct sessions required');
  if (!REASONS.includes(reason)) throw new Error(`createDecision: invalid reason ${reason}`);
  if (typeof now !== 'number') throw new Error('createDecision: now (ms) required');
  const swap = String(a) > String(b);
  const d = {
    id: decisionId(a, b, path, reason),
    a: swap ? b : a,
    b: swap ? a : b,
    path: path ?? '',
    reason,
    state: 'OPEN',
    pinned: { a: normFps(swap ? fpsB : fpsA), b: normFps(swap ? fpsA : fpsB) },
    createdAt: now,
    reasks: [],
    escalated: false,
  };
  if (owner != null) d.owner = owner;
  return d;
}

/**
 * Record the owner's choice. OPEN|STALE → DECIDED. `choice` is relative to the stored a/b.
 * Optional fpsA/fpsB re-pin the decision to the regions as they are now.
 */
export function decide(d, { choice, note, now, fpsA, fpsB } = {}) {
  if (!CHOICES.includes(choice)) throw new Error(`decide: invalid choice ${choice}`);
  if (d.state !== 'OPEN' && d.state !== 'STALE') throw new Error(`decide: cannot decide a ${d.state} decision`);
  if (typeof now !== 'number') throw new Error('decide: now (ms) required');
  const { staleSince, ...rest } = d; // eslint-disable-line no-unused-vars
  const out = { ...rest, state: 'DECIDED', choice, decidedAt: now, pinned: { ...d.pinned } };
  if (note != null) out.note = note;
  else delete out.note;
  if (fpsA) out.pinned.a = normFps(fpsA);
  if (fpsB) out.pinned.b = normFps(fpsB);
  return out;
}

/** Translate a choice expressed for (x, y) into the decision's stored a/b orientation. */
export function choiceFor(d, x, choice) {
  return d.a === x ? choice : SWAP_CHOICE[choice];
}

/**
 * DECIDED → STALE only when a pinned fingerprint set changed (order/duplicate-insensitive).
 * Anything else (other states, unchanged sets) returns `d` itself.
 */
export function checkStale(d, { fpsA, fpsB, now }) {
  if (d.state !== 'DECIDED') return d;
  const changed = (fpsA != null && !sameSet(d.pinned.a, fpsA)) || (fpsB != null && !sameSet(d.pinned.b, fpsB));
  if (!changed) return d;
  return { ...d, state: 'STALE', staleSince: now };
}

/**
 * STALE → OPEN (re-ask the owner), at most once per hour. If another re-ask is needed within
 * the hour, the decision stays STALE and is escalated once (action 'escalate').
 * Returns { decision, reasked, action: 'reask'|'escalate'|null }.
 * Optional fps re-pin the reopened decision to the current regions.
 */
export function reask(d, now, { fpsA, fpsB } = {}) {
  if (d.state !== 'STALE') return { decision: d, reasked: false, action: null };
  const reasks = d.reasks ?? [];
  const recent = reasks.filter((t) => now - t < HOUR_MS);
  if (recent.length === 0) {
    const { staleSince, ...rest } = d; // eslint-disable-line no-unused-vars
    const decision = { ...rest, state: 'OPEN', reasks: [...reasks, now], pinned: { ...d.pinned } };
    delete decision.choice;
    delete decision.decidedAt;
    delete decision.note;
    if (fpsA) decision.pinned.a = normFps(fpsA);
    if (fpsB) decision.pinned.b = normFps(fpsB);
    return { decision, reasked: true, action: 'reask' };
  }
  if (d.escalated && d.escalatedAt != null && now - d.escalatedAt < HOUR_MS) {
    return { decision: d, reasked: false, action: null };
  }
  return { decision: { ...d, escalated: true, escalatedAt: now }, reasked: false, action: 'escalate' };
}

/** → CLOSED (call when both sessions merged or abandoned). Idempotent. */
export function close(d, now) {
  if (d.state === 'CLOSED') return d;
  return { ...d, state: 'CLOSED', closedAt: now };
}

/** A session is finished when it has merged or been abandoned. Unknown sessions are not finished. */
export function isDone(session) {
  return !!session && (session.mergedAt != null || session.abandoned === true);
}

function hunkFps(hunks) {
  return (hunks ?? []).map((h) => h?.fp).filter((fp) => fp != null);
}

// Current fps for a decision side when no overlap is present: if every pinned fp is still
// among the session's fps on that path, the pinned region is unchanged.
function fallbackFps(pinned, fpsBySession, sid, path) {
  const entry = fpsBySession?.[sid];
  if (entry == null) return undefined;
  const current = Array.isArray(entry) ? entry : entry[path];
  if (current == null) return undefined;
  const have = new Set(current);
  return pinned.every((fp) => have.has(fp)) ? pinned : current;
}

function pickOwner(route, sa, sb) {
  if (route?.owner != null) return route.owner;
  const human = [sa, sb].find((s) => s?.kind === 'human');
  return human?.lead ?? sa?.lead ?? sb?.lead ?? undefined;
}

/**
 * Bring stored decisions in line with the current overlaps. Idempotent.
 *  - HIGH overlaps routed to 'decision' with no decision yet → created (OPEN), pinned to hunk fps.
 *  - OPEN decisions follow their overlap's current fps (re-pin, no event).
 *  - DECIDED decisions whose pinned fps changed → STALE, unless one side already merged.
 *  - Decisions whose two sessions are both merged/abandoned → CLOSED.
 * Current fps come from the matching overlap's `fpsA`/`fpsB` (as set by findOverlaps), or from
 * `fp` on hunk objects in hunksA/hunksB; if the overlap is gone they come from
 * `fpsBySession[sessionId][path]` (or `fpsBySession[sessionId]` as a flat array) when given,
 * otherwise the side is treated as unchanged.
 * Returns { decisions (sorted by id), events: [{type:'created'|'stale'|'closed', decisionId}] }.
 */
export function reconcile(existing = [], overlaps = [], sessionsById = {}, fpsBySession = {}, now) {
  const byId = new Map(existing.map((d) => [d.id, d]));
  const events = [];

  // Group decision-worthy overlaps by decision id (several hunk pairs may share a pair+path).
  const groups = new Map();
  for (const o of overlaps) {
    if (o.severity !== 'HIGH' || o.route?.action !== 'decision' || o.a === o.b) continue;
    const id = decisionId(o.a, o.b, o.path, 'overlap');
    const swap = String(o.a) > String(o.b);
    const g = groups.get(id) ?? { o, fpsA: [], fpsB: [] };
    const oa = o.fpsA ?? hunkFps(o.hunksA);
    const ob = o.fpsB ?? hunkFps(o.hunksB);
    const [fa, fb] = swap ? [ob, oa] : [oa, ob];
    g.fpsA.push(...fa);
    g.fpsB.push(...fb);
    groups.set(id, g);
  }

  for (const id of [...groups.keys()].sort()) {
    if (byId.has(id)) continue;
    const { o, fpsA, fpsB } = groups.get(id);
    const sa = sessionsById[o.a];
    const sb = sessionsById[o.b];
    if (isDone(sa) || isDone(sb)) continue;
    const swap = String(o.a) > String(o.b);
    const d = createDecision({
      a: swap ? o.b : o.a,
      b: swap ? o.a : o.b,
      path: o.path,
      reason: 'overlap',
      fpsA,
      fpsB,
      owner: pickOwner(o.route, sa, sb),
      now,
    });
    byId.set(id, d);
    events.push({ type: 'created', decisionId: id });
  }

  for (const id of [...byId.keys()].sort()) {
    let d = byId.get(id);
    if (d.state === 'CLOSED') continue;
    if (isDone(sessionsById[d.a]) && isDone(sessionsById[d.b])) {
      byId.set(id, close(d, now));
      events.push({ type: 'closed', decisionId: id });
      continue;
    }
    if (d.reason !== 'overlap') continue;
    const g = groups.get(id);
    const fpsA = g ? g.fpsA : fallbackFps(d.pinned.a, fpsBySession, d.a, d.path);
    const fpsB = g ? g.fpsB : fallbackFps(d.pinned.b, fpsBySession, d.b, d.path);
    if (d.state === 'OPEN') {
      const repinA = fpsA != null && !sameSet(d.pinned.a, fpsA);
      const repinB = fpsB != null && !sameSet(d.pinned.b, fpsB);
      if (repinA || repinB) {
        d = { ...d, pinned: { a: repinA ? normFps(fpsA) : d.pinned.a, b: repinB ? normFps(fpsB) : d.pinned.b } };
        byId.set(id, d);
      }
    } else if (d.state === 'DECIDED') {
      // Once one side has merged the decision has been carried out: the other side rebasing onto
      // it (its lines change) is the expected follow-up, not a reason to re-ask the owner (D69).
      if (isDone(sessionsById[d.a]) || isDone(sessionsById[d.b])) continue;
      const next = checkStale(d, { fpsA, fpsB, now });
      if (next !== d) {
        byId.set(id, next);
        events.push({ type: 'stale', decisionId: id });
      }
    }
  }

  const decisions = [...byId.keys()].sort().map((k) => byId.get(k));
  return { decisions, events };
}
