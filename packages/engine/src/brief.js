// Briefing ranker (F9, NFR2): the radar, cut down to what one agent needs, ranked, ≤ ~300 tokens.
// Pure (D12): input is the GET /radar response (D33/D41 shape), output is plain text.
// Used by App 1's `airspace-brief` MCP tool and by the CLI. Metadata only (D5): paths,
// base line ranges, labels, issue keys, intents; never source lines.

export const BRIEF_MAX_TOKENS = 300;

const RANK = { DECISION_OPEN: 0, HIGH: 1, DECIDED: 2, MED: 3, POSSIBLE: 4, PLAN: 5, NEARBY: 6, LOW: 7, UNKNOWN: 8, OTHERS: 9 };
const SEV_ORDER = { HIGH: 0, MED: 1, POSSIBLE: 2, LOW: 3 };
const INTENT_MAX = 60;

/**
 * Conservative token estimate for English text with paths and keys: it over-counts rather
 * than under-counts (letters ≈ 1 token per 4, digits per 3, each symbol 1), and never
 * goes below chars / 3.5. Good enough to keep a budget; not a tokenizer.
 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  let n = 0;
  for (const m of s.matchAll(/[A-Za-z]+|\d+|[^\sA-Za-z\d]/g)) {
    const t = m[0];
    if (/^[A-Za-z]/.test(t)) n += Math.ceil(t.length / 4);
    else if (/^\d/.test(t)) n += Math.ceil(t.length / 3);
    else n += 1;
  }
  return Math.max(n, Math.ceil(s.length / 3.5));
}

const normBranch = (b) =>
  String(b ?? '')
    .trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .replace(/^origin\//, '');

const basePath = (h) => h.oldPath ?? h.path;

function splitPaths(paths) {
  if (paths == null || paths === '') return [];
  const list = Array.isArray(paths) ? paths : String(paths).split(',');
  return list.map((p) => String(p).trim().replace(/^\.\//, '')).filter(Boolean);
}

/** `src/` and `src` both match `src/a.c`; a file matches itself. */
function pathMatcher(paths) {
  if (!paths.length) return () => true;
  const dirs = paths.map((p) => p.replace(/\/+$/, ''));
  return (p) => p != null && dirs.some((d) => p === d || p.startsWith(`${d}/`));
}

function shorten(s, max) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Long paths keep their first directory and last two parts: `src/…/retry/backoff.c`. */
function shortPaths(line) {
  return line.replace(/[\w.@+-]+(?:\/[\w.@+-]+){3,}/g, (p) => {
    if (p.length <= 40) return p;
    const parts = p.split('/');
    return `${parts[0]}/…/${parts.slice(-2).join('/')}`;
  });
}

/** `line`, else with short paths, else clipped with "…", within `budget` tokens; null if hopeless. */
function fitLine(line, budget) {
  if (estimateTokens(line) <= budget) return line;
  const short = shortPaths(line);
  if (estimateTokens(short) <= budget) return short;
  if (budget < 12) return null;
  let n = Math.floor(budget * 3.5);
  let out = `${short.slice(0, n).trimEnd()}…`;
  while (n > 0 && estimateTokens(out) > budget) {
    n -= 4;
    out = `${short.slice(0, n).trimEnd()}…`;
  }
  return n > 0 ? out : null;
}

/** "bob-codex [AIR-9 feat/AIR-9-caps]", "(human)" when a person. */
function who(s) {
  if (!s) return 'an unknown session';
  const tags = [s.issueKey, s.branch].filter(Boolean).join(' ');
  return `${s.label || s.branch || s.id.slice(0, 8)}${s.kind === 'human' ? ' (human)' : ''}${tags ? ` [${tags}]` : ''}`;
}

const intentOf = (s) => (s?.intent ? ` "${shorten(s.intent, INTENT_MAX)}"` : '');

/** Base-coordinate line span of a session's hunks in one file: "lines 10-14", "line 3", "". */
function linesOf(session, path) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const h of session?.hunks ?? []) {
    if (basePath(h) !== path || !Number.isFinite(h.oldStart)) continue;
    lo = Math.min(lo, h.oldStart);
    hi = Math.max(hi, h.oldStart + Math.max(h.oldLen ?? 0, 1) - 1);
  }
  if (lo === Infinity) return '';
  return lo === hi ? ` line ${lo}` : ` lines ${lo}-${hi}`;
}

