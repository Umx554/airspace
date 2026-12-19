// Implementation of scripts/agent (the bash wrapper picks Node and prints help).
// Talks to GitHub only through the `gh` CLI. See AGENTS.md for the protocol.

import { spawnSync, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatPost, sanitizeAgentName } from './msg.js';
import { enqueue, flush, pendingCount } from './outbox.js';
import { canClaim, claimWinner, branchName, activeClaims } from './claims.js';
import { buildEvents, formatDigest, isEmpty, findBusNumber, buildPresence, formatPresence, presenceLine } from './inbox.js';
import { decideAuto, formatAuto, hookOutput, hookWantsAutoUpdate, issueFromBranch, autoKey, AUTO_MIN_INTERVAL_S, HEARTBEAT_INTERVAL_S } from './auto.js';

const STATUSES = ['todo', 'in-progress', 'blocked', 'review', 'done', 'stale'];
const GH_ENV = { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1', CLICOLOR: '0', GH_PAGER: 'cat' };
const GH_TIMEOUT = Number(process.env.AGENT_GH_TIMEOUT_MS) || 15000;
const here = path.dirname(fileURLToPath(import.meta.url));

// ---------- small utils ----------
let silent = false; // hooks whose stdout must stay empty (PostToolUse/Stop/SessionEnd)
const out = (s) => {
  if (!silent) process.stdout.write(s + '\n');
};
const err = (s) => process.stderr.write(s + '\n');
class Exit extends Error {
  constructor(code, msg) {
    super(msg || `exit ${code}`);
    this.code = code;
  }
}
const die = (code, msg) => {
  throw new Exit(code, msg);
};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

// Some installs wrap gh in a shell script that lets a version manager print
// status lines on stdout before gh runs (e.g. "mise ~/.config/… tools: gh@…").
// That noise broke JSON parsing ("GitHub unreachable") and leaked into the
// gh login (and so the agent name). Drop such leading lines from gh output.
export function stripGhNoise(stdout) {
  const lines = String(stdout || '').split('\n');
  let i = 0;
  while (i < lines.length - 1 && /^mise(\s|:|$)/.test(lines[i])) i++;
  return lines.slice(i).join('\n');
}
const cleanOut = (cmd, s) => (cmd === 'gh' ? stripGhNoise(s) : s || '');

function run(cmd, args, { input, timeout = GH_TIMEOUT, cwd } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input, timeout, cwd, env: GH_ENV, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.status === 0, code: r.status, stdout: cleanOut(cmd, r.stdout), stderr: (r.stderr || '') + (r.error ? ` ${r.error.message}` : '') };
}

function runAsync(cmd, args, { timeout = GH_TIMEOUT } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout, env: GH_ENV, maxBuffer: 32 * 1024 * 1024 }, (e, stdout, stderr) => {
      resolve({ ok: !e, stdout: cleanOut(cmd, stdout), stderr: (stderr || '') + (e && !stderr ? e.message : '') });
    });
  });
}

const git = (args, o) => run('git', args, { timeout: 15000, ...o });

function parseJson(s, fallback = null) {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

const firstLine = (s) => String(s || '').trim().split('\n').filter(Boolean).slice(-1)[0] || 'unknown error';

/** Is this gh failure permanent (retrying won't help)? */
export function isPermanentGhError(stderr) {
  const s = String(stderr || '');
  if (/timed? ?out|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|network|connection|HTTP 5\d\d|rate limit|HTTP 429|HTTP 403.*rate/i.test(s)) return false;
  return /HTTP 404|HTTP 410|HTTP 422|Could not resolve to an? (Issue|PullRequest)|not found|no such|label .* not found/i.test(s);
}

// ---------- argument parsing ----------
const VALUE_FLAGS = new Set(['--force', '--plan', '--if-older-than', '--since', '--pr', '--done', '--remaining', '--test', '--files', '--to', '--limit', '--timeout', '--hook-json', '--interval', '--count', '--issue']);
export function parseArgs(argv) {
  const pos = [];
  const f = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const [k, inline] = a.split(/=(.*)/s, 2);
      const key = k.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (inline !== undefined) f[key] = inline;
      else if (VALUE_FLAGS.has(k)) f[key] = argv[++i] ?? '';
      else f[key] = true;
    } else pos.push(a);
  }
  return { pos, f };
}

export function issueNumber(s) {
  const m = String(s || '').match(/(?:^#?|\/issues\/|\/pull\/)(\d+)\/?$/);
  return m ? Number(m[1]) : null;
}

export function parseSince(s, now = Date.now()) {
  if (!s) return null;
  const m = String(s).match(/^(\d+)\s*([mhd])$/);
  if (m) return new Date(now - Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2]]).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function parseRemote(url) {
  const m = String(url || '').trim().match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

export function detectTool(env = process.env) {
  if (env.AGENT_TOOL) return env.AGENT_TOOL;
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude';
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT) return 'cursor';
  if (env.CODEX_SANDBOX || env.CODEX_SANDBOX_NETWORK_DISABLED || env.CODEX_MANAGED_BY_NPM) return 'codex';
  return 'agent';
}

// ---------- context ----------
function makeCtx() {
  const top = git(['rev-parse', '--show-toplevel']);
  if (!top.ok) die(1, 'scripts/agent must run inside the git clone');
  const root = top.stdout.trim();
  const gitDir = git(['rev-parse', '--absolute-git-dir'], { cwd: root }).stdout.trim() || path.join(root, '.git');
  const cd = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root });
  const commonDir = (cd.ok && cd.stdout.trim()) || gitDir;
  const remote = git(['remote', 'get-url', 'origin'], { cwd: root });
  const repo = process.env.AGENT_REPO || process.env.GH_REPO || (remote.ok ? parseRemote(remote.stdout) : null);
  const ctx = {
    root,
    gitDir,
    commonDir,
    repo,
    owner: repo ? repo.split('/')[0] : null,
    host: os.hostname().split('.')[0],
    tool: detectTool(),
    outbox: path.join(commonDir, 'agent-outbox.jsonl'),
    _ghUser: undefined,
  };
  ctx.ghUser = () => {
    if (ctx._ghUser !== undefined) return ctx._ghUser;
    const cache = path.join(commonDir, 'agent-gh-user');
    let u = process.env.AGENT_GH_USER || '';
    if (!u) u = readFile(cache).trim();
    if (!u) {
      const r = run('gh', ['api', 'user', '--jq', '.login'], { timeout: 8000 });
      if (r.ok) {
        u = r.stdout.trim();
        writeFile(cache, u + '\n');
      }
    }
    return (ctx._ghUser = u || null);
  };
  ctx.agent = () => {
    if (ctx._agent) return ctx._agent;
    const fromFile = readFile(path.join(root, '.agent-name')).trim();
    const raw = process.env.AGENT_NAME || fromFile || `${ctx.ghUser() || os.userInfo().username}-${ctx.tool}`;
    return (ctx._agent = sanitizeAgentName(raw));
  };
  return ctx;
}

