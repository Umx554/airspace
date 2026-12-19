// airspace-cli — command dispatch. Every command is a function of
// (argv, io) → exit code so tests can run it in-process or as a subprocess.
import fs from 'node:fs';
import path from 'node:path';
import { VERSION as ENGINE_VERSION, brief } from '@airspace/engine';
import {
  readRepoConfig,
  writeRepoConfig,
  writeCredentials,
  readCredentials,
  credentialsFile,
  stateDir,
  DEFAULTS,
} from './config.js';
import { repoRoot, gitDir, commonDir, hooksDir, remoteUrl, rootCommit, defaultBaseBranch, currentBranch, headSha, repoIdFromUrl, git } from './git.js';
import { installGitHooks, installClaudeHooks, installWrapper, cliCommand, manualHookLine } from './install.js';
import { upsertSession, sessionFor, normaliseIssueKey } from './session.js';
import { sync, loadRepo, clientFor, readSyncState, spawnBackgroundSync, PRE_PUSH_BUDGET_MS } from './sync.js';
import { refreshRadar, readRadar } from './radar.js';
import { renderStatus } from './status.js';
import { preEdit } from './hook.js';
import { ApiError } from './client.js';

export const VERSION = '0.1.0';

export const USAGE = `airspace ${VERSION} — see who else is working where, before git does.

Setup
  airspace init [--server URL] [--token-stdin] [--repo-id ID] [--base BRANCH]
                [--generated "glob,glob"] [--no-git-hooks] [--no-claude] [--cli CMD]
      Writes .airspace.json (commit it), stores the server URL + client token in
      ~/.config/airspace/credentials.json (never in the repo) and installs git hooks
      and Claude Code hooks (.claude/settings.local.json). Safe to re-run.

Work
  airspace intent "<what you are changing and why>" [--issue KEY] [--kind agent|human] [--label L] [--no-sync]
  airspace sync [--force] [--background] [--quiet] [--json]
  airspace status [--json] [--cached]
  airspace brief [--paths a,b] [--issue KEY] [--tokens N] [--cached] [--json]
      The ranked ≤ 300-token briefing for this branch (same text as the airspace-brief MCP tool).
  airspace radar [--json] [--force]
  airspace heartbeat
  airspace clearance [--branch B] [--sha SHA] [--json]

Hooks (installed by init; read stdin, always exit 0)
  airspace hook-pre-edit      Claude Code PreToolUse: ≤ 2 lines of context on overlap
  airspace hook-post-edit     Claude Code PostToolUse: debounced background sync
  airspace hook-session-start Claude Code SessionStart: the briefing, when there is something to say
  airspace hook-git <name>    git post-commit/post-checkout/post-merge/post-rewrite/pre-push

Env: AIRSPACE_SERVER, AIRSPACE_TOKEN (override stored credentials), AIRSPACE_CONFIG_DIR,
     AIRSPACE_KIND=agent|human, AIRSPACE_LABEL.
`;

const BOOL_FLAGS = new Set([
  'token-stdin',
  'no-git-hooks',
  'no-claude',
  'no-sync',
  'force',
  'background',
  'quiet',
  'json',
  'cached',
  'help',
  'version',
]);

export function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-h') flags.help = true;
    else if (a === '-v') flags.version = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) flags[k] = a.slice(eq + 1);
      else if (BOOL_FLAGS.has(k)) flags[k] = true;
      else if (i + 1 < argv.length) flags[k] = argv[++i];
      else throw new UsageError(`--${k} needs a value`);
    } else pos.push(a);
  }
  return { pos, flags };
}

class UsageError extends Error {}

async function readStdin(stdin) {
  if (stdin == null) return '';
  if (typeof stdin === 'string') return stdin;
  if (stdin.isTTY) return '';
  let s = '';
  stdin.setEncoding?.('utf8');
  for await (const c of stdin) s += c;
  return s;
}

const nowOf = (env) => (env.AIRSPACE_NOW ? Number(env.AIRSPACE_NOW) : Date.now());

