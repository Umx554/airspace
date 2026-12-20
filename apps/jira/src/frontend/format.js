// Pure formatting helpers for the Airspace Jira UI (UI Kit). Plain JS, no JSX, no I/O, so
// node --test can cover them without a build step. Wording rules (PRD principles):
// never say "all clear", always mention unknown activity, POSSIBLE means "maybe".

/** "just now", "45 s ago", "3 min ago", "2 h ago", "3 d ago"; "never" for null. */
export function relativeTime(ms, now = Date.now()) {
  if (ms === null || ms === undefined || ms === '' || !Number.isFinite(Number(ms))) return 'never';
  const diff = Math.round((now - Number(ms)) / 1000);
  if (diff < 10) return 'just now';
  if (diff < 60) return `${diff} s ago`;
  const min = Math.floor(diff / 60);
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

const SEVERITY = {
  HIGH: { appearance: 'removed', label: 'HIGH', rank: 0, help: 'Both sides changed the same lines' },
  MED: { appearance: 'moved', label: 'MED', rank: 1, help: 'Changes within 10 lines of each other' },
  POSSIBLE: { appearance: 'new', label: 'possible', rank: 2, help: 'Both sides changed a shared name: maybe a silent conflict, maybe nothing' },
  LOW: { appearance: 'default', label: 'LOW', rank: 3, help: 'Same file, far apart (radar only)' },
};

/** Lozenge appearance: HIGH red, MED yellow, POSSIBLE purple, LOW grey. */
export function severityAppearance(sev) {
  return (SEVERITY[sev] || SEVERITY.LOW).appearance;
}
export function severityLabel(sev) {
  return SEVERITY[sev] ? SEVERITY[sev].label : String(sev || 'unknown');
}
export function severityHelp(sev) {
  return SEVERITY[sev] ? SEVERITY[sev].help : '';
}
/** Sort overlaps worst first, then by path. Returns a new array. */
export function sortOverlaps(overlaps = []) {
  const r = (s) => (SEVERITY[s] ? SEVERITY[s].rank : 9);
  return [...overlaps].sort((x, y) => r(x.severity) - r(y.severity) || String(x.path).localeCompare(String(y.path)));
}

/** "18-24" -> "lines 18–24"; "18-18" or "18" -> "line 18"; empty -> "". */
export function lineRange(lines) {
  if (lines === null || lines === undefined || lines === '') return '';
  const m = String(lines).trim().match(/^(\d+)\s*(?:[-–]\s*(\d+))?$/);
  if (!m) return `lines ${lines}`;
  const [, s, e] = m;
  if (!e || e === s) return `line ${s}`;
  return `lines ${s}–${e}`;
}

/** Short human name of a session ref: "label (branch)". */
export function refName(ref) {
  if (!ref) return 'unknown session';
  const label = ref.label || ref.id || 'session';
  return ref.branch ? `${label} (${ref.branch})` : label;
}

/** Agent = purple, human = blue. */
export function kindAppearance(kind) {
  return kind === 'agent' ? 'new' : 'inprogress';
}
export function kindLabel(kind) {
  return kind === 'agent' ? 'agent' : 'human';
}

const FALLBACK_CHOICES = {
  A_FIRST: (a) => `${a} merges first`,
  B_FIRST: (a, b) => `${b} merges first`,
  KEEP_A: (a) => `Keep ${a}'s change`,
  KEEP_B: (a, b) => `Keep ${b}'s change`,
  DROP_A: (a) => `Drop ${a}'s change`,
  DROP_B: (a, b) => `Drop ${b}'s change`,
  BOTH: () => 'Keep both, coordinate',
  OTHER: () => 'Something else (add a note)',
};

/**
 * Plain-words label for a decision choice. Prefers the backend's options[] label, falls back to
 * a generic sentence using the session labels.
 */
export function optionLabel(choice, decision) {
  const opt = decision && Array.isArray(decision.options) ? decision.options.find((o) => o.choice === choice) : null;
  if (opt && opt.label) return opt.label;
  const a = (decision && decision.a && (decision.a.label || decision.a.branch)) || 'A';
  const b = (decision && decision.b && (decision.b.label || decision.b.branch)) || 'B';
  const f = FALLBACK_CHOICES[choice];
  return f ? f(a, b) : String(choice || 'no choice');
}

const DECISION_STATE = {
  OPEN: { appearance: 'moved', label: 'needs a decision' },
  DECIDED: { appearance: 'success', label: 'decided' },
  STALE: { appearance: 'removed', label: 'stale: decide again' },
  CLOSED: { appearance: 'default', label: 'closed' },
};
export function decisionStateAppearance(state) {
  return (DECISION_STATE[state] || DECISION_STATE.CLOSED).appearance;
}
export function decisionStateLabel(state) {
  return DECISION_STATE[state] ? DECISION_STATE[state].label : String(state || '').toLowerCase();
}
/** A decision needs input when it is OPEN or STALE. */
export function needsDecision(d) {
  return !!d && (d.state === 'OPEN' || d.state === 'STALE');
}
/** Open/stale first (escalated first among them), then decided, then closed. */
export function sortDecisions(decisions = []) {
  const rank = (d) => (needsDecision(d) ? (d.escalated ? 0 : 1) : d.state === 'DECIDED' ? 2 : 3);
  return [...decisions].sort((x, y) => rank(x) - rank(y) || (x.createdAt || 0) - (y.createdAt || 0));
}

const STATUS = { active: 'success', expired: 'default', merged: 'inprogress', abandoned: 'removed' };
export function sessionStatusAppearance(status) {
  return STATUS[status] || 'default';
}

/** One sentence under a merge-plan step. */
export function planStepText(step) {
  const blockers = (step && step.blockedBy) || [];
  if (!blockers.length) return 'Not blocked by anyone Airspace can see.';
  const names = blockers.map(refName).join(', ');
  const why = step.reason === 'decision' ? ' (set by a decision)' : step.reason === 'heuristic' ? ' (suggested: smaller change first)' : '';
  return `Blocked by ${names}${why}.`;
}

export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * Headline for the radar. Honest: counts what Airspace can see and always says what it cannot.
 * Never says "all clear".
 */
export function summaryText(view) {
  const sessions = (view && view.sessions) || [];
  const overlaps = (view && view.overlaps) || [];
  const decisions = (view && view.decisions) || [];
  const active = sessions.filter((s) => s.status === 'active').length;
  const open = decisions.filter(needsDecision).length;
  const high = overlaps.filter((o) => o.severity === 'HIGH').length;
  const possible = overlaps.filter((o) => o.severity === 'POSSIBLE').length;
  const parts = [plural(active, 'active session'), plural(overlaps.length, 'overlap')];
  if (high) parts.push(`${high} HIGH`);
  if (possible) parts.push(`${possible} possible`);
  const head = `${parts.join(', ')}; ${open ? `${plural(open, 'decision')} waiting` : 'no decisions waiting'}.`;
  return `${head} Airspace only sees work that reports to it; other activity may exist.`;
}

export function shortSha(sha) {
  return sha ? String(sha).slice(0, 7) : '';
}

/** Textarea text (one glob per line) -> trimmed, de-duplicated, non-empty, no # comments. */
export function parseGlobs(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const g = raw.trim();
    if (!g || g.startsWith('#') || out.includes(g)) continue;
    out.push(g);
  }
  return out;
}
export function globsToText(globs) {
  return (globs || []).join('\n');
}