/** What a decided choice means for `me` (a or b of the decision). */
function choiceFor(d, meIsA, other) {
  const them = other?.branch || other?.label || 'the other session';
  switch (d.choice) {
    case 'A_FIRST':
      return meIsA ? `merge first, before ${them}` : `merge after ${them}`;
    case 'B_FIRST':
      return meIsA ? `merge after ${them}` : `merge first, before ${them}`;
    case 'DROP_A':
      return meIsA ? 'drop your change there' : `${them} drops its change; keep yours`;
    case 'DROP_B':
      return meIsA ? `${them} drops its change; keep yours` : 'drop your change there';
    case 'BOTH':
      return 'keep both; reconcile at merge';
    default:
      return 'decided';
  }
}

const pairKey = (a, b, path) => `${[a, b].sort().join('\u0000')}\u0000${path}`;

/**
 * brief(radar, {sessionId?, branch?, issueKey?, paths?, maxTokens?})
 *   → {text, tokens, truncated, omitted, subject: string[], overlaps, openDecisions}
 *
 * The subject is the session with `sessionId`, else the live session on `branch`, else every
 * live session on `issueKey`. With no subject, `paths` (array or comma-separated string)
 * lists who works there; with neither, it is a repo overview. Lines are ranked (open
 * decisions, HIGH, decided instructions, MED, POSSIBLE, merge position, others in the
 * paths, LOW, unknown branches) and added until `maxTokens`; the rest is counted in a
 * last "+N more" line.
 */