function ensureExcluded(root, rel) {
  if (git(root, ['check-ignore', '-q', rel], { allowFail: true }) != null) return false;
  const p = git(root, ['rev-parse', '--git-path', 'info/exclude']).trim();
  const file = path.resolve(root, p);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.writeFileSync(file, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}${rel}\n`);
  return true;
}

// ---------------- commands ----------------

async function cmdInit({ flags, io }) {
  const root = repoRoot(io.cwd);
  if (!root) throw new UsageError('Not inside a git repository.');
  const existing = readRepoConfig(root);
  const repoId =
    flags['repo-id'] ||
    existing?.repoId ||
    repoIdFromUrl(remoteUrl(root)) ||
    (rootCommit(root) ? `local/${rootCommit(root).slice(0, 12)}` : `local/${path.basename(root)}`);
  const cfg = {
    ...(existing ?? {}),
    repoId,
    baseBranch: flags.base || existing?.baseBranch || defaultBaseBranch(root),
    generatedGlobs: flags.generated
      ? String(flags.generated).split(',').map((s) => s.trim()).filter(Boolean)
      : (existing?.generatedGlobs ?? DEFAULTS.generatedGlobs),
  };
  const before = existing ? JSON.stringify(writeShape(existing)) : null;
  const written = writeShape(cfg);
  const cfgChanged = before !== JSON.stringify(written);
  if (cfgChanged) writeRepoConfig(root, cfg);
  io.out(`${cfgChanged ? (existing ? 'Updated' : 'Wrote') : 'Kept'} .airspace.json  (repo ${repoId}, base ${cfg.baseBranch}) — commit it`);

  if (flags.token !== undefined) {
    // A token on the command line lands in shell history and `ps`.
    throw new UsageError('--token is not accepted (shell history, ps): pipe it with --token-stdin, or set AIRSPACE_TOKEN.');
  }
  let token = null;
  if (flags['token-stdin']) token = (await readStdin(io.stdin)).trim() || null;
  if (token && !/^[\x21-\x7e]{8,512}$/.test(token)) throw new UsageError('That does not look like an Airspace client token.');
  if (token || flags.server) {
    const file = writeCredentials(repoId, { server: flags.server, token }, io.env, nowOf(io.env));
    io.out(`Saved ${[flags.server && 'server URL', token && 'client token'].filter(Boolean).join(' and ')} to ${file} (mode 600, outside the repo)`);
  }
  const creds = readCredentials(repoId, io.env);

  const common = commonDir(root);
  if (!flags.cli && !(flags['no-git-hooks'] && flags['no-claude'])) installWrapper(common);
  const cmd = cliCommand(flags.cli, common);
  if (!flags['no-git-hooks']) {
    const r = installGitHooks(hooksDir(root), cmd, { root, commonGitDir: common });
    const where = path.relative(root, r.dir) || r.dir;
    if (r.changed.length || r.unchanged.length) {
      io.out(`Git hooks: ${r.changed.length ? `installed ${r.changed.join(', ')}` : 'already installed'}  (${where})`);
    }
    for (const sk of r.skipped) {
      const shell = !/ script$/.test(sk.why);
      io.err(
        `Warning: did not touch the ${sk.name} hook (${sk.why}). To enable it, ` +
          (shell
            ? `add this line to ${path.join(where, sk.name)}:\n    ${manualHookLine(sk.name)}`
            : `have it run $(git rev-parse --git-common-dir)/airspace/bin/airspace hook-git ${sk.name} <its arguments>, passing on git's stdin. As a shell line:\n    ${manualHookLine(sk.name)}`),
      );
    }
  }
  if (!flags['no-claude']) {
    const r = installClaudeHooks(root, cmd);
    const excluded = ensureExcluded(root, '.claude/settings.local.json');
    io.out(
      `Claude Code hooks: ${r.changed ? 'installed' : 'already installed'} in .claude/settings.local.json${excluded ? ' (added to .git/info/exclude)' : ''}`,
    );
  }
  fs.mkdirSync(stateDir(gitDir(root)), { recursive: true });

  if (creds.server && creds.token) {
    try {
      const r = await refreshRadar(clientFor({ creds }), gitDir(root), repoId, { force: true, now: nowOf(io.env) });
      io.out(`Connected: radar v${r.radar.version}, ${r.radar.sessions.length} active session(s).`);
    } catch (e) {
      io.err(`Warning: could not reach the Airspace server yet (${e.message}). Hooks will retry.`);
    }
  } else {
    io.out(`Next: airspace init --server <web trigger URL> --token-stdin   (issue a token on the Airspace page in Jira)`);
  }
  io.out('Then: airspace intent "<one line: what you are changing>" --issue KEY');
  return 0;
}

