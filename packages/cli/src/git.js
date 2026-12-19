// git.js — the only place the CLI runs git. Synchronous on purpose: every
// command is short and runs once per invocation.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BUFFER = 256 * 1024 * 1024;

export class GitError extends Error {
  constructor(args, r) {
    super(`git ${args.join(' ')} failed: ${(r.stderr || r.error?.message || '').toString().trim() || `exit ${r.status}`}`);
    this.code = r.status;
  }
}

/** Run git in `cwd`. Returns stdout as a string (or Buffer with {buffer:true}); throws GitError. */
export function git(cwd, args, { input, buffer = false, allowFail = false, env } = {}) {
  const r = spawnSync('git', args, {
    cwd,
    input,
    ...(buffer ? {} : { encoding: 'utf8' }),
    maxBuffer: MAX_BUFFER,
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  if (r.status !== 0 || r.error) {
    if (allowFail) return null;
    throw new GitError(args, r);
  }
  return r.stdout;
}

const trimOut = (s) => (s == null ? null : s.replace(/\n$/, ''));

export function repoRoot(cwd) {
  return trimOut(git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true }));
}

/** Per-worktree git dir (absolute). */
export function gitDir(cwd) {
  return trimOut(git(cwd, ['rev-parse', '--absolute-git-dir'], { allowFail: true }));
}

/** Directory git runs hooks from (respects core.hooksPath), absolute. */
export function hooksDir(cwd) {
  const p = trimOut(git(cwd, ['rev-parse', '--git-path', 'hooks']));
  return path.resolve(cwd, p);
}

export function headSha(cwd) {
  return trimOut(git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true }));
}

/** Current branch name, or null when detached. */
export function currentBranch(cwd) {
  return trimOut(git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true }));
}

export function refExists(cwd, ref) {
  return git(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { allowFail: true }) != null;
}

export function remoteUrl(cwd, remote = 'origin') {
  return trimOut(git(cwd, ['remote', 'get-url', remote], { allowFail: true }));
}

export function rootCommit(cwd) {
  const out = git(cwd, ['rev-list', '--max-parents=0', 'HEAD'], { allowFail: true });
  return out ? out.trim().split('\n').sort()[0] : null;
}

