// diff.js — parse `git diff --unified=0 -M` output into hunks.
// Pure: string in, plain objects out. No I/O.
//
// Hunk: { path, oldPath?, oldStart, oldLen, newStart, newLen, added, removed,
//         binary?, rename? }
// oldStart/oldLen are merge-base coordinates with git semantics: oldLen 0
// means "insertion after line oldStart" (oldStart 0 = before the first line).

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const C_ESCAPES = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };

/**
 * Undo git's C-style path quoting ("a/\303\274.txt" -> a/ü.txt).
 * Unquoted input is returned unchanged.
 */
export function unquotePath(s) {
  if (s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') return s;
  const bytes = [];
  const body = s.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') {
      const ch = String.fromCodePoint(body.codePointAt(i));
      bytes.push(...ENCODER.encode(ch));
      i += ch.length - 1;
      continue;
    }
    const next = body[i + 1];
    if (next >= '0' && next <= '7') {
      const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1))[0];
      bytes.push(parseInt(oct, 8));
      i += oct.length;
    } else if (next in C_ESCAPES) {
      bytes.push(C_ESCAPES[next]);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return DECODER.decode(new Uint8Array(bytes));
}

/** Strip the a/ or b/ prefix git puts on diff paths. */
function stripPrefix(p, prefix) {
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

/** Path from a `--- x` / `+++ x` line; null for /dev/null. */
function headerPath(rest, prefix) {
  let p = rest;
  if (p.startsWith('"')) {
    const end = closingQuote(p, 0);
    p = unquotePath(p.slice(0, end + 1));
  } else {
    // git appends a TAB after names containing spaces; drop it and anything after.
    const tab = p.indexOf('\t');
    if (tab !== -1) p = p.slice(0, tab);
  }
  if (p === '/dev/null') return null;
  return stripPrefix(p, prefix);
}

/** Index of the closing quote of a C-quoted string starting at `start`. */
function closingQuote(s, start) {
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '"') return i;
  }
  return s.length - 1;
}

/** Best-effort paths from `diff --git <a> <b>`. Later headers override these. */
function gitHeaderPaths(rest) {
  if (rest.startsWith('"')) {
    const end = closingQuote(rest, 0);
    const a = unquotePath(rest.slice(0, end + 1));
    const b = unquotePath(rest.slice(end + 2).trim());
    return [stripPrefix(a, 'a/'), stripPrefix(b, 'b/')];
  }
  if (rest.endsWith('"')) {
    const start = rest.lastIndexOf(' "');
    const a = rest.slice(0, start);
    const b = unquotePath(rest.slice(start + 1));
    return [stripPrefix(a, 'a/'), stripPrefix(b, 'b/')];
  }
  // Unquoted: for an unrenamed file both halves are equal ("a/P b/P"),
  // which also resolves paths that contain " b/".
  if (rest.startsWith('a/') && (rest.length - 5) % 2 === 0) {
    const len = (rest.length - 5) / 2;
    const p = rest.slice(2, 2 + len);
    if (rest.slice(2 + len) === ` b/${p}`) return [p, p];
  }
  const sep = rest.indexOf(' b/');
  if (sep === -1) return [rest, rest];
  return [stripPrefix(rest.slice(0, sep), 'a/'), rest.slice(sep + 3)];
}

function makeHunk(file, extra) {
  const hunk = { path: file.newPath ?? file.oldPath };
  if (file.rename) hunk.oldPath = file.oldPath;
  Object.assign(hunk, extra);
  if (file.rename) hunk.rename = true;
  return hunk;
}

/**
 * Parse unified diff text (as produced by `git diff --unified=0 -M`).
 * Accepts LF or CRLF line endings. Unknown lines outside a file section are
 * ignored, so `git log -p`/`git show` output also works.
 * @param {string} text
 * @returns {object[]} hunks in input order
 */
export function parseDiff(text) {
  if (typeof text !== 'string' || text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();

  const hunks = [];
  let file = null;

  const finishFile = () => {
    if (!file) return;
    if (file.binary) {
      hunks.push(makeHunk(file, { oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: [], removed: [], binary: true }));
    } else if (file.rename && file.hunkCount === 0) {
      hunks.push(makeHunk(file, { oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: [], removed: [] }));
    }
    file = null;
  };

  const startFile = (oldPath, newPath) => {
    finishFile();
    file = { oldPath, newPath, rename: false, binary: false, hunkCount: 0 };
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      const [a, b] = gitHeaderPaths(line.slice(11));
      startFile(a, b);
      i++;
      continue;
    }

    // Plain unified diff without a `diff --git` header.
    if (line.startsWith('--- ') && (!file || file.sawHeaders) && lines[i + 1]?.startsWith('+++ ')) {
      startFile(null, null);
    }

    if (!file) {
      i++;
      continue;
    }

    if (line.startsWith('rename from ')) {
      file.oldPath = unquotePath(line.slice(12));
      file.rename = true;
    } else if (line.startsWith('rename to ')) {
      file.newPath = unquotePath(line.slice(10));
      file.rename = true;
    } else if (line.startsWith('--- ') && !file.sawHeaders) {
      const p = headerPath(line.slice(4), 'a/');
      if (p === null) file.created = true;
      else file.oldPath = p;
    } else if (line.startsWith('+++ ') && !file.sawHeaders) {
      const p = headerPath(line.slice(4), 'b/');
      if (p === null) {
        file.deleted = true;
        file.newPath = null;
      } else file.newPath = p;
      file.sawHeaders = true;
      if (file.created) file.oldPath = file.newPath;
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      file.binary = true;
    } else if (line.startsWith('@@ ')) {
      const m = HUNK_RE.exec(line);
      if (m) {
        i = readHunk(lines, i + 1, m, file, hunks);
        continue;
      }
    }
    i++;
  }
  finishFile();
  return hunks;
}

/** Read the body of one hunk. Counts lines so content like "--- x" is safe. */
function readHunk(lines, i, m, file, hunks) {
  const oldStart = Number(m[1]);
  const oldLen = m[2] === undefined ? 1 : Number(m[2]);
  const newStart = Number(m[3]);
  const newLen = m[4] === undefined ? 1 : Number(m[4]);
  const added = [];
  const removed = [];
  let remOld = oldLen;
  let remNew = newLen;
  while (i < lines.length && (remOld > 0 || remNew > 0)) {
    const l = lines[i];
    const c = l[0];
    if (c === '-' && remOld > 0) {
      removed.push(l.slice(1));
      remOld--;
    } else if (c === '+' && remNew > 0) {
      added.push(l.slice(1));
      remNew--;
    } else if (c === ' ' || (l === '' && remOld > 0 && remNew > 0)) {
      // Context line (only with --unified>0); an empty line is a bare context line.
      remOld--;
      remNew--;
    } else if (c !== '\\') {
      break; // truncated hunk; keep what we have
    }
    i++;
  }
  while (i < lines.length && lines[i].startsWith('\\')) i++; // "\ No newline at end of file"
  file.hunkCount++;
  hunks.push(makeHunk(file, { oldStart, oldLen, newStart, newLen, added, removed }));
  return i;
}