function writeShape(cfg) {
  const out = {};
  for (const k of ['repoId', 'baseBranch', 'generatedGlobs', 'lockfiles', 'syncIntervalSec', 'heartbeatSec']) if (cfg[k] !== undefined) out[k] = cfg[k];
  return out;
}

async function cmdIntent({ pos, flags, io }) {
  const text = pos.join(' ').trim();
  const repo = loadRepo(io.cwd, io.env);
  const branch = currentBranch(repo.root);
  if (!branch) throw new UsageError('Detached HEAD: check out a branch first.');
  if (branch === repo.cfg.baseBranch) throw new UsageError(`You are on the base branch ${branch}; Airspace tracks work branches. Create one first (git switch -c feat/KEY-1-…).`);
  const patch = {};
  if (text) patch.intent = text;
  if (flags.issue !== undefined) patch.issueKey = normaliseIssueKey(flags.issue);
  // --kind/--label, else AIRSPACE_KIND/AIRSPACE_LABEL, update an existing session too.
  const kind = flags.kind ?? io.env.AIRSPACE_KIND;
  if (kind) patch.kind = String(kind).toLowerCase();
  const label = flags.label ?? io.env.AIRSPACE_LABEL;
  if (label) patch.label = String(label);
  if (!text && !Object.keys(patch).length) throw new UsageError('usage: airspace intent "<text>" [--issue KEY]');
  const gitUser = git(repo.root, ['config', 'user.name'], { allowFail: true })?.trim() || null;
  const { session, created } = upsertSession(repo.gitDir, branch, patch, {
    now: nowOf(io.env),
    env: io.env,
    gitUser,
    projectKeys: readRadar(repo.gitDir)?.repo?.projectKeys,
  });
  io.out(
    `${created ? 'Started' : 'Updated'} session ${session.id.slice(0, 8)} · ${session.kind} ${session.label} · ${branch} · ${session.issueKey ?? 'no issue'}${session.intent ? ` · "${session.intent}"` : ''}`,
  );
  if (!session.issueKey) io.err('Tip: link a Jira issue with --issue KEY so decisions reach the right owner.');
  if (flags['no-sync']) return 0;
  const r = await sync({ cwd: io.cwd, env: io.env, now: nowOf(io.env), force: true, fetchImpl: io.fetch });
  io.out(describeSync(r));
  return 0;
}

function describeSync(r) {
  switch (r.status) {
    case 'synced':
      return `Synced: ${r.sent.full ? 'full' : 'delta'} ${r.sent.upsert} hunk(s) up, ${r.sent.remove} removed · head ${String(r.headSha ?? '').slice(0, 7)}${r.dirty ? '+dirty' : ''} · radar v${r.radarVersion}${r.radarFetched ? ' (refreshed)' : ''}`;
    case 'unchanged':
      return 'Nothing changed since the last sync.';
    case 'heartbeat':
      return `Nothing changed; heartbeat sent (radar v${r.radarVersion}).`;
    case 'debounced':
      return `Debounced: last sync was under the interval; ${r.scheduled ? 'a sync is scheduled' : 'retry'} in ${Math.ceil(r.retryInMs / 1000)}s.`;
    case 'busy':
      return 'Another sync is still running; this one was skipped.';
    default:
      return r.message ?? r.status;
  }
}

async function cmdSync({ flags, io }) {
  if (flags.after) await new Promise((r) => setTimeout(r, Number(flags.after)));
  let r;
  try {
    r = await sync({
      cwd: io.cwd,
      env: io.env,
      now: nowOf(io.env),
      force: !!flags.force,
      background: !!flags.background,
      fetchImpl: io.fetch,
    });
  } catch (e) {
    if (flags.quiet) return 0; // hooks: never fail
    throw e;
  }
  if (flags.json) io.out(JSON.stringify(r));
  else if (!flags.quiet) io.out(describeSync(r));
  return r.status === 'offline' && !flags.quiet ? 1 : 0;
}

