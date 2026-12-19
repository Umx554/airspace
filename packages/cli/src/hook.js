// hook.js — `airspace hook-pre-edit`, the zero-token path (ARCHITECTURE §9.3, F2).
// Claude Code PreToolUse on Read|Edit|Write|NotebookEdit: resolve the lines the tool
// touches, compare them with other sessions' hunks in the local radar cache and
// return ≤ 2 lines of context — or nothing. No git process, no network, never blocks.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findGitDirFast } from './git.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin.js');
export const KEEPALIVE_THROTTLE_MS = 60 * 1000;
const DEFAULT_HEARTBEAT_SEC = 300;

export const MED_GAP = 10; // same as the engine (FR5)
export const NUDGE_REPEAT_MS = 10 * 60 * 1000; // an identical nudge is not repeated within 10 min
export const MAX_LINE = 220;

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

const toPosix = (p) => p.split(path.sep).join('/');

/** Branch checked out in a git dir, read from HEAD directly (null when detached). */
export function branchFromGitDir(gd) {
  try {
    const m = /^ref: refs\/heads\/(.+)\s*$/.exec(fs.readFileSync(path.join(gd, 'HEAD'), 'utf8'));
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

/** 1-based line range [lo, hi] of `needle` in `text` (all occurrences with `all`), or null. */
export function lineRangeOf(text, needle, all = false) {
  if (!needle) return null;
  let idx = text.indexOf(needle);
  if (idx < 0) return null;
  const lineAt = (i) => {
    let n = 1;
    for (let k = text.indexOf('\n'); k !== -1 && k < i; k = text.indexOf('\n', k + 1)) n++;
    return n;
  };
  const span = (needle.endsWith('\n') ? needle.slice(0, -1) : needle).split('\n').length - 1;
  const lo = lineAt(idx);
  let hi = lo + span;
  if (all) {
    for (let j = text.indexOf(needle, idx + needle.length); j !== -1; j = text.indexOf(needle, j + needle.length)) idx = j;
    hi = lineAt(idx) + span;
  }
  return [lo, hi];
}

const countLines = (text) => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

/**
 * Map a current (working tree) line to merge-base coordinates using this session's
 * own hunks. Returns a pseudo-hunk span {oldStart, oldLen}: a line inside an added
 * block maps to the insertion point (oldLen 0).
 */
export function toBase(line, ownHunks) {
  let delta = 0;
  for (const h of [...ownHunks].sort((a, b) => a.newStart - b.newStart)) {
    const nLen = Number(h.newLen) || 0;
    const oLen = Number(h.oldLen) || 0;
    if (nLen > 0 && line >= h.newStart && line < h.newStart + nLen) {
      return oLen > 0 ? { oldStart: h.oldStart, oldLen: oLen } : { oldStart: h.oldStart, oldLen: 0 };
    }
    const before = nLen > 0 ? line < h.newStart : line <= h.newStart;
    if (before) break;
    delta += nLen - oLen;
  }
  return { oldStart: line - delta, oldLen: 1 };
}

/** Map a merge-base line to the current file (inverse of toBase; deleted lines map to where they were). */
export function toCurrent(line, ownHunks) {
  let delta = 0;
  for (const h of [...ownHunks].sort((a, b) => a.oldStart - b.oldStart)) {
    const oLen = Number(h.oldLen) || 0;
    const nLen = Number(h.newLen) || 0;
    if (oLen > 0 && line >= h.oldStart && line < h.oldStart + oLen) return Math.max(1, h.newStart + Math.min(line - h.oldStart, Math.max(0, nLen - 1)));
    const before = oLen > 0 ? line < h.oldStart : line <= h.oldStart;
    if (before) break;
    delta += nLen - oLen;
  }
  return Math.max(1, line + delta);
}

/** Base-coordinate span of a current line range. */
export function baseSpan([lo, hi], ownHunks) {
  const a = toBase(lo, ownHunks);
  const b = toBase(hi, ownHunks);
  const start = a.oldStart;
  const end = b.oldLen > 0 ? b.oldStart + b.oldLen - 1 : b.oldStart;
  if (a.oldLen === 0 && b.oldLen === 0 && a.oldStart === b.oldStart) return { oldStart: start, oldLen: 0 };
  return { oldStart: start, oldLen: Math.max(1, end - start + 1) };
}

// Same interval semantics as the engine's overlap.gap (boundaries; insertions are points).
function spanOf(h) {
  const s = Number(h.oldStart) || 0;
  const l = Number(h.oldLen) || 0;
  return l > 0 ? [s - 1, s + l - 1] : [s, s];
}
export function gap(a, b) {
  const [aLo, aHi] = spanOf(a);
  const [bLo, bHi] = spanOf(b);
  return Math.max(0, bLo - aHi, aLo - bHi);
}

/** What the tool will touch: {range:[lo,hi]|null (null = whole file), editing:boolean}. */
export function touchedRange(toolName, ti, absPath) {
  let text = null;
  try {
    // Tools send old_string with \n line ends; normalise CRLF files so it is found.
    text = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');
  } catch {
    text = null; // new file
  }
  const total = text == null ? 0 : countLines(text);
  switch (toolName) {
    case 'Edit':
    case 'MultiEdit': {
      const olds = toolName === 'MultiEdit' ? (ti.edits ?? []).map((e) => e.old_string) : [ti.old_string];
      let lo = Infinity;
      let hi = -Infinity;
      for (const o of olds) {
        const r = text == null || o == null ? null : lineRangeOf(text, String(o).replace(/\r\n/g, '\n'), !!ti.replace_all);
        if (!r) return { range: null, editing: true };
        lo = Math.min(lo, r[0]);
        hi = Math.max(hi, r[1]);
      }
      return { range: Number.isFinite(lo) ? [lo, hi] : null, editing: true };
    }
    case 'Read': {
      if (!total) return { range: null, editing: false };
      const off = Math.max(1, Number(ti.offset) || 1);
      const lim = Number(ti.limit) || total;
      return { range: [off, Math.min(total, off + lim - 1)], editing: false };
    }
    default: // Write, NotebookEdit: the whole file
      return { range: null, editing: true };
  }
}

const RANK = { HIGH: 3, MED: 2, POSSIBLE: 1, FILE: 0 };
const fmtRange = (lo, hi) => (lo === hi ? `line ${lo}` : `lines ${lo}–${hi}`);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function who(s) {
  const issue = s.issueKey ? `${s.issueKey}` : 'no issue';
  const intent = s.intent ? `: "${clip(s.intent, 60)}"` : '';
  return `${s.kind === 'human' ? 'human ' : ''}${s.label || s.id.slice(0, 8)} (${issue}${intent})`;
}

/**
 * Pure core: the nudge text for one tool call, or null.
 * @param {{radar:object, me:object|null, ownIds:string[], ownHunks:object[], relPath:string,
 *          range:[number,number]|null, editing:boolean}} o
 */
export function nudgeFor({ radar, me, ownIds, ownHunks, relPath, range, editing }) {
  const own = new Set(ownIds);
  const mine = ownHunks.filter((h) => h.path === relPath || h.oldPath === relPath);
  const basePath = mine.find((h) => h.oldPath)?.oldPath ?? relPath;
  const mySpan = range ? baseSpan(range, mine) : null;
  const hits = [];
  for (const s of radar.sessions ?? []) {
    if (own.has(s.id) || s.status === 'expired' || s.status === 'merged' || s.status === 'abandoned') continue;
    const theirs = (s.hunks ?? []).filter((h) => !h.ws && ((h.oldPath ?? h.path) === basePath || h.path === relPath));
    if (!theirs.length) continue;
    let sev = mySpan ? null : 'FILE';
    const near = [];
    for (const h of theirs) {
      if (!mySpan) {
        near.push(h);
        continue;
      }
      const g = gap(mySpan, h);
      const hs = g === 0 ? 'HIGH' : g <= MED_GAP ? 'MED' : null;
      if (!hs) continue;
      near.push(h);
      if (!sev || RANK[hs] > RANK[sev]) sev = hs;
    }
    if (!near.length) continue;
    hits.push({ s, sev, hunks: near });
  }
  // Possible silent conflicts the server found (shared identifiers across files).
  for (const o of radar.overlaps ?? []) {
    if (o.severity !== 'POSSIBLE' || !me) continue;
    const mineSide = o.a === me.id ? 'a' : o.b === me.id ? 'b' : null;
    if (!mineSide) continue;
    const myPath = mineSide === 'a' ? o.path : (o.pathB ?? o.path);
    const otherPath = mineSide === 'a' ? (o.pathB ?? o.path) : o.path;
    if (myPath !== basePath || otherPath === basePath) continue;
    const s = (radar.sessions ?? []).find((x) => x.id === (mineSide === 'a' ? o.b : o.a));
    if (!s || hits.some((h) => h.s.id === s.id)) continue;
    hits.push({ s, sev: 'POSSIBLE', otherPath });
  }
  if (!hits.length) return null;
  hits.sort((x, y) => RANK[y.sev] - RANK[x.sev] || (x.s.kind === 'human' ? -1 : 0) - (y.s.kind === 'human' ? -1 : 0));
  const top = hits[0];
  let line1;
  if (top.sev === 'POSSIBLE') {
    line1 = `Airspace: ${who(top.s)} changed identifiers used here in ${top.otherPath} — possible interaction (not a git conflict).`;
  } else {
    const rs = top.hunks
      .slice(0, 3)
      .map((h) => {
        const lo = toCurrent(Math.max(1, h.oldStart), mine);
        const hi = toCurrent(Math.max(1, h.oldStart + Math.max(1, h.oldLen) - 1), mine);
        return h.oldLen > 0 ? fmtRange(lo, Math.max(lo, hi)) : `after line ${lo}`;
      })
      .join(', ');
    const rel = top.sev === 'HIGH' ? ' — same lines as yours' : top.sev === 'MED' ? ' — next to yours' : '';
    line1 = `Airspace: ${who(top.s)} is editing ${relPath} ${rs}${top.hunks.length > 3 ? ', …' : ''}${editing ? rel : ''}.`;
  }
  // Line 2, most important first: human priority, the decision, other sessions, advice.
  const extra = [];
  if (top.s.kind === 'human' && me?.kind !== 'human') extra.push('A human is working here: their change takes priority.');
  const dec = (radar.decisions ?? []).find(
    (d) =>
      ['OPEN', 'STALE'].includes(d.state) &&
      me &&
      d.path === basePath &&
      [d.a, d.b].includes(me.id) &&
      [d.a, d.b].includes(top.s.id),
  );
  if (dec) extra.push(`Decision ${dec.jiraKey || dec.id.slice(0, 12)} is ${dec.state} for this overlap${dec.owner ? ` (owner ${dec.owner})` : ''}; merge waits for it.`);
  if (hits.length > 1) extra.push(`+${hits.length - 1} more session${hits.length > 2 ? 's' : ''} in this file (airspace status).`);
  if (!dec && top.sev === 'HIGH' && editing) extra.push('Keep the change minimal or coordinate; differing intents go to the owner as a decision.');
  const line2 = extra.length ? extra.slice(0, 2).join(' ') : null;
  return [clip(line1, MAX_LINE), line2 && clip(line2, MAX_LINE)].filter(Boolean).join('\n');
}

/**
 * Keep the session alive while an agent only reads or thinks (FR12): when nothing has
 * reached the server for `heartbeatSec`, start one detached `airspace sync` (it sends a
 * heartbeat, or the delta). Throttled to one spawn per minute; never waits for it.
 * @returns {boolean} whether a sync was started
 */
export function keepAlive({ root, sd, st, heartbeatSec = DEFAULT_HEARTBEAT_SEC, now, spawnImpl = spawn }) {
  if (!st) return false;
  const last = Math.max(st.lastAttemptAt ?? 0, st.lastHeartbeatAt ?? 0);
  if (now - last < heartbeatSec * 1000) return false;
  const marker = path.join(sd, 'keepalive.json');
  const prev = readJson(marker)?.at ?? 0;
  if (now - prev < KEEPALIVE_THROTTLE_MS) return false;
  try {
    fs.writeFileSync(marker, JSON.stringify({ at: now }));
    const child = spawnImpl(process.execPath, [BIN, 'sync', '--quiet', '--background'], { cwd: root, detached: true, stdio: 'ignore' });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * Full hook: hook JSON in, Claude Code hook JSON out (or '' for silence).
 * @param {object} input parsed stdin (tool_name, tool_input, cwd)
 * @param {{now?:number, dedupe?:boolean, spawnImpl?:Function}} [o]
 */
export function preEdit(input, { now = Date.now(), dedupe = true, spawnImpl } = {}) {
  const ti = input?.tool_input ?? {};
  const file = ti.file_path || ti.notebook_path || ti.path;
  if (!file) return '';
  const abs = path.resolve(input.cwd || process.cwd(), String(file));
  const g = findGitDirFast(abs);
  if (!g) return '';
  const sd = path.join(g.gitDir, 'airspace');
  const sessions = readJson(path.join(sd, 'session.json'))?.sessions ?? {};
  const branch = branchFromGitDir(g.gitDir);
  const me = branch ? (sessions[branch] ?? null) : null;
  const syncAll = readJson(path.join(sd, 'sync.json')) ?? {};
  if (me) {
    const cfg = readJson(path.join(g.root, '.airspace.json'));
    keepAlive({ root: g.root, sd, st: syncAll[me.id], heartbeatSec: Number(cfg?.heartbeatSec) || DEFAULT_HEARTBEAT_SEC, now, spawnImpl });
  }
  const radar = readJson(path.join(sd, 'radar.json'));
  if (!radar?.sessions?.length) return '';
  const relPath = toPosix(path.relative(g.root, abs));
  if (relPath.startsWith('..')) return '';
  const ownIds = Object.values(sessions).map((s) => s.id);
  const ownHunks = me ? Object.values(syncAll[me.id]?.hunks ?? {}) : [];
  const { range, editing } = touchedRange(input.tool_name, ti, abs);
  const text = nudgeFor({ radar, me, ownIds, ownHunks, relPath, range, editing });
  if (!text) return '';
  if (dedupe) {
    const file = path.join(sd, 'nudges.json');
    const seen = readJson(file) ?? {};
    const key = crypto.createHash('sha1').update(`${me?.id}\0${relPath}\0${text}`).digest('hex').slice(0, 16);
    if (seen[key] && now - seen[key] < NUDGE_REPEAT_MS) return '';
    for (const [k, t] of Object.entries(seen)) if (now - t >= NUDGE_REPEAT_MS) delete seen[k];
    seen[key] = now;
    try {
      fs.writeFileSync(file, JSON.stringify(seen));
    } catch {
      /* best effort */
    }
  }
  const hookEventName = input.hook_event_name || 'PreToolUse';
  return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } });
}