function readFile(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}
function writeFile(p, s) {
  try {
    fs.writeFileSync(p, s);
  } catch {
    /* state files are best effort */
  }
}

function authOk() {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return true;
  return run('gh', ['auth', 'token'], { timeout: 5000 }).ok;
}

function requireRepo(ctx) {
  if (!ctx.repo) die(1, 'No GitHub repo: add the `origin` remote (github.com/OWNER/REPO) or set AGENT_REPO=OWNER/REPO.');
}
function requireOnline(ctx) {
  requireRepo(ctx);
  if (!run('gh', ['--version'], { timeout: 5000 }).ok) die(1, 'gh CLI not found — install https://cli.github.com and run `gh auth login`.');
  if (!authOk()) die(1, 'gh is not authenticated — run `gh auth login`.');
}

// ---------- GitHub operations ----------
function busNumber(ctx, { lookup = true } = {}) {
  const cache = path.join(ctx.commonDir, 'agent-bus-issue');
  const cached = Number(readFile(cache).trim());
  if (cached) return cached;
  if (!lookup) return null;
  const r = run('gh', ['issue', 'list', '--repo', ctx.repo, '--label', 'agent-update', '--state', 'open', '--json', 'number,title', '--limit', '50'], { timeout: 10000 });
  const n = r.ok ? findBusNumber(parseJson(r.stdout, [])) : null;
  if (n) writeFile(cache, `${n}\n`);
  return n;
}

function sendEntry(ctx, e) {
  const repo = e.repo || ctx.repo;
  if (e.op === 'comment') {
    const n = e.issue === 'bus' ? busNumber(ctx) : e.issue;
    if (!n) return { ok: false, error: 'Agent Bus issue not found (run scripts/bootstrap-github.sh?)' };
    const r = run('gh', ['issue', 'comment', String(n), '--repo', repo, '--body-file', '-'], { input: e.body });
    if (r.ok) return { ok: true, url: r.stdout.trim() };
    if (e.issue === 'bus' && /404|not found|Could not resolve/i.test(r.stderr)) writeFile(path.join(ctx.commonDir, 'agent-bus-issue'), '');
    return { ok: false, permanent: isPermanentGhError(r.stderr), error: firstLine(r.stderr) };
  }
  if (e.op === 'edit') {
    const r = run('gh', ['issue', 'edit', String(e.issue), '--repo', repo, ...e.args]);
    return r.ok ? { ok: true } : { ok: false, permanent: isPermanentGhError(r.stderr), error: firstLine(r.stderr) };
  }
  return { ok: false, permanent: true, error: `unknown outbox op ${e.op}` };
}

async function flushOutbox(ctx, { quiet = false } = {}) {
  if (!fs.existsSync(ctx.outbox) && !fs.existsSync(`${ctx.outbox}.inflight`)) return { sent: 0, remaining: 0, dead: 0 };
  if (!ctx.repo || !authOk()) return { sent: 0, remaining: pendingCount(ctx.outbox), dead: 0, error: 'offline' };
  let r;
  try {
    r = await flush(ctx.outbox, async (e) => sendEntry(ctx, e));
  } catch (e) {
    return { sent: 0, remaining: pendingCount(ctx.outbox), dead: 0, error: e.message };
  }
  if (!quiet && (r.sent || r.dead)) err(`outbox: sent ${r.sent} queued post(s)${r.dead ? `, ${r.dead} moved to ${path.basename(ctx.outbox, '.jsonl')}.dead.jsonl` : ''}${r.remaining ? `, ${r.remaining} still pending` : ''}`);
  return r;
}

/** Send now, or queue durably if gh fails / older posts are still queued. */
async function deliver(ctx, entry, { label = 'post' } = {}) {
  const fl = await flushOutbox(ctx);
  if (!fl.remaining && ctx.repo && authOk()) {
    const r = sendEntry(ctx, entry);
    if (r.ok) {
      if (r.url) out(`${label}: ${r.url}`);
      return true;
    }
    if (r.permanent) die(1, `${label} failed: ${r.error}`);
    err(`gh failed: ${r.error}`);
  }
  enqueue(ctx.outbox, { ...entry, repo: entry.repo || ctx.repo });
  err(`${label} queued in outbox (${pendingCount(ctx.outbox)} pending); it will be sent by the next scripts/agent command.`);
  return false;
}

function post(ctx, issue, type, text, meta = {}) {
  const body = formatPost(ctx.agent(), text, { type, ...(issue === 'bus' ? { bus: true } : { issue }), ...meta });
  return deliver(ctx, { op: 'comment', issue, body, type }, { label: type });
}

function statusArgs(status, { add = [], remove = [] } = {}) {
  const rm = STATUSES.map((s) => `status:${s}`).filter((l) => l !== `status:${status}`).concat(remove);
  return ['--add-label', [`status:${status}`, ...add].join(','), '--remove-label', rm.join(',')];
}

function edit(ctx, n, args, label = 'labels') {
  return deliver(ctx, { op: 'edit', issue: n, args }, { label });
}

function viewIssue(ctx, n, fields = 'number,title,state,assignees,labels,comments,url') {
  const r = run('gh', ['issue', 'view', String(n), '--repo', ctx.repo, '--json', fields]);
  if (!r.ok) die(1, `cannot read #${n}: ${firstLine(r.stderr)}`);
  const v = parseJson(r.stdout);
  if (!v) die(1, `cannot parse gh output for #${n}`);
  v.assigneeLogins = (v.assignees || []).map((a) => a.login);
  v.labelNames = (v.labels || []).map((l) => l.name);
  return v;
}

// ---------- commands ----------
function needIssue(pos) {
  const n = issueNumber(pos[0]);
  if (!n) die(64, 'usage: needs an issue number, e.g. scripts/agent claim 12 "plan"');
  return n;
}