async function cmdStatus({ flags, io }) {
  const repo = loadRepo(io.cwd, io.env);
  const now = nowOf(io.env);
  const configured = !!(repo.creds.server && repo.creds.token);
  let warn = null;
  if (configured && !flags.cached) {
    try {
      await refreshRadar(clientFor(repo, { fetchImpl: io.fetch }), repo.gitDir, repo.cfg.repoId, { now });
    } catch (e) {
      warn = `(showing cached radar: ${e.message})`;
    }
  }
  const radar = readRadar(repo.gitDir);
  const branch = currentBranch(repo.root);
  const me = branch ? sessionFor(repo.gitDir, branch) : null;
  const st = me ? readSyncState(repo.gitDir, me.id) : null;
  const myHunks = Object.values(st?.hunks ?? {});
  if (flags.json) {
    io.out(JSON.stringify({ repoId: repo.cfg.repoId, me, sync: st && { ...st, hunks: myHunks }, radar }, null, 2));
    return 0;
  }
  io.out(renderStatus({ radar, me, myHunks, sync: st, repoId: repo.cfg.repoId, now, configured }).trimEnd());
  if (warn) io.err(warn);
  return 0;
}

/** Briefing for this branch (or --issue / --paths), D45/D48. */
export function briefFor({ radar, me, flags = {} }) {
  const opts = { paths: flags.paths, maxTokens: flags.tokens != null ? Number(flags.tokens) : undefined };
  if (flags.issue) opts.issueKey = String(flags.issue);
  else if (me) opts.sessionId = me.id;
  return brief(radar ?? {}, opts);
}

async function cmdBrief({ flags, io }) {
  const repo = loadRepo(io.cwd, io.env);
  const configured = !!(repo.creds.server && repo.creds.token);
  let warn = null;
  if (configured && !flags.cached) {
    try {
      await refreshRadar(clientFor(repo, { fetchImpl: io.fetch }), repo.gitDir, repo.cfg.repoId, { now: nowOf(io.env) });
    } catch (e) {
      warn = `(cached radar: ${e.message})`;
    }
  }
  const radar = readRadar(repo.gitDir);
  const branch = currentBranch(repo.root);
  const me = branch ? sessionFor(repo.gitDir, branch) : null;
  if (!radar) throw new UsageError(configured ? 'No radar yet: the server could not be reached.' : 'Not configured: run `airspace init`.');
  if (!me && !flags.issue && !flags.paths) {
    io.out(`No session on ${branch ?? 'this checkout'} yet: run \`airspace intent "…"\`. Repo overview:`);
  }
  const r = briefFor({ radar, me, flags });
  io.out(flags.json ? JSON.stringify(r) : r.text);
  if (warn) io.err(warn);
  return 0;
}

/**
 * Claude Code SessionStart: the briefing as additionalContext, only when it says something
 * (an overlap, a decision, a merge-order constraint). Radar refresh is capped at 1.5 s;
 * offline it uses the cache. Never fails.
 */
export const SESSION_START_BUDGET_MS = 1500;
async function cmdHookSessionStart({ io }) {
  try {
    const input = JSON.parse((await readStdin(io.stdin)) || '{}');
    const root = repoRoot(input.cwd || io.cwd);
    if (!root || !readRepoConfig(root)) return 0;
    const repo = loadRepo(root, io.env);
    const branch = currentBranch(repo.root);
    const me = branch ? sessionFor(repo.gitDir, branch) : null;
    if (!me) return 0;
    if (repo.creds.server && repo.creds.token) {
      const deadline = Date.now() + Number(io.env.AIRSPACE_SESSION_START_BUDGET_MS || SESSION_START_BUDGET_MS);
      await refreshRadar(clientFor(repo, { fetchImpl: io.fetch, retry: false, deadline }), repo.gitDir, repo.cfg.repoId, { now: nowOf(io.env) }).catch(() => null);
    }
    const radar = readRadar(repo.gitDir);
    if (!radar) return 0;
    const r = briefFor({ radar, me });
    if (!r.overlaps && !r.openDecisions) return 0; // nothing nearby: stay silent (no tokens)
    io.out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: r.text } }));
  } catch (e) {
    if (io.env.AIRSPACE_DEBUG) io.err(String(e?.stack ?? e)); /* never block the session */
  }
  return 0;
}

