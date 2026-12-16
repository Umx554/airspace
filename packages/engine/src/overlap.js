// overlap.js — deterministic overlap severity + routing (ARCHITECTURE §4).
//
// All hunk coordinates are merge-base coordinates (oldStart/oldLen). A hunk
// with oldLen 0 is an insertion *after* line oldStart (git convention), i.e. a
// point between two base lines.

export const SEVERITY = Object.freeze({ HIGH: 'HIGH', MED: 'MED', POSSIBLE: 'POSSIBLE', LOW: 'LOW' });

const RANK = { HIGH: 4, MED: 3, POSSIBLE: 2, LOW: 1 };

/** Base-side path of a hunk (renames: the old path is the merge-base path). */
function basePath(h) {
  return h.oldPath ?? h.path;
}

function sameFile(a, b) {
  return basePath(a) === basePath(b) || a.path === b.path;
}

// Hunk as an interval over line *boundaries* (boundary k = between line k and
// k+1). A modified/deleted range lines lo..hi spans boundaries [lo-1, hi]; an
// insertion after line k is the single boundary [k, k].
function span(h) {
  const start = Number(h.oldStart) || 0;
  const len = Number(h.oldLen) || 0;
  return len > 0 ? [start - 1, start + len - 1] : [start, start];
}

/**
 * Number of unchanged base lines strictly between two hunks' base ranges.
 * 0 when the ranges intersect or touch (adjacent lines, or an insertion at
 * the edge of / inside the other range) — git conflicts on those too.
 * Callers are expected to pass hunks of the same file.
 */
export function gap(a, b) {
  const [aLo, aHi] = span(a);
  const [bLo, bHi] = span(b);
  return Math.max(0, bLo - aHi, aLo - bHi);
}

function sharesId(a, b) {
  if (!a.ids?.length || !b.ids?.length) return false;
  const set = new Set(a.ids);
  return b.ids.some((id) => set.has(id));
}

function hasLines(h) {
  return (
    (h.added?.length ?? 0) > 0 ||
    (h.removed?.length ?? 0) > 0 ||
    (Number(h.oldLen) || 0) > 0 ||
    (Number(h.newLen) || 0) > 0 // metadata-only hunks (no source lines) still carry newLen
  );
}

/**
 * Severity of one hunk pair, or null when unrelated.
 * @param {object} hA
 * @param {object} hB
 * @param {{medGap?: number, sameBase?: boolean}} [opts]
 *   sameBase=false: the sessions have different merge bases, so line numbers
 *   are not comparable; same-file hunks are HIGH only on equal fingerprints,
 *   else LOW (ARCHITECTURE §4.1 fallback).
 * @returns {'HIGH'|'MED'|'POSSIBLE'|'LOW'|null}
 */
export function classify(hA, hB, { medGap = 10, sameBase = true } = {}) {
  if (hA.ws || hB.ws) return null;
  const same = sameFile(hA, hB);
  if (hA.binary || hB.binary) return same ? SEVERITY.LOW : null;
  const shared = sharesId(hA, hB);
  if (!same) return shared ? SEVERITY.POSSIBLE : null;
  // Pure renames (no line changes) only touch the file, not a region.
  if (hA.rename && !hasLines(hA)) return shared ? SEVERITY.POSSIBLE : SEVERITY.LOW;
  if (hB.rename && !hasLines(hB)) return shared ? SEVERITY.POSSIBLE : SEVERITY.LOW;
  if (!sameBase) {
    if (hA.fp && hA.fp === hB.fp) return SEVERITY.HIGH;
    return shared ? SEVERITY.POSSIBLE : SEVERITY.LOW;
  }
  const g = gap(hA, hB);
  if (g === 0) return SEVERITY.HIGH;
  if (g <= medGap) return SEVERITY.MED;
  return shared ? SEVERITY.POSSIBLE : SEVERITY.LOW;
}

function isHuman(s) {
  return s?.kind === 'human';
}

/**
 * Routing for one overlap (ARCHITECTURE §4.4–4.5).
 * @returns {{action:'radar'|'nudge'|'decision', nudge:string[],
 *            humanPriority?:{human:string, agent:string}, owner?:string|null}}
 */
