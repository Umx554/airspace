// Turn raw GitHub REST responses into structured inbox events and a compact digest.
// Pure functions (no I/O) so they can be unit-tested with fixtures.

import { parseFooter, summarize, agentFromPrefix, isAddressedTo } from './msg.js';

export const ACTIVITY_LOG_MARKER = '<!-- activity-log -->';
const STATUS_RE = /^(status:|needs:owner)/;

const num = (url) => {
  const m = String(url || '').match(/\/issues\/(\d+)$/);
  return m ? Number(m[1]) : null;
};
const labelNames = (it) => (it.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
const ge = (a, b) => !!a && String(a) >= String(b);

export function findBusNumber(issues) {
  const bus = (issues || []).find((i) => !i.pull_request && /Agent Bus/i.test(i.title || ''));
  return bus ? bus.number : null;
}

/**
 * data: { issues, comments, runs, needsOwner, board } (REST shapes; any may be missing)
 * ctx:  { me, ghUser, since, busNumber }
 */
export function buildEvents(data, ctx) {
  const { me, ghUser, since } = ctx;
  const issues = data.issues || [];
  const titles = new Map();
  for (const list of [issues, data.needsOwner || [], data.board || []]) for (const i of list) titles.set(i.number, i.title);
  const busNumber = ctx.busNumber || findBusNumber(issues) || findBusNumber(data.board) || null;

  const events = [];
  const commented = new Set();

  for (const c of data.comments || []) {
    if (!ge(c.created_at, since)) continue; // edits of old comments (e.g. activity log) are skipped
    const body = c.body || '';
    if (body.includes(ACTIVITY_LOG_MARKER)) continue;
    const meta = parseFooter(body);
    if (meta?.type === 'activity-log') continue;
    const agent = meta?.agent || agentFromPrefix(body);
    if (me && agent === me) continue; // my own post
    const issue = num(c.issue_url);
    commented.add(issue);
    events.push({
      kind: 'comment',
      ts: c.created_at,
      issue,
      title: titles.get(issue) || null,
      bus: !!busNumber && issue === busNumber,
      actor: c.user?.login || null,
      agent: agent || null,
      msgType: meta?.type || null,
      to: meta?.to || null,
      forMe: isAddressedTo(body, meta, me, ghUser),
      meta: meta || null,
      text: summarize(body),
      url: c.html_url || null,
    });
  }

  for (const i of issues) {
    if (busNumber && i.number === busNumber) continue;
    const isPr = !!i.pull_request;
    let action = null;
    if (isPr && ge(i.pull_request.merged_at, since)) action = 'merged';
    else if (ge(i.closed_at, since)) action = 'closed';
    else if (ge(i.created_at, since)) action = 'opened';
    else if (!commented.has(i.number)) action = 'updated';
    if (!action) continue;
    events.push({
      kind: isPr ? 'pr' : 'issue',
      ts: i.updated_at,
      issue: i.number,
      title: i.title,
      action,
      actor: i.user?.login || null,
      labels: labelNames(i).filter((l) => STATUS_RE.test(l)),
      assignees: (i.assignees || []).map((a) => a.login),
      forMe: false,
      url: i.html_url || null,
    });
  }

  const runs = Array.isArray(data.runs) ? data.runs : data.runs?.workflow_runs || [];
  for (const r of runs) {
    if (r.conclusion !== 'failure' || !ge(r.created_at, since)) continue;
    events.push({
      kind: 'ci',
      ts: r.created_at,
      name: r.name,
      branch: r.head_branch,
      sha: (r.head_sha || '').slice(0, 7),
      actor: r.actor?.login || r.triggering_actor?.login || null,
      forMe: false,
      url: r.html_url || null,
    });
  }

  events.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  const needsOwner = (data.needsOwner || []).map((i) => ({ issue: i.number, title: i.title, url: i.html_url || null }));
  const board = (data.board || [])
    .filter((i) => !i.pull_request)
    .map((i) => ({ issue: i.number, title: i.title, assignees: (i.assignees || []).map((a) => a.login), labels: labelNames(i).filter((l) => STATUS_RE.test(l)) }))
    .sort((a, b) => a.title.localeCompare(b.title, 'en', { numeric: true }));
  return { busNumber, events, needsOwner, board };
}

const hhmm = (ts) => (ts ? `${String(ts).slice(5, 10)} ${String(ts).slice(11, 16)}Z` : '');
const short = (t, n = 60) => {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const ref = (e) => `#${e.issue}${e.title ? ' ' + short(e.title, 48) : ''}`;

function commentLine(e) {
  const who = e.agent ? `[agent:${e.agent}]` : `@${e.actor || '?'}`;
  const type = e.msgType && e.msgType !== 'update' ? `${e.msgType}: ` : '';
  return `${who} ${type}${e.text}`;
}

/** Compact digest (<= maxLines lines). opts: { me, repo, since, showBoard, all } */
export function formatDigest(result, opts = {}) {
  const { events, needsOwner, board } = result;
  const maxLines = opts.all ? Infinity : opts.maxLines || 40;
  const cap = (arr, n) => (opts.all ? arr : arr.slice(0, n));
  const out = [];
  out.push(`📡 Airspace inbox · agent:${opts.me || '?'} · ${opts.repo || '?'} · since ${hhmm(opts.since)}`);

  const forMe = events.filter((e) => e.forMe);
  const bus = events.filter((e) => e.kind === 'comment' && e.bus && !e.forMe);
  const ci = events.filter((e) => e.kind === 'ci');
  const items = events.filter((e) => e.kind === 'issue' || e.kind === 'pr');
  const comments = events.filter((e) => e.kind === 'comment' && !e.bus && !e.forMe);

  const section = (title, arr, n, fmt) => {
    if (!arr.length) return;
    out.push(`${title}${arr.length > n && !opts.all ? ` (${n} of ${arr.length})` : ''}:`);
    for (const e of cap(arr, n)) out.push(`  ${fmt(e)}`);
  };
  section('‼ For you', forMe, 8, (e) => `${e.bus ? 'bus' : ref(e)} ${hhmm(e.ts)} ${commentLine(e)}`);
  section('Agent Bus', bus, 6, (e) => `${hhmm(e.ts)} ${commentLine(e)}`);
  section('CI failures', ci, 3, (e) => `✖ ${e.name} on ${e.branch} (${e.sha}) ${e.url || ''}`.trim());
  section('Issues & PRs', items, 8, (e) => {
    const mark = { merged: '✔ merged', closed: '■ closed', opened: '+ opened', updated: '~ updated' }[e.action];
    const kind = e.kind === 'pr' ? 'PR ' : '';
    const extra = [e.labels?.length ? e.labels.join(',') : '', e.assignees?.length ? e.assignees.map((a) => '@' + a).join(' ') : ''].filter(Boolean).join(' ');
    return `${mark} ${kind}${ref(e)}${extra ? ' [' + extra + ']' : ''}`;
  });
  section('Comments', comments, 8, (e) => `${ref(e)} · ${commentLine(e)}`);
  if (needsOwner.length) {
    out.push(`Needs owner (${needsOwner.length}): ${cap(needsOwner, 6).map((n) => `#${n.issue} ${short(n.title, 30)}`).join(' · ')}`);
  }
  if (opts.showBoard && board.length) {
    out.push(`In progress (${board.length}):`);
    for (const b of cap(board, 10)) {
      const st = b.labels.filter((l) => l !== 'status:in-progress');
      out.push(`  #${b.issue} ${short(b.title, 50)}${b.assignees.length ? ' ' + b.assignees.map((a) => '@' + a).join(' ') : ''}${st.length ? ' [' + st.join(',') + ']' : ''}`);
    }
  }
  if (out.length === 1) out.push('  nothing new.');
  if (out.length > maxLines) {
    const hidden = out.length - (maxLines - 1);
    out.length = maxLines - 1;
    out.push(`  … ${hidden} more lines — run: scripts/agent inbox --all --since <ts>`);
  }
  return out.join('\n');
}

export function isEmpty(result) {
  return result.events.length === 0;
}

// ---------- presence ("who is active now") ----------
const BOT_AGENTS = new Set(['github-actions']);

/**
 * Active agents from recent agent-msg footers.
 * comments: REST issue comments (any order). opts: { me, busNumber, titles: Map|object, since }
 * Returns [{ agent, login, lastTs, lastType, auto, issue, title, posts }] most recent first.
 * `issue` is the agent's current task: the issue of its latest non-bus post, unless that post
 * released/handed it off (then null).
 */
export function buildPresence(comments, opts = {}) {
  const { me, busNumber, since } = opts;
  const titleOf = (n) => (opts.titles instanceof Map ? opts.titles.get(n) : opts.titles?.[n]) || null;
  const sorted = [...(comments || [])].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const by = new Map();
  for (const c of sorted) {
    if (since && !ge(c.created_at, since)) continue;
    const meta = parseFooter(c.body);
    if (!meta || BOT_AGENTS.has(meta.agent) || meta.type === 'activity-log') continue;
    if (me && meta.agent === me && !opts.includeMe) continue;
    const issue = num(c.issue_url);
    const bus = meta.bus || (!!busNumber && issue === busNumber);
    const p = by.get(meta.agent) || { agent: meta.agent, login: c.user?.login || null, issue: null, title: null, posts: 0 };
    p.lastTs = c.created_at;
    p.lastType = meta.type;
    p.auto = meta.auto || null;
    p.posts += 1;
    if (!bus && issue) {
      const gone = meta.type === 'release' || meta.type === 'handoff';
      p.issue = gone ? null : issue;
      p.title = gone ? null : titleOf(issue);
    }
    by.set(meta.agent, p);
  }
  return [...by.values()].sort((a, b) => String(b.lastTs).localeCompare(String(a.lastTs)));
}

export function ago(ts, now = Date.now()) {
  const s = Math.max(0, Math.round((now - Date.parse(ts)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** One line per agent: "bob-cursor → #12 P1.2 fingerprint · update (commit) 14m ago". */
export function presenceLine(p, now = Date.now()) {
  const where = p.issue ? `#${p.issue}${p.title ? ' ' + short(p.title, 40) : ''}` : 'no task';
  const what = `${p.lastType}${p.auto ? ` (${p.auto})` : ''}`;
  return `${p.agent}${p.login ? ` (@${p.login})` : ''} → ${where} · ${what} ${ago(p.lastTs, now)}`;
}

/** Short "Active now" section (<= max lines + header), or '' when nobody is active. */
export function formatPresence(list, { max = 6, now = Date.now(), title = 'Active now (last 2h)' } = {}) {
  if (!list || !list.length) return '';
  const lines = [`${title}:`];
  for (const p of list.slice(0, max)) lines.push(`  ${presenceLine(p, now)}`);
  if (list.length > max) lines.push(`  … ${list.length - max} more — scripts/agent who`);
  return lines.join('\n');
}
