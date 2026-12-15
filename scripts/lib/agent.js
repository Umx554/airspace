// Implementation of scripts/agent (the bash wrapper picks Node and prints help).
// Talks to GitHub only through the `gh` CLI. See AGENTS.md for the protocol.

import { spawnSync, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatPost, sanitizeAgentName } from './msg.js';
import { enqueue, flush, pendingCount } from './outbox.js';
import { canClaim, claimWinner, branchName } from './claims.js';
import { buildEvents, formatDigest, isEmpty, findBusNumber } from './inbox.js';

const STATUSES = ['todo', 'in-progress', 'blocked', 'review', 'done', 'stale'];
const GH_ENV = { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1', CLICOLOR: '0', GH_PAGER: 'cat' };
const GH_TIMEOUT = Number(process.env.AGENT_GH_TIMEOUT_MS) || 15000;
const here = path.dirname(fileURLToPath(import.meta.url));

// ---------- small utils ----------
const out = (s) => process.stdout.write(s + '\n');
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

function run(cmd, args, { input, timeout = GH_TIMEOUT, cwd } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input, timeout, cwd, env: GH_ENV, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.status === 0, code: r.status, stdout: r.stdout || '', stderr: (r.stderr || '') + (r.error ? ` ${r.error.message}` : '') };
}

function runAsync(cmd, args, { timeout = GH_TIMEOUT } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout, env: GH_ENV, maxBuffer: 32 * 1024 * 1024 }, (e, stdout, stderr) => {
      resolve({ ok: !e, stdout: stdout || '', stderr: (stderr || '') + (e && !stderr ? e.message : '') });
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
const VALUE_FLAGS = new Set(['--force', '--plan', '--if-older-than', '--since', '--pr', '--done', '--remaining', '--test', '--files', '--to', '--limit', '--timeout']);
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
  const calls = {
    issues: ['api', `repos/${R}/issues?state=all&since=${enc(since)}&sort=updated&direction=desc&per_page=100`],
    comments: ['api', `repos/${R}/issues/comments?since=${enc(since)}&sort=updated&direction=desc&per_page=100`],
    runs: ['api', `repos/${R}/actions/runs?status=failure&per_page=20&created=${enc('>=' + since)}`],
    needsOwner: ['api', `repos/${R}/issues?labels=${enc('needs:owner')}&state=open&per_page=30`],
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
  return { data, failed, error: res.find((r) => !r.ok)?.stderr };
}

async function cmdInbox(ctx, pos, f) {
  const quiet = !!(f.quietEmpty || f.ifOlderThan);
  const lastSeenFile = path.join(ctx.gitDir, 'agent-last-seen');
  const lastCheckFile = path.join(ctx.gitDir, 'agent-last-check');
  if (f.ifOlderThan) {
    try {
      if ((Date.now() - fs.statSync(lastCheckFile).mtimeMs) / 1000 < Number(f.ifOlderThan)) return;
    } catch {
      /* never checked */
    }
  }
  writeFile(lastCheckFile, isoNow() + '\n');
  const say = (s) => {
    if (f.json) out(JSON.stringify({ ok: false, error: s, events: [] }));
    else if (!quiet) out(`📡 agent inbox: ${s}`);
  };
  if (!ctx.repo) return say('no GitHub `origin` remote yet — team coordination via GitHub Issues is unavailable.');
  if (!authOk()) return say('gh is not authenticated — run `gh auth login` to see team updates (see AGENTS.md).');

  await flushOutbox(ctx, { quiet: true });
  const since = parseSince(f.since) || readFile(lastSeenFile).trim() || parseSince('24h');
  const until = isoNow();
  const { data, failed, error } = await fetchInbox(ctx, since, { board: !!f.board });
  if (failed.includes('issues') && failed.includes('comments')) return say(`GitHub unreachable (${firstLine(error)}); will retry later.`);

  const result = buildEvents(data, { me: ctx.agent(), ghUser: ctx.ghUser(), since, busNumber: busNumber(ctx, { lookup: false }) });
  if (result.busNumber) writeFile(path.join(ctx.commonDir, 'agent-bus-issue'), `${result.busNumber}\n`);
  const pending = pendingCount(ctx.outbox);
  if (f.json) {
    out(JSON.stringify({ ok: true, repo: ctx.repo, me: ctx.agent(), ghUser: ctx.ghUser(), since, until, partial: failed, outboxPending: pending, ...result }, null, 2));
  } else if (!(quiet && isEmpty(result) && !pending)) {
    let s = formatDigest(result, { me: ctx.agent(), repo: ctx.repo, since, showBoard: !!f.board, all: !!f.all });
    if (pending) s += `\n⚠ ${pending} post(s) waiting in the offline outbox (scripts/agent flush).`;
    if (failed.length) s += `\n(partial: could not fetch ${failed.join(', ')})`;
    out(s);
  }
  if (!f.noMark && !f.since && !failed.includes('issues') && !failed.includes('comments')) writeFile(lastSeenFile, until + '\n');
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
  out(`You are agent:${ctx.agent()}. Protocol: AGENTS.md (claim → branch → update → PR "Closes #N"). Pick work: scripts/agent next.${pending ? ` Outbox: ${pending} pending.` : ''}`);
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
};
const HOOK_COMMANDS = new Set(['inbox', 'session-start']);

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, f } = parseArgs(rest);
  const fn = COMMANDS[cmd];
  if (!fn) {
    err(`unknown command: ${cmd || '(none)'} — run scripts/agent help`);
    return 64;
  }
  const hookMode = HOOK_COMMANDS.has(cmd) && (cmd === 'session-start' || f.ifOlderThan || f.hook);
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
