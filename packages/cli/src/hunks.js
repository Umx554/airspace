// hunks.js — this worktree's changes as engine hunks, and the delta against
// what was last sent. Source lines are used locally (fingerprints, identifier
// hashes, whitespace check) and never leave the machine: only hunkMetadata().
import fs from 'node:fs';
import path from 'node:path';
import { parseDiff, prepareSession, hunkMetadata } from '@airspace/engine';
import { diffText, showFiles, untrackedFiles } from './git.js';
import { CONFIG_FILE } from './config.js';

// Airspace's own files are tooling, not work: everyone adds .airspace.json, so counting
// it would make every pair of sessions "overlap" until someone commits it.
const OWN_FILES = new Set([CONFIG_FILE]);

const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;

function splitLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Untracked files as "new file" hunks (git's own shape: @@ -0,0 +1,n @@). */
export function untrackedHunks(root, files = untrackedFiles(root)) {
  const out = [];
  for (const rel of files) {
    const abs = path.join(root, rel);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > MAX_UNTRACKED_BYTES) continue;
    const buf = fs.readFileSync(abs);
    const p = rel.split(path.sep).join('/');
    if (buf.subarray(0, 8000).includes(0)) {
      out.push({ path: p, oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: [], removed: [], binary: true });
      continue;
    }
    const added = splitLines(buf.toString('utf8'));
    out.push({ path: p, oldStart: 0, oldLen: 0, newStart: added.length ? 1 : 0, newLen: added.length, added, removed: [] });
  }
  return out;
}

/**
 * Analysed hunks of this worktree against `mergeBaseSha`.
 * @param {{root:string, mergeBaseSha:string, toSha?:string, salt?:string|null,
 *          generatedGlobs?:string[], lockfiles?:string[], includeUntracked?:boolean}} o
 *   toSha: compare that commit instead of the working tree (pre-push: exactly what is pushed).
 * @returns {{hunks:object[], meta:object[], dropped:object[]}}
 *   hunks keep source lines (local use only); meta is what may be sent (D5).
 */
export function collectHunks({ root, mergeBaseSha, toSha, salt, generatedGlobs = [], lockfiles, includeUntracked = !toSha }) {
  let raw = parseDiff(diffText(root, mergeBaseSha, toSha));
  if (includeUntracked) raw = raw.concat(untrackedHunks(root));
  raw = raw.filter((h) => !OWN_FILES.has(h.path));
  const basePaths = raw.filter((h) => !h.binary).map((h) => h.oldPath ?? h.path);
  const base = showFiles(root, mergeBaseSha, basePaths);
  const prepared = prepareSession(
    { id: 'local', hunks: raw },
    {
      baseLinesFor: (_sid, p) => base.get(p) ?? null,
      salt: typeof salt === 'string' ? salt : undefined,
      generatedGlobs,
      lockfiles,
    },
  );
  const hunks = prepared.hunks;
  return { hunks, meta: hunks.map(hunkMetadata), dropped: prepared.dropped.map(hunkMetadata) };
}

/** Row key of a hunk (server primary key: session, path, oldStart). */
export const hunkKey = (h) => `${h.path}\u0000${h.oldStart}`;

/**
 * Delta between the hunks last sent (key → metadata) and the current metadata.
 * @returns {{upsert:object[], remove:{path:string, oldStart:number}[], next:Record<string, object>}}
 */
export function hunkDelta(prev = {}, meta = []) {
  const next = {};
  for (const h of meta) next[hunkKey(h)] = h;
  const upsert = [];
  for (const [k, h] of Object.entries(next)) {
    if (!prev[k] || JSON.stringify(prev[k]) !== JSON.stringify(h)) upsert.push(h);
  }
  const remove = Object.keys(prev)
    .filter((k) => !(k in next))
    .map((k) => ({ path: prev[k].path, oldStart: prev[k].oldStart }));
  return { upsert, remove, next };
}