export function route(overlap, sessA, sessB) {
  const ids = [sessA.id, sessB.id];
  let r;
  if (overlap.severity === SEVERITY.LOW) {
    r = { action: 'radar', nudge: [] };
  } else if (overlap.severity === SEVERITY.HIGH) {
    const sameTask = !!sessA.issueKey && sessA.issueKey === sessB.issueKey;
    r = sameTask ? { action: 'nudge', nudge: ids } : { action: 'decision', nudge: ids };
  } else {
    r = { action: 'nudge', nudge: ids };
  }
  const hA = isHuman(sessA);
  const hB = isHuman(sessB);
  let human = null;
  if (hA !== hB) {
    human = hA ? sessA : sessB;
    const agent = hA ? sessB : sessA;
    r.humanPriority = { human: human.id, agent: agent.id };
    // The agent yields: it is nudged "human is editing here" (never radar-only
    // for a nudge/decision), the human is not interrupted by the hook.
    if (r.action !== 'radar') r.nudge = [agent.id];
  }
  if (r.action === 'decision') r.owner = human?.lead ?? null;
  return r;
}

function fpsOf(hunks, indices) {
  return [...new Set(indices.map((i) => hunks[i]?.fp).filter((fp) => fp != null))].sort();
}

function compareOverlaps(x, y) {
  return (
    RANK[y.severity] - RANK[x.severity] ||
    (x.a < y.a ? -1 : x.a > y.a ? 1 : 0) ||
    (x.b < y.b ? -1 : x.b > y.b ? 1 : 0) ||
    (x.path < y.path ? -1 : x.path > y.path ? 1 : 0) ||
    ((x.pathB ?? '') < (y.pathB ?? '') ? -1 : (x.pathB ?? '') > (y.pathB ?? '') ? 1 : 0)
  );
}

/**
 * All overlaps between sessions: one per (session pair, file[, other file])
 * at the highest severity found, with the indices of the hunks that produced
 * that severity. Pair order is by session id (a < b); sessions sharing an id
 * never overlap with each other. Cross-file POSSIBLE overlaps carry `pathB`.
 * `fpsA`/`fpsB` are the sorted, de-duplicated fingerprints of hunksA/hunksB
 * (what decisions pin to; reconcile reads them).
 * @param {object[]} sessions
 * @param {{medGap?: number}} [opts]
 * @returns {object[]} sorted: severity desc, a, b, path, pathB
 */
export function findOverlaps(sessions, opts = {}) {
  const list = [...(sessions ?? [])].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const out = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const A = list[i];
      const B = list[j];
      if (A.id === B.id) continue;
      const sameBase = !A.baseSha || !B.baseSha || A.baseSha === B.baseSha;
      const byKey = new Map();
      (A.hunks ?? []).forEach((hA, ia) => {
        (B.hunks ?? []).forEach((hB, ib) => {
          const severity = classify(hA, hB, { ...opts, sameBase });
          if (!severity) return;
          const path = basePath(hA);
          const pathB = sameFile(hA, hB) ? undefined : basePath(hB);
          const key = `${path}\u0000${pathB ?? ''}`;
          let o = byKey.get(key);
          if (!o || RANK[severity] > RANK[o.severity]) {
            o = { a: A.id, b: B.id, path, ...(pathB ? { pathB } : {}), severity, hunksA: new Set(), hunksB: new Set() };
            byKey.set(key, o);
          }
          if (o.severity === severity) {
            o.hunksA.add(ia);
            o.hunksB.add(ib);
          }
        });
      });
      for (const o of byKey.values()) {
        o.hunksA = [...o.hunksA].sort((x, y) => x - y);
        o.hunksB = [...o.hunksB].sort((x, y) => x - y);
        // Fingerprints of those hunks, so decisions can be pinned without the hunks themselves.
        o.fpsA = fpsOf(A.hunks, o.hunksA);
        o.fpsB = fpsOf(B.hunks, o.hunksB);
        o.route = route(o, A, B);
        out.push(o);
      }
    }
  }
  return out.sort(compareOverlaps);
}
