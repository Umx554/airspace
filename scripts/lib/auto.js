// Automatic status posts (auto-update after commits/pushes, heartbeat at the end of a turn,
// session-end reminder) and hook output helpers. Pure functions (no I/O), unit-tested.
//
// Privacy (D5): auto posts carry only commit subjects (redacted, truncated), counts,
// short SHAs and branch names. Never diffs, file contents or file names.

export const AUTO_MIN_INTERVAL_S = 600; // at most one auto post per issue every 10 min
export const HEARTBEAT_INTERVAL_S = 1800; // keep-alive when nothing new for 30 min

/** Does a shell command run `git commit` or `git push` (also `git -C x commit`, `git commit -am`, chains)? */
export function isCommitOrPush(command) {
  const s = String(command || '');
  return /(^|[\s;&|(`$])git(\s+-[Cc]\s+\S+|\s+--?[\w-]+(=\S+)?)*\s+(commit|push)\b/.test(s);
}

/** Is this PostToolUse hook payload a (successful-looking) Bash git commit/push? */
export function hookWantsAutoUpdate(payload) {
  if (!payload || typeof payload !== 'object') return true; // no payload: called by hand / another tool
  if (payload.tool_name && payload.tool_name !== 'Bash') return false;
  const cmd = payload.tool_input?.command;
  if (cmd === undefined) return true;
  return isCommitOrPush(cmd);
}

const SECRET_RES = [
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bATATT[A-Za-z0-9_=-]{20,}\b/g,
  /\b(?:eyJ)[A-Za-z0-9_-]{20,}\.[A-Za-z0-9._-]+\b/g, // JWT
  /\bhttps?:\/\/[^\s]*[?&](?:token|key|secret|sig|signature|auth)=[^\s]*/gi,
  /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}/g, // long opaque strings
];

/** Remove anything that looks like a credential; collapse whitespace; neutralise HTML comments. */
export function redact(s) {
  let t = String(s || '');
  for (const re of SECRET_RES) t = t.replace(re, '[redacted]');
  return t.replace(/<!--|-->/g, '').replace(/\s+/g, ' ').trim();
}

const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Issue number for a branch: `issue-12-…` → 12; `p1.2-slug` → open issue titled "P1.2 …". */
export function issueFromBranch(branch, issues = []) {
  const b = String(branch || '');
  const direct = b.match(/^issue-(\d+)(?:-|$)/);
  if (direct) return Number(direct[1]);
  const m = b.match(/^([pg])(\d+(?:\.\d+)?)(?:-|$)/i);
  if (!m) return null;
  const prefix = `${m[1].toUpperCase()}${m[2]} `;
  const hit = (issues || []).find((i) => String(i.title || '').toUpperCase().startsWith(prefix));
  return hit ? hit.number : null;
}

/** Dedupe key: what an auto post describes (HEAD + whether anything is still unpushed). */
export const autoKey = (facts) => `${facts.sha}|${facts.unpushed > 0 ? 'local' : 'pushed'}`;

/**
 * Should an automatic post go out now?
 * mode: 'commit' (after commit/push) | 'heartbeat' (end of turn) | 'session-end'
 * state: { key, at (ms), endKey } for this issue (or {}), facts: { sha, pushed, unpushed, ... }
 */
export function decideAuto({ mode, state = {}, facts, now = Date.now(), minInterval = AUTO_MIN_INTERVAL_S, heartbeatInterval = HEARTBEAT_INTERVAL_S }) {
  if (!facts || !facts.sha) return { post: false, reason: 'no commit' };
  const key = autoKey(facts);
  const since = state.at ? (now - state.at) / 1000 : Infinity;
  if (mode === 'session-end') {
    if (!(facts.unpushed > 0)) return { post: false, reason: 'nothing unpushed' };
    if (state.endKey === key) return { post: false, reason: 'already reminded' };
    return { post: true, reason: 'unpushed work at session end' };
  }
  const changed = state.key !== key;
  if (mode === 'commit') {
    if (!changed) return { post: false, reason: 'duplicate (already posted this SHA)' };
    if (since < minInterval) return { post: false, reason: `throttled (${Math.round(since)}s < ${minInterval}s)` };
    return { post: true, reason: 'new commits' };
  }
  if (mode === 'heartbeat') {
    if (since < minInterval) return { post: false, reason: `throttled (${Math.round(since)}s < ${minInterval}s)` };
    if (changed) return { post: true, reason: 'new commits', changed: true };
    if (since >= heartbeatInterval) return { post: true, reason: 'keep-alive', changed: false };
    return { post: false, reason: 'nothing new' };
  }
  return { post: false, reason: `unknown mode ${mode}` };
}

const pushState = (f) => (f.upstream ? (f.unpushed > 0 ? `⚠ ${f.unpushed} unpushed` : '✓ pushed') : `⚠ not pushed (no upstream)${f.unpushed ? `, ${f.unpushed} local commit(s)` : ''}`);

/**
 * Text of an automatic post. facts: { branch, sha, pushed, upstream, unpushed, filesTouched, dirtyCount, branchCommits }
 * commits: [{ sha, subject }] new since the last auto post (newest first).
 */
export function formatAuto({ mode, n, facts, commits = [], decision = {} }) {
  const at = `\`${facts.branch}\` @ ${facts.sha}`;
  const counts = `${facts.branchCommits ?? '?'} commit(s) on branch, ${facts.filesTouched ?? 0} file(s) touched${facts.dirtyCount ? `, ${facts.dirtyCount} uncommitted` : ''}`;
  if (mode === 'session-end') {
    return `⏸ Session ended on #${n}: ${facts.unpushed} unpushed commit(s) on ${at} (${counts}). Not pushed automatically; the holder should push or hand off.`;
  }
  const list = commits.slice(0, 5).map((c) => `- ${c.sha} ${trunc(redact(c.subject), 72)}`);
  if (commits.length > 5) list.push(`- … ${commits.length - 5} more`);
  if (mode === 'heartbeat' && !decision.changed) {
    return `💓 Still working on #${n} · ${at} · ${counts} · ${pushState(facts)}`;
  }
  const head = `${mode === 'heartbeat' ? '💓' : '⚙'} Auto-update #${n}: ${commits.length ? `${commits.length} new commit(s)` : 'pushed'} on ${at} · ${counts} · ${pushState(facts)}`;
  return [head, ...list].join('\n');
}

/** JSON a Claude Code hook prints to add context to the model (PostToolUse/UserPromptSubmit/SessionStart). */
export function hookOutput(event, text) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: String(text) } });
}
