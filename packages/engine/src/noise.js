// noise.js — drop hunks that never need a human: lockfiles, generated files
// (configured globs) and whitespace-only edits. Pure, no I/O, no dependencies.

export const DEFAULT_LOCKFILES = Object.freeze([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'npm-shrinkwrap.json',
  'Cargo.lock',
  'poetry.lock',
  'Pipfile.lock',
  'go.sum',
  'composer.lock',
  'Gemfile.lock',
  'bun.lockb',
  'uv.lock',
  'flake.lock',
]);

function basename(path) {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

function normalisePath(path) {
  return String(path).replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

/** True if the path's file name is a known lockfile. */
export function isLockfile(path, lockfiles = DEFAULT_LOCKFILES) {
  return lockfiles.includes(basename(normalisePath(path)));
}

const ESCAPE = /[.+^${}()|[\]\\]/g;

/**
 * Compile a glob to a RegExp. Supports `**` (any depth, including none),
 * `*` (within one path segment) and `?` (one non-slash char).
 * A pattern without `/` matches the file name at any depth (`*.min.js`);
 * a leading `/` anchors to the repo root; a trailing `/` matches everything
 * under that directory.
 */
export function globToRegExp(glob) {
  let g = normalisePath(glob);
  if (g.startsWith('/')) g = g.slice(1);
  else if (!g.replace(/\/$/, '').includes('/')) g = `**/${g}`;
  if (g.endsWith('/')) g += '**';
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      const atSegmentStart = i === 0 || g[i - 1] === '/';
      if (atSegmentStart && g[i + 2] === '/') {
        re += '(?:.*/)?'; // `**/` = zero or more directories
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(ESCAPE, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** True if `path` matches `glob` (see globToRegExp). */
export function matchGlob(path, glob) {
  return globToRegExp(glob).test(normalisePath(path));
}

const stripWs = (lines) => lines.join('').replace(/\s+/g, '');

/**
 * True when the hunk only changes whitespace: removed and added lines are
 * equal once all whitespace (including line breaks) is removed. Binary and
 * pure-rename hunks (no line changes) are never whitespace-only.
 */
export function isWhitespaceOnly(hunk) {
  if (hunk.binary) return false;
  const removed = hunk.removed ?? [];
  const added = hunk.added ?? [];
  if (removed.length === 0 && added.length === 0) return false;
  return stripWs(removed) === stripWs(added);
}

/**
 * Split hunks into kept and dropped. Returns copies with `ws` set on every
 * hunk; dropped hunks also carry `noise`: 'lockfile' | 'generated' | 'whitespace'.
 * @param {object[]} hunks
 * @param {{generatedGlobs?: string[], lockfiles?: string[]}} [opts]
 * @returns {{kept: object[], dropped: object[]}}
 */
export function filterNoise(hunks, { generatedGlobs = [], lockfiles = DEFAULT_LOCKFILES } = {}) {
  const globs = generatedGlobs.map(globToRegExp);
  const kept = [];
  const dropped = [];
  for (const h of hunks) {
    // A metadata-only hunk (no source lines, e.g. on the server) keeps the client's ws flag.
    const ws = h.ws === true || isWhitespaceOnly(h);
    const path = normalisePath(h.path);
    let noise = null;
    if (lockfiles.includes(basename(path))) noise = 'lockfile';
    else if (globs.some((re) => re.test(path))) noise = 'generated';
    else if (ws) noise = 'whitespace';
    if (noise) dropped.push({ ...h, ws, noise });
    else kept.push({ ...h, ws });
  }
  return { kept, dropped };
}
