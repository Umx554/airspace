// mergeplan.js — merge order across sessions (ARCHITECTURE §6). Pure and deterministic.
//
// Node = active session (not merged, not abandoned). Edge X→Y (X merges first) for every pair
// with a HIGH or MED overlap. Direction: DECIDED decision (A_FIRST/B_FIRST) > fewer linesChanged
// > earlier startedAt > smaller id. A DECIDED DROP_x removes all of session x's edges.
// A DECIDED cycle decision breaks its cycle: A_FIRST/B_FIRST remove the in-cycle edges into the
// chosen session, BOTH removes all in-cycle edges, DROP_x removes x's edges.

import { createDecision, isDone } from './decisions.js';

const PLAN_SEVERITIES = new Set(['HIGH', 'MED']);

const byStr = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

function latestDecided(list) {
  return [...list].sort((x, y) => (y.decidedAt ?? 0) - (x.decidedAt ?? 0) || byStr(x.id, y.id))[0];
}

function heuristic(sa, sb) {
  const la = sa.linesChanged ?? 0;
  const lb = sb.linesChanged ?? 0;
  if (la !== lb) return la < lb ? [sa.id, sb.id, 'fewer-lines'] : [sb.id, sa.id, 'fewer-lines'];
  const ta = sa.startedAt ?? 0;
  const tb = sb.startedAt ?? 0;
  if (ta !== tb) return ta < tb ? [sa.id, sb.id, 'earlier-start'] : [sb.id, sa.id, 'earlier-start'];
  return byStr(sa.id, sb.id) <= 0 ? [sa.id, sb.id, 'id'] : [sb.id, sa.id, 'id'];
}

/** Tarjan SCC over sorted adjacency (deterministic). Returns components, each sorted by id. */
function tarjan(nodes, adj) {
  let index = 0;
  const idx = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const comps = [];
  const strong = (v) => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v)) {
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), idx.get(w)));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      comps.push(comp.sort(byStr));
    }
  };
  for (const v of nodes) if (!idx.has(v)) strong(v);
  return comps;
}

function analyse(nodes, edges) {
  const adj = new Map(nodes.map((n) => [n, []]));
  for (const e of edges) adj.get(e.from).push(e.to);
  for (const list of adj.values()) list.sort(byStr);
  const comps = tarjan(nodes, adj);
  const compOf = new Map();
  comps.forEach((c, i) => c.forEach((n) => compOf.set(n, i)));
  const cycles = comps.filter((c) => c.length > 1).sort((x, y) => byStr(x[0], y[0]));

  // Kahn over the condensation; ready components ordered by their smallest id.
  const indeg = comps.map(() => 0);
  const out = comps.map(() => new Set());
  for (const e of edges) {
    const cf = compOf.get(e.from);
    const ct = compOf.get(e.to);
    if (cf !== ct && !out[cf].has(ct)) {
      out[cf].add(ct);
      indeg[ct]++;
    }
  }
  const ready = comps.map((_, i) => i).filter((i) => indeg[i] === 0);
  const order = [];
  while (ready.length) {
    ready.sort((x, y) => byStr(comps[x][0], comps[y][0]));
    const c = ready.shift();
    order.push(...comps[c]);
    for (const t of out[c]) if (--indeg[t] === 0) ready.push(t);
  }
  return { order, cycles };
}

/**
 * buildPlan(sessions, overlaps, decisions) → { order, edges:[{from,to,why}], cycles }.
 * `why` is 'decision' | 'fewer-lines' | 'earlier-start' | 'id'.
 */
export function buildPlan(sessions = [], overlaps = [], decisions = []) {
  const active = new Map();
  for (const s of sessions) if (s && !isDone(s)) active.set(s.id, s);
  const nodes = [...active.keys()].sort(byStr);

  const decided = decisions.filter((d) => d.state === 'DECIDED');
  const dropped = new Set();
  for (const d of decided) {
    if (d.choice === 'DROP_A') dropped.add(d.a);
    if (d.choice === 'DROP_B') dropped.add(d.b);
  }

  const pairDecisions = new Map();
  for (const d of decided) {
    if (d.reason !== 'overlap' || (d.choice !== 'A_FIRST' && d.choice !== 'B_FIRST')) continue;
    const key = [d.a, d.b].sort(byStr).join('\0');
    pairDecisions.set(key, [...(pairDecisions.get(key) ?? []), d]);
  }

  const pairs = new Map();
  for (const o of overlaps) {
    if (!PLAN_SEVERITIES.has(o.severity) || o.a === o.b) continue;
    if (!active.has(o.a) || !active.has(o.b)) continue;
    if (dropped.has(o.a) || dropped.has(o.b)) continue;
    const [x, y] = [o.a, o.b].sort(byStr);
    pairs.set(`${x}\0${y}`, [x, y]);
  }

  let edges = [];
  for (const [key, [x, y]] of pairs) {
    const d = pairDecisions.has(key) ? latestDecided(pairDecisions.get(key)) : null;
    if (d) {
      const first = d.choice === 'A_FIRST' ? d.a : d.b;
      edges.push({ from: first, to: first === x ? y : x, why: 'decision' });
    } else {
      const [from, to, why] = heuristic(active.get(x), active.get(y));
      edges.push({ from, to, why });
    }
  }

  // Decided cycle decisions break their cycle.
  for (const d of decided) {
    if (d.reason !== 'cycle') continue;
    const members = new Set(d.members ?? [d.a, d.b]);
    const inCycle = (e) => members.has(e.from) && members.has(e.to);
    if (d.choice === 'A_FIRST' || d.choice === 'B_FIRST') {
      const first = d.choice === 'A_FIRST' ? d.a : d.b;
      edges = edges.filter((e) => !(inCycle(e) && e.to === first));
    } else if (d.choice === 'BOTH') {
      edges = edges.filter((e) => !inCycle(e));
    }
  }

  edges.sort((p, q) => byStr(p.from, q.from) || byStr(p.to, q.to));
  const { order, cycles } = analyse(nodes, edges);
  return { order, edges, cycles };
}

/** One OPEN reason:'cycle' decision per cycle; `members` lists every session in the cycle. */
export function cycleDecisions(cycles = [], now, { owner } = {}) {
  return cycles
    .filter((c) => c.length > 1)
    .map((c) => {
      const members = [...c].sort(byStr);
      const d = createDecision({
        a: members[0],
        b: members[1],
        path: `cycle:${members.join(',')}`,
        reason: 'cycle',
        owner,
        now,
      });
      return { ...d, members };
    });
}

/** Direct predecessors of `sessionId` in the plan (sessions that must merge first), sorted. */
export function mustMergeFirst(plan, sessionId) {
  const preds = new Set();
  for (const e of plan?.edges ?? []) if (e.to === sessionId) preds.add(e.from);
  return [...preds].sort(byStr);
}
