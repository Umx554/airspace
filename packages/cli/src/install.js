// install.js — idempotent installation of git hooks and Claude Code hooks (D36).
// Hooks never block: every command ends in `|| true` / always exits 0.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './config.js';

export const BEGIN = '# >>> airspace >>>';
export const END = '# <<< airspace <<<';
export const GIT_HOOKS = Object.freeze(['post-commit', 'post-checkout', 'post-merge', 'post-rewrite', 'pre-push']);
export const CLAUDE_MARK = 'airspace-hook';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin.js');

export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Path of the per-repository CLI wrapper (shared by all worktrees). */
export const wrapperPath = (commonGitDir) => path.join(commonGitDir, 'airspace', 'bin', 'airspace');

/**
 * Write the wrapper the hooks call. It runs this CLI with the Node that ran `init`,
 * falls back to `node` on PATH when that Node is gone (a version manager upgrade), and to
 * an `airspace` on PATH when this checkout moved; with neither it exits 0 (hooks never fail).
 * @returns {{file:string, changed:boolean}}
 */
export function installWrapper(commonGitDir, { node = process.execPath, bin = BIN } = {}) {
  const file = wrapperPath(commonGitDir);
  const body = `#!/bin/sh
# Written by \`airspace init\`; git and Claude Code hooks run Airspace through this file.
N=${shq(node)}
B=${shq(bin)}
[ -x "$N" ] || N="$(command -v node 2>/dev/null)"
if [ -n "$N" ] && [ -f "$B" ]; then exec "$N" "$B" "$@"; fi
if command -v airspace >/dev/null 2>&1; then exec airspace "$@"; fi
exit 0
`;
  let cur = null;
  try {
    cur = fs.readFileSync(file, 'utf8');
  } catch {
    cur = null;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (cur !== body) fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return { file, changed: cur !== body };
}

/** Shell command that runs the CLI: `override` (e.g. "airspace"), else the wrapper. */
export function cliCommand(override, commonGitDir) {
  if (override) return override;
  if (commonGitDir) return shq(wrapperPath(commonGitDir));
  return `${shq(process.execPath)} ${shq(BIN)}`;
}

/** The lines our block runs for one hook. */
export function hookLines(name, cmd) {
  if (name !== 'pre-push') {
    // Background sync; stdin (post-rewrite gets a list on it) and output stay untouched.
    return [`${cmd} hook-git ${name} "$@" </dev/null >/dev/null 2>&1 || true`];
  }
  // pre-push runs in the foreground (the server must have the pushed SHA before a merge
  // check asks) and needs the ref list on stdin, which a user's own pre-push below us
  // needs too: keep a copy and hand it back. Without mktemp we skip rather than eat stdin.
  return [
    '__airspace_in="$(mktemp 2>/dev/null)" || __airspace_in=""',
    'if [ -n "$__airspace_in" ]; then',
    '  cat > "$__airspace_in"',
    `  ${cmd} hook-git pre-push "$@" < "$__airspace_in" || true`,
    '  exec < "$__airspace_in"',
    '  rm -f "$__airspace_in"',
    'fi',
  ];
}

function hookBlock(name, cmd) {
  return `${BEGIN}\n# Installed by \`airspace init\`. Never blocks git; remove this block to uninstall.\n${hookLines(name, cmd).join('\n')}\n${END}\n`;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BLOCK_RE = new RegExp(`${esc(BEGIN)}[\\s\\S]*?${esc(END)}\\n?`);
const SH_RE = /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:\S*\/)?(sh|bash|dash|zsh|ksh|ash)(?:\s|$)/;

/** Interpreter named by a hook's shebang ('sh' when there is none), e.g. 'bash', 'python3'. */
export function hookInterpreter(text) {
  const first = text.split('\n', 1)[0];
  if (!first.startsWith('#!')) return 'sh';
  const sh = SH_RE.exec(first);
  if (sh) return sh[1];
  const m = /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(\S+)/.exec(first);
  return m ? path.basename(m[1]) : 'unknown';
}

/**
 * Our block placed right after the shebang (so a hook that ends in `exit 0` or `exec …`
 * still runs it), replacing an earlier copy wherever it was. Returns null when the hook
 * is not a shell script: appending shell code to Python would break `git push`.
 */
export function mergeHookScript(existing, block) {
  if (!existing) return `#!/bin/sh\n${block}`;
  if (!SH_RE.test(existing.split('\n', 1)[0]) && existing.startsWith('#!')) return null;
  const rest = existing.replace(BLOCK_RE, '');
  if (!rest.startsWith('#!')) return `${block}${rest}`;
  const nl = rest.indexOf('\n');
  const shebang = nl < 0 ? `${rest}\n` : rest.slice(0, nl + 1);
  const body = nl < 0 ? '' : rest.slice(nl + 1);
  return `${shebang}${block}${body}`;
}

/** True when `dir` is inside the work tree (a committed hooks dir such as .githooks or .husky). */
export function isInWorkTree(dir, root, commonGitDir) {
  const rel = path.relative(root, dir);
  const inRoot = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  const relGit = path.relative(commonGitDir, dir);
  const inGit = relGit === '' || (!relGit.startsWith('..') && !path.isAbsolute(relGit));
  return inRoot && !inGit;
}

/**
 * Line a user can add to a hook by hand. It finds the per-repo wrapper through git, so it
 * holds no machine path (safe in committed hook dirs) and needs no global install.
 */
export function manualHookLine(name) {
  const w = 'w="$(git rev-parse --git-common-dir)/airspace/bin/airspace"; [ -x "$w" ] &&';
  return name === 'pre-push'
    ? `${w} "$w" hook-git pre-push "$@"   # needs git's stdin: put it first, or see packages/cli/README.md`
    : `${w} "$w" hook-git ${name} "$@" </dev/null >/dev/null 2>&1 || true`;
}

/**
 * @returns {{dir:string, changed:string[], unchanged:string[], skipped:{name:string, why:string}[]}}
 */
export function installGitHooks(dir, cmd, { root, commonGitDir } = {}) {
  const out = { dir, changed: [], unchanged: [], skipped: [] };
  if (root && commonGitDir && isInWorkTree(dir, root, commonGitDir)) {
    // Committed hooks are shared: never write this machine's paths into them.
    for (const name of GIT_HOOKS) out.skipped.push({ name, why: 'hooks directory is in the work tree (committed)' });
    return out;
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const name of GIT_HOOKS) {
    const file = path.join(dir, name);
    let existing = null;
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch {
      existing = null;
    }
    const next = mergeHookScript(existing, hookBlock(name, cmd));
    if (next == null) {
      out.skipped.push({ name, why: `existing ${name} hook is a ${hookInterpreter(existing)} script` });
      continue;
    }
    if (next === existing) {
      out.unchanged.push(name);
    } else {
      fs.writeFileSync(file, next);
      out.changed.push(name);
    }
    fs.chmodSync(file, 0o755);
  }
  return out;
}

function claudeEntries(cmd) {
  return {
    PreToolUse: {
      matcher: 'Read|Edit|Write|MultiEdit|NotebookEdit',
      hooks: [{ type: 'command', command: `${cmd} hook-pre-edit # ${CLAUDE_MARK}`, timeout: 5 }],
    },
    PostToolUse: {
      matcher: 'Edit|Write|MultiEdit|NotebookEdit',
      hooks: [{ type: 'command', command: `${cmd} hook-post-edit # ${CLAUDE_MARK}`, timeout: 5 }],
    },
    SessionStart: {
      matcher: 'startup|resume|clear|compact',
      hooks: [{ type: 'command', command: `${cmd} hook-session-start # ${CLAUDE_MARK}`, timeout: 5 }],
    },
  };
}

const isOurs = (entry) => (entry?.hooks ?? []).some((h) => String(h.command ?? '').includes(CLAUDE_MARK));

/** Merge our entries into a Claude Code settings object (other hooks are kept untouched). */
export function mergeClaudeSettings(settings, cmd) {
  const out = structuredClone(settings ?? {});
  out.hooks ??= {};
  for (const [event, entry] of Object.entries(claudeEntries(cmd))) {
    const list = Array.isArray(out.hooks[event]) ? out.hooks[event] : [];
    const idx = list.findIndex(isOurs);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    out.hooks[event] = list;
  }
  return out;
}

/**
 * Write the hooks into `<root>/.claude/settings.local.json` (per user, gitignored by
 * Claude Code convention): the commands carry this machine's absolute paths.
 */
export function installClaudeHooks(root, cmd, { file = path.join(root, '.claude', 'settings.local.json') } = {}) {
  const before = readJson(file, null);
  const after = mergeClaudeSettings(before, cmd);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (changed) writeJson(file, after);
  return { file, changed };
}
