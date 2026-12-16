// fingerprint.js — normalised base-side context hash for a hunk, plus mapping
// of a fingerprint back to a line number in another base. Pure, no I/O.
//
// A fingerprint covers `context` lines above the changed region, the changed
// old (base) lines, and `context` lines below. Lines are normalised (trimmed,
// internal whitespace collapsed), so whitespace edits and line drift elsewhere
// in the file do not change it.

import { createHash } from 'node:crypto';

const SEP = '\u0000';
const SECTION = '\u0001';

/** Trim and collapse internal whitespace. */
export function normaliseLine(line) {
  return String(line).trim().replace(/\s+/g, ' ');
}

/**
 * 0-based [begin, end) of the changed base lines. For an insertion
 * (oldLen 0, "after line oldStart") the region is empty and sits before
 * index oldStart.
 */
function region(oldStart, oldLen) {
  const begin = oldLen > 0 ? oldStart - 1 : oldStart;
  return [begin, begin + oldLen];
}

function hashRegion(norm, oldStart, oldLen, context) {
  const [begin, end] = region(oldStart, oldLen);
  const above = norm.slice(Math.max(0, begin - context), Math.max(0, begin));
  const changed = norm.slice(Math.max(0, begin), end);
  const below = norm.slice(end, end + context);
  const payload = [above.join(SEP), changed.join(SEP), below.join(SEP)].join(SECTION);
  return createHash('sha256').update(`${oldLen}${SECTION}${payload}`).digest('hex').slice(0, 16);
}

/**
 * Fingerprint of a base region.
 * @param {string[]} baseLines file content at the merge base (line n = baseLines[n-1])
 * @param {number} oldStart hunk oldStart (git semantics)
 * @param {number} oldLen hunk oldLen (0 = insertion after oldStart)
 * @param {{context?: number}} [opts]
 * @returns {string} 16 hex chars
 */
export function fingerprint(baseLines, oldStart, oldLen, { context = 3 } = {}) {
  return hashRegion(baseLines.map(normaliseLine), oldStart, oldLen, context);
}

/**
 * Find where a fingerprinted region sits in another base.
 * Returns the oldStart in `baseLines` whose fingerprint equals `fp`, or null
 * when there is no match. With several matches (duplicated code) it returns
 * the one closest to `near` when given, else null (ambiguous).
 * @param {string} fp
 * @param {string[]} baseLines
 * @param {number} oldLen
 * @param {{context?: number, near?: number}} [opts]
 * @returns {number|null}
 */
export function locate(fp, baseLines, oldLen, { context = 3, near } = {}) {
  if (!fp || !Array.isArray(baseLines)) return null;
  const norm = baseLines.map(normaliseLine);
  const first = oldLen > 0 ? 1 : 0;
  const last = oldLen > 0 ? norm.length - oldLen + 1 : norm.length;
  const matches = [];
  for (let s = first; s <= last; s++) {
    if (hashRegion(norm, s, oldLen, context) === fp) matches.push(s);
  }
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  if (typeof near !== 'number') return null;
  return matches.reduce((best, s) => (Math.abs(s - near) < Math.abs(best - near) ? s : best));
}

/**
 * Return copies of `hunks` with `fp` set. The base file is looked up by
 * oldPath (renames) or path; fp is null when the base is unavailable or the
 * hunk is binary.
 * @param {object[]} hunks
 * @param {(path: string) => string[]|string|null} getBaseLines
 * @param {{context?: number}} [opts]
 */
export function attachFingerprints(hunks, getBaseLines, { context = 3 } = {}) {
  const cache = new Map();
  const normFor = (path) => {
    if (!cache.has(path)) {
      let lines = getBaseLines(path);
      if (typeof lines === 'string') lines = lines.split(/\r?\n/);
      cache.set(path, Array.isArray(lines) ? lines.map(normaliseLine) : null);
    }
    return cache.get(path);
  };
  return hunks.map((h) => {
    if (h.binary) return { ...h, fp: null };
    const norm = normFor(h.oldPath ?? h.path);
    return { ...h, fp: norm ? hashRegion(norm, h.oldStart, h.oldLen, context) : null };
  });
}