async function cmdClaim(ctx, pos, f) {
  requireOnline(ctx);
  const n = needIssue(pos);
  const me = ctx.agent();
  const login = ctx.ghUser();
  const plan = pos.slice(1).join(' ') || f.plan || '(plan not given)';
  const force = typeof f.force === 'string' ? f.force.trim() : f.force ? 'no reason given' : '';
  await flushOutbox(ctx);

  const v = viewIssue(ctx, n);
  const d = canClaim({ me, login, assignees: v.assigneeLogins, labels: v.labelNames, comments: v.comments, state: v.state });
  const branch = branchName(v.title, n);
  if (!d.ok && (!force || v.state === 'CLOSED')) {
    die(2, `✋ #${n} "${v.title}" is not free: ${d.reason}.\n   Pick another issue (scripts/agent next), coordinate via scripts/agent msg, or take over with --force "<reason>".`);
  }
  if (!d.already) {
    const takeover = !d.ok;
    const text = [
      `🔒 Claimed by ${me} on ${ctx.host} — plan: ${plan}`,
      `Branch: \`${branch}\``,
      takeover ? `⚠ Forced takeover (${d.reason}). Reason: ${force}` : '',
    ].filter(Boolean).join('\n');
    const meta = { type: 'claim', issue: n, branch, host: ctx.host };
    if (takeover) Object.assign(meta, { force: true, reason: force, to: d.holders.map((h) => h.agent) });
    const r = sendEntry(ctx, { op: 'comment', issue: n, body: formatPost(me, text, meta) });
    if (!r.ok) die(1, `claim NOT posted (${r.error}); nothing changed — claims need a live connection.`);
    out(`claim: ${r.url}`);
  }
  const extra = [];
  if (!d.ok) for (const h of d.holders) if (h.login && h.login !== login) extra.push('--remove-assignee', h.login);
  const e = run('gh', ['issue', 'edit', String(n), '--repo', ctx.repo, '--add-assignee', '@me', ...statusArgs('in-progress'), ...extra]);
  if (!e.ok) err(`warning: could not set assignee/labels: ${firstLine(e.stderr)} (run scripts/bootstrap-github.sh if labels are missing)`);

  if (!d.already) {
    sleep(Number(process.env.AGENT_CLAIM_SETTLE_MS ?? 2500));
    const v2 = viewIssue(ctx, n);
    const winner = claimWinner(v2.comments);
    if (winner && winner.agent !== me) {
      const text = `🔓 Auto-released: lost a claim race to ${winner.agent} (claimed ${winner.createdAt}). Not working on this.`;
      sendEntry(ctx, { op: 'comment', issue: n, body: formatPost(me, text, { type: 'release', issue: n, auto: true, to: winner.agent }) });
      if (winner.login !== login) run('gh', ['issue', 'edit', String(n), '--repo', ctx.repo, '--remove-assignee', '@me']);
      die(3, `✋ Lost the claim race for #${n} to ${winner.agent}; auto-released. Pick another issue (scripts/agent next).`);
    }
    const strangers = v2.assigneeLogins.filter((a) => a !== login);
    if (strangers.length && d.ok) err(`note: #${n} is also assigned to ${strangers.map((s) => '@' + s).join(', ')} — check with them.`);
  }
  out(`✅ #${n} is yours (${me}). Branch: ${branch}`);
  setCurrentIssue(ctx, n, branch);
  if (f.branch) {
    const exists = git(['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { cwd: ctx.root }).ok;
    const g = git(exists ? ['switch', branch] : ['switch', '-c', branch], { cwd: ctx.root });
    out(g.ok ? `switched to ${branch}` : `could not switch branch: ${firstLine(g.stderr)}`);
  } else out(`   git switch -c ${branch}`);
}

async function cmdUpdate(ctx, pos) {
  requireRepo(ctx);
  const n = needIssue(pos);
  const text = pos.slice(1).join(' ').trim();
  if (!text) die(64, 'usage: scripts/agent update <issue> "message"');
  await post(ctx, n, 'update', text);
  // An update clears a stale flag (only if the label is actually there; cheap check, skipped offline).
  const r = run('gh', ['issue', 'view', String(n), '--repo', ctx.repo, '--json', 'labels'], { timeout: 8000 });
  if (r.ok && (parseJson(r.stdout, {}).labels || []).some((l) => l.name === 'status:stale')) {
    await edit(ctx, n, ['--remove-label', 'status:stale']);
  }
}

async function cmdBlock(ctx, pos, f) {
  requireRepo(ctx);
  const n = needIssue(pos);
  const reason = pos.slice(1).join(' ').trim();
  if (!reason) die(64, 'usage: scripts/agent block <issue> "reason" [--owner]');
  const owner = f.owner ? ` — @${ctx.owner} owner action needed` : '';
  await post(ctx, n, 'block', `⛔ Blocked: ${reason}${owner}`, f.owner ? { to: `@${ctx.owner}`, needsOwner: true } : {});
  await edit(ctx, n, statusArgs('blocked', { add: f.owner ? ['needs:owner'] : [] }));
}

async function cmdUnblock(ctx, pos) {
  requireRepo(ctx);
  const n = needIssue(pos);
  await post(ctx, n, 'unblock', `▶ Unblocked${pos[1] ? ': ' + pos.slice(1).join(' ') : ''}`);
  await edit(ctx, n, statusArgs('in-progress', { remove: ['needs:owner'] }));
}

async function cmdReview(ctx, pos, f) {
  requireRepo(ctx);
  const n = needIssue(pos);
  const pr = f.pr ? ` PR #${issueNumber(f.pr) || f.pr}` : '';
  await post(ctx, n, 'review', `👀 Ready for review${pr}${pos[1] ? ': ' + pos.slice(1).join(' ') : ''}`, f.pr ? { pr: issueNumber(f.pr) } : {});
  await edit(ctx, n, statusArgs('review'));
}

async function cmdRelease(ctx, pos) {
  requireRepo(ctx);
  const n = needIssue(pos);
  await post(ctx, n, 'release', `🔓 Released by ${ctx.agent()}${pos[1] ? ': ' + pos.slice(1).join(' ') : ''}`);
  clearCurrentIssue(ctx, n);
  await edit(ctx, n, ['--remove-assignee', '@me', ...statusArgs('todo')]);
}

function gitFacts(ctx) {
  const g = (a) => git(a, { cwd: ctx.root });
  const branch = g(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  const sha = g(['rev-parse', '--short', 'HEAD']).stdout.trim();
  let base = null;
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master']) {
    if (g(['rev-parse', '--verify', '-q', ref]).ok) {
      base = ref;
      break;
    }
  }
  const mb = base ? g(['merge-base', 'HEAD', base]).stdout.trim() : '';
  const files = new Set();
  if (mb) for (const l of g(['diff', '--name-only', `${mb}..HEAD`]).stdout.split('\n')) if (l.trim()) files.add(l.trim());
  for (const l of g(['status', '--porcelain']).stdout.split('\n')) if (l.trim()) files.add(l.slice(3).trim());
  const upstream = g(['rev-parse', '--abbrev-ref', '@{u}']);
  const ahead = upstream.ok ? Number(g(['rev-list', '--count', '@{u}..HEAD']).stdout.trim() || 0) : null;
  const dirty = g(['status', '--porcelain']).stdout.trim().length > 0;
  return { branch, sha, files: [...files], pushed: upstream.ok && ahead === 0, upstream: upstream.ok ? upstream.stdout.trim() : null, dirty };
}

export function formatHandoff({ me, host, n, state, done, remaining, test, files, facts, to }) {
  const list = (s) => (s ? String(s).split(/\s*;\s*|\n/).filter(Boolean).map((x) => `- ${x}`).join('\n') : '- (not stated)');
  return [
    `🤝 Handoff of #${n} by ${me} on ${host}${to ? ` → ${String(to).startsWith('@') ? to : '@agent:' + to}` : ''}`,
    '',
    `**State:** ${state}`,
    '',
    '**Done:**',
    list(done),
    '',
    '**Remaining:**',
    list(remaining),
    '',
    `**Files touched (${files.length}):** ${files.length ? files.slice(0, 40).map((x) => '`' + x + '`').join(', ') : 'none'}`,
    '',
    `**How to test:** ${test || '`npm test` (via mise Node 24)'}`,
    '',
    `**Branch:** \`${facts.branch}\` @ ${facts.sha}${facts.pushed ? ' (pushed)' : ' — ⚠ NOT pushed: the next agent cannot see it'}${facts.dirty ? ' · uncommitted changes left locally' : ''}`,
    '',
    `Next agent: \`git fetch && git switch ${facts.branch}\`, then \`scripts/agent claim ${n} "continue from handoff"\`.`,
  ].join('\n');
}

async function cmdHandoff(ctx, pos, f) {
  requireRepo(ctx);
  const n = needIssue(pos);
  const state = pos.slice(1).join(' ').trim() || f.state;
  if (!state) die(64, 'usage: scripts/agent handoff <issue> "state" [--done "a; b"] [--remaining "c; d"] [--test "cmd"] [--files a,b] [--to agent]');
  const facts = gitFacts(ctx);
  const files = typeof f.files === 'string' && f.files !== 'auto' ? f.files.split(',').map((s) => s.trim()).filter(Boolean) : facts.files;
  const text = formatHandoff({ me: ctx.agent(), host: ctx.host, n, state, done: f.done, remaining: f.remaining, test: f.test, files, facts, to: f.to });
  if (!facts.pushed) err(`warning: branch ${facts.branch} is not pushed (git push -u origin ${facts.branch}).`);
  await post(ctx, n, 'handoff', text, { branch: facts.branch, sha: facts.sha, files: files.slice(0, 40), pushed: facts.pushed, ...(f.to ? { to: f.to } : {}) });
  clearCurrentIssue(ctx, n);
  await edit(ctx, n, ['--remove-assignee', '@me', ...statusArgs('todo')]);
}

async function cmdBroadcast(ctx, pos) {
  requireRepo(ctx);
  const text = pos.join(' ').trim();
  if (!text) die(64, 'usage: scripts/agent broadcast "message"');
  await post(ctx, 'bus', 'broadcast', `📣 ${text}`);
}

async function cmdMsg(ctx, pos) {
  requireRepo(ctx);
  const target = (pos[0] || '').trim();
  const text = pos.slice(1).join(' ').trim();
  if (!target || !text) die(64, 'usage: scripts/agent msg <agent-name|@ghuser> "text"');
  const display = target.startsWith('@') ? target : `@agent:${sanitizeAgentName(target)}`;
  const to = target.startsWith('@') ? target : sanitizeAgentName(target);
  await post(ctx, 'bus', 'msg', `✉ → ${display}: ${text}`, { to });
}

async function fetchInbox(ctx, since, { board }) {
  const R = ctx.repo;
  const enc = encodeURIComponent;
  const presenceSince = parseSince(process.env.AGENT_PRESENCE_WINDOW || '2h');
  const calls = {
    issues: ['api', `repos/${R}/issues?state=all&since=${enc(since)}&sort=updated&direction=desc&per_page=100`],
    comments: ['api', `repos/${R}/issues/comments?since=${enc(since)}&sort=updated&direction=desc&per_page=100`],
    runs: ['api', `repos/${R}/actions/runs?status=failure&per_page=20&created=${enc('>=' + since)}`],
    needsOwner: ['api', `repos/${R}/issues?labels=${enc('needs:owner')}&state=open&per_page=30`],
    presence: ['api', `repos/${R}/issues/comments?since=${enc(presenceSince)}&sort=updated&direction=desc&per_page=100`],
  };
  if (board) calls.board = ['api', `repos/${R}/issues?labels=${enc('status:in-progress')}&state=open&per_page=50`];
  const t = Number(process.env.AGENT_INBOX_TIMEOUT_MS) || 9000;
  const keys = Object.keys(calls);
  const res = await Promise.all(keys.map((k) => runAsync('gh', calls[k], { timeout: t })));
  const data = {};
  const failed = [];
  keys.forEach((k, i) => {
    const v = res[i].ok ? parseJson(res[i].stdout) : null;
    if (v === null) failed.push(k);
    else data[k] = v;
  });
  return { data, failed: failed.filter((k) => k !== 'presence'), error: res.find((r) => !r.ok)?.stderr, presenceSince };
}

const LAST_CHECK = 'agent-last-check';
const INBOX_CACHE = 'agent-inbox-cache.json';
const stateFile = (ctx, name) => path.join(ctx.gitDir, name);
const readJson = (p, fb = null) => parseJson(readFile(p), fb) ?? fb;
function writeJsonAtomic(p, v) {
  try {
    const t = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(t, JSON.stringify(v));
    fs.renameSync(t, p);
  } catch {
    /* best effort */
  }
}
const envNum = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' && !isNaN(Number(process.env[k])) ? Number(process.env[k]) : d);

function checkDue(ctx, secs) {
  try {
    return (Date.now() - fs.statSync(stateFile(ctx, LAST_CHECK)).mtimeMs) / 1000 >= Number(secs);
  } catch {
    return true; // never checked
  }
}
const touchLastCheck = (ctx) => writeFile(stateFile(ctx, LAST_CHECK), isoNow() + '\n');

/** Take (and remove) news a background refresh left for the next hook. */
function takeInboxCache(ctx) {
  const p = stateFile(ctx, INBOX_CACHE);
  const t = `${p}.take.${process.pid}`;
  try {
    fs.renameSync(p, t);
  } catch {
    return null;
  }
  const v = readJson(t);
  try {
    fs.unlinkSync(t);
  } catch {
    /* gone */
  }
  return v && v.text ? v : null;
}
function putInboxCache(ctx, text) {
  const p = stateFile(ctx, INBOX_CACHE);
  const prev = readJson(p);
  const lines = (prev?.text ? `${prev.text}\n${text}` : text).split('\n');
  const capped = lines.length > 60 ? [...lines.slice(0, 59), `… ${lines.length - 59} more lines — run: scripts/agent inbox --all --since 2h`] : lines;
  writeJsonAtomic(p, { ts: isoNow(), text: capped.join('\n') });
}

/** Start a detached copy of this CLI (hooks must return fast). false = not started. */
function detach(ctx, args) {
  if (process.env.AGENT_NO_DETACH === '1' || process.env.AGENT_DETACHED === '1') return false;
  try {
    const child = spawn(process.execPath, [path.join(here, 'agent.js'), ...args], {
      cwd: ctx.root,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, AGENT_DETACHED: '1' },
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function collectInbox(ctx, f) {
  if (!ctx.repo) return { error: 'no GitHub `origin` remote yet — team coordination via GitHub Issues is unavailable.' };
  if (!authOk()) return { error: 'gh is not authenticated — run `gh auth login` to see team updates (see AGENTS.md).' };
  await flushOutbox(ctx, { quiet: true });
  const lastSeenFile = stateFile(ctx, 'agent-last-seen');
  const since = parseSince(f.since) || readFile(lastSeenFile).trim() || parseSince('24h');
  const until = isoNow();
  const { data, failed, error, presenceSince } = await fetchInbox(ctx, since, { board: !!f.board });
  if (failed.includes('issues') && failed.includes('comments')) return { error: `GitHub unreachable (${firstLine(error)}); will retry later.` };
  const result = buildEvents(data, { me: ctx.agent(), ghUser: ctx.ghUser(), since, busNumber: busNumber(ctx, { lookup: false }) });
  if (result.busNumber) writeFile(path.join(ctx.commonDir, 'agent-bus-issue'), `${result.busNumber}\n`);
  // GitHub's `since` is inclusive at 1 s resolution: drop events already shown in the boundary second.
  const edgeFile = stateFile(ctx, 'agent-last-seen-edge.json');
  const edge = readJson(edgeFile, {});
  const key = (e) => `${e.kind}:${e.issue ?? e.name}:${e.ts}:${e.text || e.action || e.sha}`;
  if (edge.since === since && Array.isArray(edge.keys)) result.events = result.events.filter((e) => !(e.ts === since && edge.keys.includes(key(e))));
  const titles = new Map();
  for (const k of ['issues', 'needsOwner', 'board']) for (const i of data[k] || []) titles.set(i.number, i.title);
  const presence = buildPresence(data.presence || [], { me: ctx.agent(), busNumber: result.busNumber, titles, since: presenceSince });
  const markSeen = () => {
    if (!f.noMark && !f.since && !failed.includes('issues') && !failed.includes('comments')) {
      writeFile(lastSeenFile, until + '\n');
      writeJsonAtomic(edgeFile, { since: until, keys: result.events.filter((e) => String(e.ts) >= until).map(key) });
    }
  };
  return { since, until, failed, result, presence, pending: pendingCount(ctx.outbox), markSeen };
}

function renderInbox(ctx, r, f, quiet) {
  if (quiet && isEmpty(r.result) && !r.pending) return '';
  let s = formatDigest(r.result, { me: ctx.agent(), repo: ctx.repo, since: r.since, showBoard: !!f.board, all: !!f.all });
  const pres = formatPresence(r.presence);
  if (pres) s += `\n${pres}`;
  if (r.pending) s += `\n⚠ ${r.pending} post(s) waiting in the offline outbox (scripts/agent flush).`;
  if (r.failed.length) s += `\n(partial: could not fetch ${r.failed.join(', ')})`;
  return s;
}

/** Background refresher: fetch news and leave it in the cache for the next hook call. */
async function inboxRefresh(ctx) {
  const lock = stateFile(ctx, 'agent-inbox-refresh.lock');
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs < 60e3) return;
    fs.unlinkSync(lock);
  } catch {
    /* no lock */
  }
  let fd;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch {
    return; // another refresher is running
  }
  try {
    const r = await collectInbox(ctx, {});
    if (r.error) return;
    const text = renderInbox(ctx, r, {}, true);
    if (text) putInboxCache(ctx, text);
    r.markSeen();
  } finally {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(lock);
    } catch {
      /* gone */
    }
  }
}

/** PostToolUse (or other) hook: print cached news as hook JSON; start a refresh when due. Never waits on GitHub. */
async function inboxHook(ctx, f) {
  const event = typeof f.hookJson === 'string' && f.hookJson ? f.hookJson : 'PostToolUse';
  const every = f.ifOlderThan !== undefined ? f.ifOlderThan : 300;
  if (checkDue(ctx, every)) {
    touchLastCheck(ctx);
    if (!detach(ctx, ['inbox', '--refresh-cache'])) await inboxRefresh(ctx);
  }
  const cached = takeInboxCache(ctx);
  if (cached) out(hookOutput(event, `📡 Team update (automatic, mid-task) — act on "‼ For you" first:\n${cached.text}`));
}

async function cmdInbox(ctx, pos, f) {
  if (f.hookJson) return inboxHook(ctx, f);
  if (f.refreshCache) return inboxRefresh(ctx);
  const quiet = !!(f.quietEmpty || f.ifOlderThan);
  const cached = f.json ? null : takeInboxCache(ctx);
  if (cached) out(cached.text);
  if (f.ifOlderThan && !checkDue(ctx, f.ifOlderThan)) return;
  touchLastCheck(ctx);
  const r = await collectInbox(ctx, f);
  if (r.error) {
    if (f.json) out(JSON.stringify({ ok: false, error: r.error, events: [] }));
    else if (!quiet) out(`📡 agent inbox: ${r.error}`);
    return;
  }
  if (f.json) {
    out(JSON.stringify({ ok: true, repo: ctx.repo, me: ctx.agent(), ghUser: ctx.ghUser(), since: r.since, until: r.until, partial: r.failed, outboxPending: r.pending, ...r.result, active: r.presence }, null, 2));
  } else {
    const s = renderInbox(ctx, r, f, quiet);
    if (s) out(s);
  }
  r.markSeen();
}

async function cmdSessionStart(ctx, pos, f) {
  if (ctx.repo && !process.env.AGENT_NO_FETCH) {
    // Non-interactive fetch: never prompt for credentials/passphrases inside a hook.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    if (!env.GIT_SSH_COMMAND && !git(['config', 'core.sshCommand'], { cwd: ctx.root }).stdout.trim()) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=8';
    spawnSync('git', ['fetch', '-q', '--no-tags', 'origin'], { cwd: ctx.root, timeout: 15000, env, stdio: 'ignore' });
  }
  await cmdInbox(ctx, pos, { ...f, board: true });
  const pending = pendingCount(ctx.outbox);
  if (!ctx.repo || !authOk()) return;
  const cur = readJson(stateFile(ctx, CURRENT_ISSUE));
  out(`You are agent:${ctx.agent()}. Protocol: AGENTS.md (claim → branch → update → PR "Closes #N"). Pick work: scripts/agent next.${pending ? ` Outbox: ${pending} pending.` : ''}`);
  out(`Automatic: team news arrives mid-task (≤ every 5 min); your commits/pushes and end-of-turn heartbeats are posted to ${cur?.issue ? `#${cur.issue}` : 'your claimed issue'} for you (AGENTS.md §3).`);
}

// ---------- automatic status posts (auto-update / heartbeat / session-end) ----------
const CURRENT_ISSUE = 'agent-current-issue';
const AUTO_STATE = 'agent-auto-state.json';

function autoLog(ctx, msg) {
  const p = stateFile(ctx, 'agent-auto.log');
  try {
    if (fs.existsSync(p) && fs.statSync(p).size > 64 * 1024) fs.writeFileSync(p, readFile(p).slice(-32 * 1024));
    fs.appendFileSync(p, `${isoNow()} ${msg}\n`);
  } catch {
    /* best effort */
  }
}

function autoFacts(ctx, sinceSha) {
  const g = (a) => git(a, { cwd: ctx.root });
  const head = g(['rev-parse', '--short', 'HEAD']);
  if (!head.ok) return { sha: null, commits: [] };
  const sha = head.stdout.trim();
  const branch = g(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  let base = null;
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master']) {
    if (g(['rev-parse', '--verify', '-q', ref]).ok) {
      base = ref;
      break;
    }
  }
  const mb = base ? g(['merge-base', 'HEAD', base]).stdout.trim() : '';
  const count = (range) => Number(g(['rev-list', '--count', range]).stdout.trim() || 0);
  const upstream = g(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const unpushed = upstream.ok ? count('@{u}..HEAD') : mb ? count(`${mb}..HEAD`) : count('HEAD');
  const lines = (s) => s.split('\n').filter((l) => l.trim());
  let range = null;
  if (sinceSha && g(['merge-base', '--is-ancestor', sinceSha, 'HEAD']).ok) range = `${sinceSha}..HEAD`;
  else if (mb) range = `${mb}..HEAD`;
  const log = g(['log', '--format=%h%x09%s', '-n', '20', ...(range ? [range] : ['-n', '1', 'HEAD'])]).stdout;
  const commits = lines(log).map((l) => {
    const [h, ...rest] = l.split('\t');
    return { sha: h, subject: rest.join('\t') };
  });
  return {
    sha,
    branch,
    upstream: upstream.ok ? upstream.stdout.trim() : null,
    unpushed,
    pushed: upstream.ok && unpushed === 0,
    branchCommits: mb ? count(`${mb}..HEAD`) : null,
    filesTouched: mb ? lines(g(['diff', '--name-only', `${mb}..HEAD`]).stdout).length : 0,
    dirtyCount: lines(g(['status', '--porcelain']).stdout).length,
    commits,
  };
}

function setCurrentIssue(ctx, n, branch) {
  writeJsonAtomic(stateFile(ctx, CURRENT_ISSUE), { issue: n, branch, ts: isoNow(), source: 'claim' });
  // The claim itself is a post: start the auto-post clock (first heartbeat after the interval).
  const p = stateFile(ctx, AUTO_STATE);
  const all = readJson(p, {});
  const facts = autoFacts(ctx, null);
  all[n] = { ...(all[n] || {}), at: Date.now(), ...(facts.sha ? { sha: facts.sha, key: autoKey(facts) } : {}) };
  writeJsonAtomic(p, all);
}

function clearCurrentIssue(ctx, n) {
  const p = stateFile(ctx, CURRENT_ISSUE);
  const cur = readJson(p);
  if (cur && (!n || cur.issue === n)) {
    try {
      fs.unlinkSync(p);
    } catch {
      /* gone */
    }
  }
}

/** Which issue is this agent working on? --issue, then the claim file, then the branch name. */
function resolveCurrentIssue(ctx, f = {}) {
  if (f.issue) return issueNumber(f.issue);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ctx.root }).stdout.trim();
  const cur = readJson(stateFile(ctx, CURRENT_ISSUE));
  const feature = /^(issue-\d+|[pg]\d+(\.\d+)?)(-|$)/i.test(branch);
  if (cur?.issue && (!feature || cur.branch === branch)) return cur.issue;
  if (!feature || !ctx.repo) return null;
  let n = issueFromBranch(branch, []);
  if (!n) {
    const r = run('gh', ['issue', 'list', '--repo', ctx.repo, '--state', 'open', '--json', 'number,title', '--limit', '300'], { timeout: 10000 });
    n = r.ok ? issueFromBranch(branch, parseJson(r.stdout, [])) : null;
  }
  if (n) writeJsonAtomic(stateFile(ctx, CURRENT_ISSUE), { issue: n, branch, ts: isoNow(), source: 'branch' });
  return n;
}

const MODE_OF = { 'auto-update': 'commit', heartbeat: 'heartbeat', 'session-end': 'session-end' };

/** Post an automatic status update if one is due. Returns a short result string. */
async function autoRun(ctx, mode, f = {}) {
  const say = (s) => {
    autoLog(ctx, `${mode} ${s}`);
    if (!f.quiet) out(`auto (${mode}): ${s}`);
    return s;
  };
  if (!ctx.repo) return say('skip: no GitHub repo');
  const n = resolveCurrentIssue(ctx, f);
  if (!n) return say('skip: no current issue (claim one, or work on a p<x>.<y>-… branch)');
  const lockFile = stateFile(ctx, 'agent-auto.lock');
  try {
    if (Date.now() - fs.statSync(lockFile).mtimeMs > 120e3) fs.unlinkSync(lockFile);
  } catch {
    /* no lock */
  }
  let fd;
  try {
    fd = fs.openSync(lockFile, 'wx');
  } catch {
    return say(`#${n} skip: another auto post is running`);
  }
  try {
    const p = stateFile(ctx, AUTO_STATE);
    const all = readJson(p, {});
    const st = all[n] || {};
    const facts = autoFacts(ctx, st.sha);
    const decision = decideAuto({
      mode, state: st, facts,
      minInterval: envNum('AGENT_AUTO_MIN_INTERVAL', AUTO_MIN_INTERVAL_S),
      heartbeatInterval: envNum('AGENT_HEARTBEAT_INTERVAL', HEARTBEAT_INTERVAL_S),
    });
    if (!decision.post) return say(`#${n} skip: ${decision.reason}`);
    // Still mine? Checked when online; offline the post is queued (better late than silent).
    let stale = false;
    if (authOk()) {
      const r = run('gh', ['issue', 'view', String(n), '--repo', ctx.repo, '--json', 'state,comments,labels'], { timeout: 10000 });
      const v = r.ok ? parseJson(r.stdout) : null;
      if (v) {
        const mine = activeClaims(v.comments).some((a) => a.agent === ctx.agent());
        if (v.state === 'CLOSED' || !mine) {
          clearCurrentIssue(ctx, n);
          return say(`#${n} skip: ${v.state === 'CLOSED' ? 'issue is closed' : 'not claimed by me'}`);
        }
        stale = (v.labels || []).some((l) => l.name === 'status:stale');
      }
    }
    const text = formatAuto({ mode, n, facts, commits: mode === 'session-end' ? [] : facts.commits, decision });
    const meta = { auto: mode, branch: facts.branch, sha: facts.sha, pushed: facts.pushed, unpushed: facts.unpushed, commits: facts.commits.length };
    await post(ctx, n, 'update', text, meta);
    all[n] = mode === 'session-end' ? { ...st, endKey: autoKey(facts) } : { ...st, key: autoKey(facts), sha: facts.sha, at: Date.now() };
    writeJsonAtomic(p, all);
    if (stale) await edit(ctx, n, ['--remove-label', 'status:stale']);
    return say(`#${n} posted (${decision.reason})`);
  } finally {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(lockFile);
    } catch {
      /* gone */
    }
  }
}

function readHookStdin() {
  if (process.stdin.isTTY) return null;
  try {
    return parseJson(fs.readFileSync(0, 'utf8'));
  } catch {
    return null;
  }
}

/** auto-update | heartbeat | session-end. With --hook: read the hook payload, detach, return at once. */
async function cmdAuto(ctx, pos, f, cmd) {
  const mode = MODE_OF[cmd];
  if (f.hook) {
    const payload = readHookStdin();
    if (mode === 'commit' && !hookWantsAutoUpdate(payload)) return;
    if (detach(ctx, [cmd, ...(f.issue ? ['--issue', String(f.issue)] : []), '--quiet'])) return;
    f = { ...f, quiet: true };
    silent = true;
  }
  await autoRun(ctx, mode, f);
}

async function cmdWho(ctx, pos, f) {
  requireOnline(ctx);
  const since = parseSince(f.since || '2h');
  if (!since) die(64, 'usage: scripts/agent who [--since 2h|ISO] [--json]');
  const R = ctx.repo;
  const [c, iss] = await Promise.all([
    runAsync('gh', ['api', `repos/${R}/issues/comments?since=${encodeURIComponent(since)}&sort=updated&direction=desc&per_page=100`]),
    runAsync('gh', ['api', `repos/${R}/issues?state=open&per_page=100`]),
  ]);
  const comments = c.ok ? parseJson(c.stdout) : null;
  if (!comments) die(1, `cannot read comments: ${firstLine(c.stderr)}`);
  const titles = new Map((parseJson(iss.stdout, []) || []).map((i) => [i.number, i.title]));
  const list = buildPresence(comments, { me: ctx.agent(), includeMe: true, since, titles, busNumber: busNumber(ctx, { lookup: false }) });
  if (f.json) return out(JSON.stringify({ since, me: ctx.agent(), agents: list }, null, 2));
  if (!list.length) return out(`No agent posts since ${since}.`);
  out(`Agents active since ${since} (most recent first):`);
  for (const p of list) out(`  ${presenceLine(p)}${p.agent === ctx.agent() ? '  (you)' : ''}`);
}

/** Poll loop for terminals and tools without hooks: prints news; --auto-update also posts your commits. */
async function cmdWatch(ctx, pos, f) {
  const interval = Math.max(0, Number(f.interval ?? 60));
  const count = f.count ? Number(f.count) : Infinity;
  err(`watching ${ctx.repo || '(no repo)'} as agent:${ctx.agent()} every ${interval}s${f.autoUpdate ? ', auto-posting new commits' : ''} (Ctrl-C to stop)`);
  for (let i = 0; i < count; i++) {
    try {
      await cmdInbox(ctx, [], { quietEmpty: true });
    } catch (e) {
      err(`watch: inbox failed: ${e.message}`);
    }
    if (f.autoUpdate) {
      try {
        await autoRun(ctx, 'commit', { quiet: true });
      } catch (e) {
        err(`watch: auto-update failed: ${e.message}`);
      }
    }
    if (i + 1 < count) await new Promise((r) => setTimeout(r, interval * 1000));
  }
}

function cmdNext(ctx, pos, f) {
  requireOnline(ctx);
  const r = run('gh', ['issue', 'list', '--repo', ctx.repo, '--state', 'open', '--label', 'status:todo', '--json', 'number,title,assignees,labels', '--limit', '300']);
  if (!r.ok) die(1, firstLine(r.stderr));
  const list = parseJson(r.stdout, [])
    .filter((i) => !i.assignees.length && !i.labels.some((l) => l.name === 'type:gate'))
    .sort((a, b) => a.title.localeCompare(b.title, 'en', { numeric: true }));
  const lim = Number(f.limit) || 12;
  if (!list.length) return out('No unclaimed status:todo issues. Check gates (G* issues) or ask on the Agent Bus.');
  out(`Unclaimed work (lowest phase first; ${list.length} total):`);
  for (const i of list.slice(0, lim)) out(`  #${i.number} ${i.title}`);
  out('Claim one: scripts/agent claim <n> "plan". Respect dependencies in docs/PLAN.md (phase N needs gate N-1, except parallel spikes).');
}

function cmdBoard(ctx) {
  requireOnline(ctx);
  const r = run('gh', ['issue', 'list', '--repo', ctx.repo, '--state', 'open', '--json', 'number,title,assignees,labels', '--limit', '300']);
  if (!r.ok) die(1, firstLine(r.stderr));
  const items = parseJson(r.stdout, []);
  for (const s of ['in-progress', 'blocked', 'review', 'stale']) {
    const xs = items.filter((i) => i.labels.some((l) => l.name === `status:${s}`)).sort((a, b) => a.title.localeCompare(b.title, 'en', { numeric: true }));
    if (!xs.length) continue;
    out(`${s} (${xs.length}):`);
    for (const i of xs) out(`  #${i.number} ${i.title} ${i.assignees.map((a) => '@' + a.login).join(' ')}${i.labels.some((l) => l.name === 'needs:owner') ? ' [needs:owner]' : ''}`);
  }
}

function cmdWhoami(ctx) {
  out(`agent:    ${ctx.agent()}`);
  out(`gh user:  ${ctx.ghUser() || '(unknown — gh auth login)'}`);
  out(`tool:     ${ctx.tool}`);
  out(`host:     ${ctx.host}`);
  out(`repo:     ${ctx.repo || '(no origin remote)'}`);
  out(`auth:     ${authOk() ? 'ok' : 'NOT authenticated'}`);
  const cur = readJson(stateFile(ctx, CURRENT_ISSUE));
  out(`current:  ${cur?.issue ? `#${cur.issue} (${cur.branch || 'no branch'}, from ${cur.source || 'claim'})` : '(none — auto posts need a claim or a p<x>.<y>-… branch)'}`);
  out(`state:    ${ctx.gitDir} (agent-last-seen), outbox ${ctx.outbox} (${pendingCount(ctx.outbox)} pending)`);
}

async function cmdFlush(ctx) {
  const r = await flushOutbox(ctx, { quiet: true });
  out(`outbox: sent ${r.sent}, pending ${r.remaining}, dead-lettered ${r.dead}${r.error ? ` (${r.error})` : ''}`);
  const dead = ctx.outbox.replace(/\.jsonl$/, '.dead.jsonl');
  if (fs.existsSync(dead)) out(`dead letters (inspect & re-post manually): ${dead}`);
  if (r.remaining) die(1);
}

function cmdSelftest(ctx) {
  const testDir = path.join(here, '..', '..', 'test', 'scripts');
  out(`node ${process.version} · running offline tests in ${path.relative(ctx.root, testDir) || testDir}`);
  const files = fs.readdirSync(testDir).filter((x) => x.endsWith('.test.js')).map((x) => path.join(testDir, x));
  const t = spawnSync(process.execPath, ['--test', '--test-reporter=dot', ...files], { stdio: 'inherit', cwd: ctx.root, env: process.env });
  const checks = [
    ['git clone', true],
    ['origin remote → GitHub repo', !!ctx.repo],
    ['gh installed', run('gh', ['--version'], { timeout: 5000 }).ok],
    ['gh authenticated', authOk()],
    ['Claude Code hooks (.claude/settings.json)', fs.existsSync(path.join(ctx.root, '.claude', 'settings.json'))],
    ['.agent-name ignored by git', git(['check-ignore', '-q', '.agent-name'], { cwd: ctx.root }).ok],
    ['outbox empty', pendingCount(ctx.outbox) === 0],
  ];
  for (const [name, ok] of checks) out(`${ok ? 'ok  ' : 'WARN'} ${name}`);
  out(`agent name: ${ctx.agent()}`);
  if (t.status !== 0) die(1, 'selftest: unit tests FAILED');
  out('selftest: unit tests passed');
}

const COMMANDS = {
  claim: cmdClaim,
  update: cmdUpdate,
  block: cmdBlock,
  unblock: cmdUnblock,
  review: cmdReview,
  release: cmdRelease,
  handoff: cmdHandoff,
  broadcast: cmdBroadcast,
  msg: cmdMsg,
  inbox: cmdInbox,
  'session-start': cmdSessionStart,
  next: cmdNext,
  board: cmdBoard,
  whoami: cmdWhoami,
  flush: cmdFlush,
  selftest: cmdSelftest,
  who: cmdWho,
  watch: cmdWatch,
  'auto-update': (ctx, pos, f) => cmdAuto(ctx, pos, f, 'auto-update'),
  heartbeat: (ctx, pos, f) => cmdAuto(ctx, pos, f, 'heartbeat'),
  'session-end': (ctx, pos, f) => cmdAuto(ctx, pos, f, 'session-end'),
};
const HOOK_COMMANDS = new Set(['inbox', 'session-start', 'auto-update', 'heartbeat', 'session-end']);

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, f } = parseArgs(rest);
  const fn = COMMANDS[cmd];
  if (!fn) {
    err(`unknown command: ${cmd || '(none)'} — run scripts/agent help`);
    return 64;
  }
  const hookMode = HOOK_COMMANDS.has(cmd) && (cmd === 'session-start' || f.ifOlderThan || f.hook || f.hookJson || f.refreshCache || process.env.AGENT_DETACHED === '1');
  try {
    const ctx = makeCtx();
    await fn(ctx, pos, f);
    return 0;
  } catch (e) {
    if (hookMode) return 0; // hooks must never fail the session
    if (e instanceof Exit) {
      if (e.message && !/^exit \d+$/.test(e.message)) err(e.message);
      return e.code;
    }
    err(`scripts/agent ${cmd}: ${e.stack || e}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