async function cmdRadar({ flags, io }) {
  const repo = loadRepo(io.cwd, io.env);
  const r = await refreshRadar(clientFor(repo, { fetchImpl: io.fetch }), repo.gitDir, repo.cfg.repoId, { force: !!flags.force, now: nowOf(io.env) });
  if (flags.json) io.out(JSON.stringify(r.radar, null, 2));
  else {
    const x = r.radar;
    io.out(
      `radar v${x.version} ${r.changed ? 'updated' : 'unchanged'}: ${x.sessions.length} session(s), ${x.overlaps.length} overlap(s), ${x.decisions.filter((d) => d.state !== 'CLOSED').length} open decision(s)`,
    );
  }
  return 0;
}

async function cmdHeartbeat({ io }) {
  const repo = loadRepo(io.cwd, io.env);
  const branch = currentBranch(repo.root);
  const me = branch ? sessionFor(repo.gitDir, branch) : null;
  if (!me) throw new UsageError('No session on this branch yet: run `airspace intent` or `airspace sync`.');
  const res = await clientFor(repo, { fetchImpl: io.fetch }).heartbeat({ repoId: repo.cfg.repoId, sessionId: me.id });
  io.out(`Heartbeat ok (radar v${res.radarVersion}).`);
  return 0;
}

async function cmdClearance({ flags, io }) {
  const repo = loadRepo(io.cwd, io.env);
  const branch = flags.branch || currentBranch(repo.root);
  const sha = flags.sha || headSha(repo.root);
  const v = await clientFor(repo, { fetchImpl: io.fetch }).clear({ repoId: repo.cfg.repoId, branch, headSha: sha });
  if (flags.json) io.out(JSON.stringify(v));
  else {
    io.out(`${v.verdict}${v.allowed === false ? ' (merge blocked)' : ''} · ${branch} @ ${String(sha).slice(0, 7)}`);
    const names = sessionNames(readRadar(repo.gitDir));
    for (const r of v.reasons ?? []) io.out(`  - ${r.code}: ${readableIds(r.message, names)}`);
  }
  return v.allowed === false ? 1 : 0;
}

/** Session id → "branch (label)" from the radar, to make engine messages readable. */
function sessionNames(radar) {
  return Object.fromEntries((radar?.sessions ?? []).map((s) => [s.id, `${s.branch ?? s.label ?? s.id.slice(0, 8)}${s.label && s.branch ? ` (${s.label})` : ''}`]));
}

export function readableIds(message, names) {
  return String(message).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (id) => names[id] ?? id.slice(0, 8));
}

async function cmdHookPreEdit({ io }) {
  try {
    const input = JSON.parse((await readStdin(io.stdin)) || '{}');
    const out = preEdit(input, { now: nowOf(io.env) });
    if (out) io.out(out);
  } catch {
    /* never block, never print garbage */
  }
  return 0;
}

async function cmdHookPostEdit({ io }) {
  try {
    const root = repoRoot(io.cwd);
    if (root && readRepoConfig(root)) spawnBackgroundSync({ root, env: io.env, bin: io.bin, background: true });
  } catch {
    /* never block */
  }
  return 0;
}