/**
 * Validate the settings form. Returns {ok:true, settings} or {ok:false, error}. The backend
 * validates again; this only gives quick feedback.
 */
export function settingsFromForm(form) {
  const timeout = Number(form.sessionTimeoutMin);
  const stale = Number(form.staleAfterMin);
  if (!Number.isInteger(timeout) || timeout < 1) return { ok: false, error: 'Session timeout must be a whole number of minutes (1 or more).' };
  if (!Number.isInteger(stale) || stale < 1) return { ok: false, error: 'Stale-after must be a whole number of minutes (1 or more).' };
  if (form.unknownPolicy !== 'ALLOW' && form.unknownPolicy !== 'BLOCK') return { ok: false, error: 'Unknown-activity policy must be ALLOW or BLOCK.' };
  return {
    ok: true,
    settings: { noiseGlobs: parseGlobs(form.noiseGlobs), sessionTimeoutMin: timeout, staleAfterMin: stale, unknownPolicy: form.unknownPolicy },
  };
}

/** True when a resolver error means "you are not a Jira admin". */
export function isAdminOnlyError(error) {
  return /admin/i.test(String(error || ''));
}

/** Normalise any resolver response (or thrown error) to {ok, error?, ...}. */
export function normalizeResult(res) {
  if (res instanceof Error) return { ok: false, error: res.message || 'Request failed.' };
  if (res && typeof res === 'object' && res.ok === true) return res;
  if (res && typeof res === 'object' && res.ok === false) return { ...res, error: res.error || 'Request failed.' };
  return { ok: false, error: 'Unexpected response from Airspace.' };
}