export function brief(radar, opts = {}) {
  const maxTokens = Number.isFinite(opts.maxTokens) && opts.maxTokens > 0 ? opts.maxTokens : BRIEF_MAX_TOKENS;
  const all = Array.isArray(radar?.sessions) ? radar.sessions : [];
  const live = all.filter((s) => !s.status || s.status === 'active');
  const byId = new Map(all.map((s) => [s.id, s]));
  const paths = splitPaths(opts.paths);
  const inPaths = pathMatcher(paths);

  // ---- subject ----
  let subject = [];
  if (opts.sessionId) subject = live.filter((s) => s.id === opts.sessionId);
  else if (opts.branch) subject = live.filter((s) => normBranch(s.branch) === normBranch(opts.branch));
  else if (opts.issueKey) subject = live.filter((s) => String(s.issueKey ?? '').toUpperCase() === String(opts.issueKey).toUpperCase());
  const asked = opts.sessionId || opts.branch || opts.issueKey;
  const S = new Set(subject.map((s) => s.id));
  const many = S.size > 1;
  const items = [];
  const add = (rank, sort, line) => items.push({ rank, sort, line });

  // ---- decisions on the subject (joined to their overlap line when there is one) ----
  const decisions = (Array.isArray(radar?.decisions) ? radar.decisions : []).filter((d) => d.state !== 'CLOSED');
  const decByPair = new Map();
  for (const d of decisions) if (d.reason !== 'cycle') decByPair.set(pairKey(d.a, d.b, d.path), d);
  const usedDecisions = new Set();

  const decisionNote = (d, meIsA, other) => {
    const ref = d.jiraKey ? `decision ${d.jiraKey}` : 'decision';
    if (d.state === 'DECIDED') return `${ref} DECIDED: ${choiceFor(d, meIsA, other)}`;
    const owner = d.owner ? 'owner asked' : 'no owner yet';
    return `${ref} ${d.state}, ${owner}: leave those lines until it is decided`;
  };

  // ---- overlaps ----
  const overlaps = Array.isArray(radar?.overlaps) ? radar.overlaps : [];
  const reported = new Set(); // sessions already named on an overlap line
  let overlapCount = 0;
  for (const o of overlaps) {
    const aIn = S.has(o.a);
    const bIn = S.has(o.b);
    if (S.size && !aIn && !bIn) continue;
    if (!S.size && !paths.length) {
      // Repo overview: only what needs attention.
      if (o.severity !== 'HIGH' && o.severity !== 'MED') continue;
    }
    const mine = S.size ? (aIn ? o.a : o.b) : o.a;
    const theirs = mine === o.a ? o.b : o.a;
    const myPath = mine === o.a ? o.path : (o.pathB ?? o.path);
    const theirPath = mine === o.a ? (o.pathB ?? o.path) : o.path;
    if (paths.length && !inPaths(myPath) && !inPaths(theirPath)) continue;
    const me = byId.get(mine);
    const other = byId.get(theirs);
    if (other && other.status && other.status !== 'active') continue;
    overlapCount += 1;
    const d = decByPair.get(pairKey(o.a, o.b, o.path));
    if (d) usedDecisions.add(d);
    reported.add(mine).add(theirs);
    const where = `${myPath}${theirPath !== myPath ? ` (theirs: ${theirPath})` : ''}`;
    let line;
    if (S.size === 1) {
      // Second person: what the other side is doing, and what to do about it.
      const rel = o.severity === 'HIGH' ? 'same lines as' : o.severity === 'MED' ? 'next to' : o.severity === 'POSSIBLE' ? 'possible interaction with' : 'same file as';
      const human = other?.kind === 'human' && me?.kind !== 'human' ? '; a human is editing: coordinate first' : '';
      const note = d ? ` · ${decisionNote(d, d.a === mine, other)}` : human;
      line = `- ${o.severity} ${where}: ${rel} ${who(other)}${linesOf(other, theirPath)}${intentOf(other)}${note}`;
    } else {
      // Third person (an issue's sessions, paths, the repo): both sides, no advice.
      const rel = o.severity === 'HIGH' ? 'same lines' : o.severity === 'MED' ? 'within 10 lines' : o.severity === 'POSSIBLE' ? 'possible interaction' : 'same file';
      const note = d ? ` · ${d.jiraKey ? `decision ${d.jiraKey}` : 'decision'} ${d.state}${d.state === 'DECIDED' && d.choice ? ` ${d.choice}` : ''}` : '';
      line = `- ${o.severity} ${where}: ${who(me)}${linesOf(me, myPath)} and ${who(other)}${linesOf(other, theirPath)}, ${rel}${note}`;
    }
    let rank = RANK[o.severity] ?? RANK.LOW;
    if (d && d.state !== 'DECIDED') rank = RANK.DECISION_OPEN;
    else if (d) rank = Math.min(rank, RANK.DECIDED);
    add(rank, `${SEV_ORDER[o.severity] ?? 9}${other?.kind === 'human' ? 0 : 1}${myPath}\u0000${who(other)}`, line);
  }

  // Decisions without an overlap line (cycles, or the overlap went away).
  for (const d of decisions) {
    if (usedDecisions.has(d)) continue;
    const members = d.members ?? [d.a, d.b];
    if (S.size && !members.some((m) => S.has(m))) continue;
    if (paths.length && !inPaths(d.path)) continue;
    if (!S.size && !paths.length && d.state === 'DECIDED') continue;
    const others = members.filter((m) => !S.has(m)).map((m) => byId.get(m)?.branch || byId.get(m)?.label || m.slice(0, 8));
    const ref = d.jiraKey ? `decision ${d.jiraKey}` : 'decision';
    const what = d.reason === 'cycle' ? `merge-order cycle with ${others.join(', ')}` : `${d.path ?? 'overlap'} with ${others.join(', ')}`;
    const mine = members.find((m) => S.has(m));
    const tail = d.state === 'DECIDED' ? `DECIDED: ${choiceFor(d, d.a === mine, byId.get(mine === d.a ? d.b : d.a))}` : `${d.state}: wait for the owner`;
    add(d.state === 'DECIDED' ? RANK.DECIDED : RANK.DECISION_OPEN, `${d.path ?? ''}`, `- ${ref}, ${what}: ${tail}`);
  }

  // ---- merge position ----
  const order = (Array.isArray(radar?.plan?.order) ? radar.plan.order : []).filter((id) => {
    const s = byId.get(id);
    return s && (!s.status || s.status === 'active');
  });
  if (S.size === 1) {
    const [me] = S;
    const at = order.indexOf(me);
    if (at >= 0 && order.length > 1) {
      const touching = new Set(overlaps.filter((o) => (o.a === me || o.b === me) && o.severity !== 'LOW').map((o) => (o.a === me ? o.b : o.a)));
      const before = order.slice(0, at).filter((id) => touching.has(id)).map((id) => byId.get(id)?.branch || id.slice(0, 8));
      const after = before.length ? `after ${before.join(', ')}` : 'nothing that overlaps you merges before you';
      add(RANK.PLAN, '', `- Merge plan: ${at + 1} of ${order.length}; ${after}`);
    }
  } else if (!S.size && !paths.length && order.length > 1) {
    add(RANK.PLAN, '', `- Merge plan: ${order.map((id) => byId.get(id)?.branch || id.slice(0, 8)).join(' → ')}`);
  }

  // ---- others working in the asked paths (no overlap with the subject) ----
  if (paths.length) {
    for (const s of live) {
      if (S.has(s.id) || reported.has(s.id)) continue;
      const files = [...new Set((s.hunks ?? []).map(basePath).filter(inPaths))].sort();
      if (!files.length) continue;
      const shown = files.slice(0, 2).map((f) => `${f}${linesOf(s, f)}`).join(', ');
      const more = files.length > 2 ? ` +${files.length - 2} files` : '';
      add(RANK.NEARBY, `${s.kind === 'human' ? 0 : 1}${files[0]}`, `- Also here: ${who(s)}${intentOf(s)}: ${shown}${more}`);
    }
  }

  // ---- unknown activity (pushed branches without a session) ----
  const unknown = Array.isArray(radar?.unknown) ? radar.unknown.map((u) => u.branch).filter(Boolean) : [];
  if (unknown.length) {
    add(RANK.UNKNOWN, '', `- Pushed without Airspace (unknown changes): ${unknown.slice(0, 3).join(', ')}${unknown.length > 3 ? ` +${unknown.length - 3}` : ''}`);
  }

  // ---- header ----
  let head;
  const openCount = decisions.filter(
    (d) => d.state !== 'DECIDED' && (!S.size || (d.members ?? [d.a, d.b]).some((m) => S.has(m))) && (!paths.length || (d.path != null && inPaths(d.path))),
  ).length;
  const counts = `${overlapCount} overlap${overlapCount === 1 ? '' : 's'}, ${openCount} open decision${openCount === 1 ? '' : 's'}`;
  if (S.size === 1) head = `Airspace brief for ${who(subject[0])}: ${counts}`;
  else if (S.size > 1) head = `Airspace brief for ${shorten(opts.issueKey, 40)} (${S.size} sessions): ${counts}`;
  else if (asked) head = `Airspace: no live session for ${opts.sessionId ? `session ${String(opts.sessionId).slice(0, 8)}` : opts.branch ? `branch ${shorten(normBranch(opts.branch), 80)}` : shorten(opts.issueKey, 40)}; declare one first${paths.length ? `. In ${shorten(paths.join(', '), 80)}: ${counts}` : ''}`;
  else if (paths.length) head = `Airspace: who works in ${shorten(paths.join(', '), 80)}: ${counts}`;
  else head = `Airspace: ${live.length} live session${live.length === 1 ? '' : 's'}, ${counts}`;
  // The header echoes caller input and session labels: it must never eat the budget.
  while (estimateTokens(head) > Math.floor(maxTokens / 2) && head.length > 24) head = shorten(head, Math.floor(head.length * 0.8));
  if (!S.size && !paths.length && !asked && live.length) {
    const rest = live.length;
    add(RANK.OTHERS, '', `- Live: ${live.slice(0, 4).map((s) => s.branch || s.label).join(', ')}${rest > 4 ? ` +${rest - 4}` : ''}`);
  }
  if (!items.length) {
    const quiet = S.size || paths.length ? 'Nothing nearby: no overlaps, no open decisions.' : 'Nothing to report.';
    items.push({ rank: 0, sort: '', line: `- ${quiet}` });
  }

  // ---- rank and fit the budget ----
  items.sort((x, y) => x.rank - y.rank || (x.sort < y.sort ? -1 : x.sort > y.sort ? 1 : 0));
  const lines = [head];
  let used = estimateTokens(head);
  let omitted = 0;
  const footer = (n) => `+${n} more: airspace status (or airspace-check with paths)`;
  const reserve = estimateTokens(footer(items.length)) + 1;
  for (let i = 0; i < items.length; i++) {
    const last = i === items.length - 1;
    const room = maxTokens - used - (last ? 0 : reserve);
    // The most important line must not vanish into "+1 more": shorten it to fit.
    const line = i === 0 ? fitLine(items[i].line, room - 1) : items[i].line;
    const cost = line == null ? Infinity : estimateTokens(line) + 1;
    if (used + cost + (last ? 0 : reserve) <= maxTokens) {
      lines.push(line);
      used += cost;
    } else {
      omitted = items.length - i;
      break;
    }
  }
  if (omitted) lines.push(footer(omitted));
  const text = lines.join('\n');
  return { text, tokens: estimateTokens(text), truncated: omitted > 0, omitted, subject: [...S], overlaps: overlapCount, openDecisions: openCount };
}