async function cmdHookGit({ pos, io }) {
  const [name, ...args] = pos;
  try {
    const root = repoRoot(io.cwd);
    if (!root || !readRepoConfig(root)) return 0;
    if (name === 'pre-push') {
      const ref = pushedRef(await readStdin(io.stdin), currentBranch(root), headSha(root));
      if (!ref) return 0;
      const r = await sync({
        cwd: root,
        env: io.env,
        now: nowOf(io.env),
        force: true,
        toSha: ref.sha,
        remoteBranch: ref.remoteBranch,
        budgetMs: Number(io.env.AIRSPACE_PRE_PUSH_BUDGET_MS) || PRE_PUSH_BUDGET_MS,
        fetchImpl: io.fetch,
      });
      if (r.status === 'base-branch' || r.status === 'not-configured') return 0;
      io.err(
        r.status === 'synced'
          ? `airspace: synced ${ref.sha.slice(0, 7)} for merge clearance`
          : `airspace: could not sync ${ref.sha.slice(0, 7)} (${r.message ?? r.status}); clearance will ask for a re-sync`,
      );
      return 0;
    }
    if (name === 'post-checkout' && args[2] !== '1') return 0; // file checkout, not a branch switch
    spawnBackgroundSync({ root, env: io.env, bin: io.bin, background: true });
  } catch (e) {
    io.err(`airspace: ${e.message}`);
  }
  return 0;
}

/**
 * The pre-push line for the current branch: `refs/heads/<branch>`, the literal `HEAD`
 * (`git push origin HEAD`), or any local ref at the current HEAD commit. Deletions skipped.
 * @returns {{sha:string, remoteBranch:string|null}|null}
 */
export function pushedRef(stdinText, branch, head) {
  for (const line of String(stdinText).split('\n')) {
    const [localRef, localSha, remoteRef] = line.trim().split(/\s+/);
    if (!localRef || !localSha || /^0+$/.test(localSha)) continue;
    if (localRef === `refs/heads/${branch}` || localRef === 'HEAD' || (head && localSha === head)) {
      return { sha: localSha, remoteBranch: remoteRef?.startsWith('refs/heads/') ? remoteRef.slice('refs/heads/'.length) : null };
    }
  }
  return null;
}

const COMMANDS = {
  init: cmdInit,
  intent: cmdIntent,
  sync: cmdSync,
  status: cmdStatus,
  brief: cmdBrief,
  'hook-session-start': cmdHookSessionStart,
  radar: cmdRadar,
  heartbeat: cmdHeartbeat,
  clearance: cmdClearance,
  'hook-pre-edit': cmdHookPreEdit,
  'hook-post-edit': cmdHookPostEdit,
  'hook-git': cmdHookGit,
};

/**
 * @param {string[]} argv
 * @param {{cwd?:string, env?:object, stdin?:any, out?:(s:string)=>void, err?:(s:string)=>void, fetch?:typeof fetch, bin?:string}} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv = [], io = {}) {
  const ctx = {
    cwd: io.cwd ?? process.cwd(),
    env: io.env ?? process.env,
    stdin: io.stdin ?? process.stdin,
    out: io.out ?? ((s) => process.stdout.write(s + '\n')),
    err: io.err ?? ((s) => process.stderr.write(s + '\n')),
    fetch: io.fetch,
    bin: io.bin ?? process.argv[1],
  };
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    ctx.err(e.message);
    return 64;
  }
  const [cmd, ...pos] = parsed.pos;
  if (parsed.flags.version && !cmd) {
    ctx.out(`airspace ${VERSION} (engine ${ENGINE_VERSION})`);
    return 0;
  }
  if (!cmd || cmd === 'help' || parsed.flags.help) {
    ctx.out(USAGE.trimEnd());
    return cmd || parsed.flags.help ? 0 : 64;
  }
  const fn = COMMANDS[cmd];
  if (!fn) {
    ctx.err(`Unknown command: ${cmd}\n\n${USAGE}`);
    return 64;
  }
  try {
    return await fn({ pos, flags: parsed.flags, io: ctx });
  } catch (e) {
    if (cmd.startsWith('hook-')) return 0;
    ctx.err(e instanceof UsageError || e instanceof ApiError ? e.message : `airspace ${cmd}: ${e.message}`);
    return e instanceof UsageError ? 64 : 1;
  }
}

/** Old smoke-test entry point (kept): synchronous --version / usage text. */
export function run(argv = []) {
  if (argv[0] === '--version' || argv[0] === '-v') return `airspace ${VERSION} (engine ${ENGINE_VERSION})`;
  return 'usage: airspace <command>';
}

export { credentialsFile };