/** Default target branch: origin/HEAD's name, else main, else master. */
export function defaultBaseBranch(cwd) {
  const sym = trimOut(git(cwd, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { allowFail: true }));
  if (sym) return sym.replace(/^origin\//, '');
  for (const b of ['main', 'master', 'trunk', 'develop']) {
    if (refExists(cwd, `origin/${b}`) || refExists(cwd, b)) return b;
  }
  return currentBranch(cwd) || 'main';
}

/** Ref to compare against: origin/<base> when it exists, else the local branch. */
export function baseRef(cwd, base) {
  if (refExists(cwd, `origin/${base}`)) return `origin/${base}`;
  if (refExists(cwd, base)) return base;
  return null;
}

export function mergeBase(cwd, a, b = 'HEAD') {
  return trimOut(git(cwd, ['merge-base', a, b], { allowFail: true }));
}

const DIFF_FLAGS = ['diff', '--unified=0', '-M', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];

/** `git diff --unified=0 -M <from> [<to>]`; without `to` the working tree is compared. */
export function diffText(cwd, from, to) {
  return git(cwd, [...DIFF_FLAGS, from, ...(to ? [to] : []), '--']);
}

/**
 * Working tree vs `from`, as git would see it if every change were staged: a
 * throw-away copy of the index gets intent-to-add entries for untracked files
 * (`git add -A -N`), so new files appear and moves are detected as renames even
 * when they were never `git mv`ed. The real index is untouched and no blobs are
 * written. Files over `bigFileBytes` are diffed as binary (positions only).
 */
export function diffWorktree(root, from, { tmpDir, bigFileBytes = 2 * 1024 * 1024 } = {}) {
  const dir = tmpDir ?? path.join(gitDir(root), 'airspace');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `index.${process.pid}.tmp`);
  const real = path.resolve(root, trimOut(git(root, ['rev-parse', '--git-path', 'index'])));
  try {
    if (fs.existsSync(real)) fs.copyFileSync(real, tmp);
    const env = { GIT_INDEX_FILE: tmp };
    git(root, ['add', '-A', '-N', '--', '.'], { env });
    return git(root, ['-c', `core.bigFileThreshold=${bigFileBytes}`, ...DIFF_FLAGS, from, '--'], { env });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Git dir shared by all worktrees (hooks, the CLI wrapper), absolute. */
export function commonDir(cwd) {
  return path.resolve(cwd, trimOut(git(cwd, ['rev-parse', '--git-common-dir'])));
}

export function isDirty(root) {
  const out = git(root, ['status', '--porcelain', '--untracked-files=normal'], { allowFail: true });
  return !!out && out.trim().length > 0;
}

/**
 * Contents of several files at one commit, via one `git cat-file --batch`.
 * @returns {Map<string, string|null>} path → text (null when missing or not a blob)
 */
export function showFiles(cwd, commit, paths) {
  const out = new Map();
  const unique = [...new Set(paths)];
  if (!unique.length) return out;
  const input = unique.map((p) => `${commit}:${p}`).join('\n') + '\n';
  const buf = git(cwd, ['cat-file', '--batch'], { input, buffer: true });
  let pos = 0;
  for (const p of unique) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) {
      out.set(p, null); // "<obj> missing" / ambiguous
      continue;
    }
    const size = Number(m[2]);
    out.set(p, m[1] === 'blob' ? buf.subarray(pos, pos + size).toString('utf8') : null);
    pos += size + 1; // content + trailing LF
  }
  return out;
}

/**
 * Find the git dir for a path without spawning git (the pre-edit hook must stay
 * fast). Walks up from `start` to a `.git` directory or a `.git` file (`gitdir:`
 * pointer, used by worktrees and submodules).
 * @returns {{root:string, gitDir:string}|null}
 */
export function findGitDirFast(start) {
  let dir = path.resolve(start);
  try {
    if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  } catch {
    dir = path.dirname(dir);
  }
  for (;;) {
    const dotgit = path.join(dir, '.git');
    let st = null;
    try {
      st = fs.statSync(dotgit);
    } catch {
      /* keep walking */
    }
    if (st?.isDirectory()) return { root: dir, gitDir: dotgit };
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotgit, 'utf8'));
      if (m) return { root: dir, gitDir: path.resolve(dir, m[1].trim()) };
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * Normalise a remote URL to a stable repo id: `host/owner/name`, all lower-case
 * (Bitbucket and GitHub slugs are case-insensitive, and App 2 must rebuild the
 * same string from a Bitbucket event: `bitbucket.org/<workspace>/<repo_slug>`),
 * without scheme, user, port or `.git`. Local paths / file:// remotes have no
 * stable name and return null (callers fall back to the root commit).
 *   https://user@bitbucket.org/ws/repo.git → bitbucket.org/ws/repo
 *   git@github.com:Owner/Repo.git          → github.com/owner/repo
 */
export function repoIdFromUrl(url) {
  if (!url) return null;
  let s = String(url).trim();
  let host;
  let rest;
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(s); // git@host:owner/name
  if (/^file:\/\//i.test(s)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const slash = s.indexOf('/');
    host = (slash < 0 ? s : s.slice(0, slash)).replace(/^[^@]*@/, '').replace(/:\d+$/, '');
    rest = slash < 0 ? '' : s.slice(slash + 1);
  } else if (scp) {
    host = scp[1];
    rest = scp[2];
  } else {
    return null; // a local path
  }
  rest = rest.replace(/\/+$/, '').replace(/\.git$/, '').replace(/^\/+/, '');
  if (!host || !rest) return null;
  return `${host}/${rest}`.toLowerCase();
}
