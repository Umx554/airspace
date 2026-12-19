// P2.5 airspace hook-pre-edit — resolve lines from tool input; ≤ 2 lines; silent otherwise; fast.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir, write, engineC, cleanEnv } from './helpers.js';
import { lineRangeOf, toBase, toCurrent, baseSpan, gap, nudgeFor, preEdit, touchedRange, branchFromGitDir } from '../src/hook.js';
import { findGitDirFast } from '../src/git.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'bin.js');

test('lineRangeOf: first occurrence, multi-line, replace_all spans all', () => {
  const text = 'a\nb\nc\nb\ne\n';
  assert.deepEqual(lineRangeOf(text, 'b'), [2, 2]);
  assert.deepEqual(lineRangeOf(text, 'b\nc'), [2, 3]);
  assert.deepEqual(lineRangeOf(text, 'b\nc\n'), [2, 3]);
  assert.deepEqual(lineRangeOf(text, 'b', true), [2, 4]);
  assert.equal(lineRangeOf(text, 'zzz'), null);
  assert.equal(lineRangeOf(text, ''), null);
});

test('toBase/toCurrent map lines across this session’s own hunks', () => {
  // Own edits: lines 5–6 replaced by 3 lines (new 5–7), and 2 lines inserted after base 20 (new 22–23).
  const own = [
    { path: 'f', oldStart: 5, oldLen: 2, newStart: 5, newLen: 3 },
    { path: 'f', oldStart: 20, oldLen: 0, newStart: 22, newLen: 2 },
  ];
  assert.deepEqual(toBase(3, own), { oldStart: 3, oldLen: 1 });
  assert.deepEqual(toBase(6, own), { oldStart: 5, oldLen: 2 }); // inside a modified block
  assert.deepEqual(toBase(10, own), { oldStart: 9, oldLen: 1 }); // shifted by +1
  assert.deepEqual(toBase(22, own), { oldStart: 20, oldLen: 0 }); // inside an inserted block
  assert.deepEqual(toBase(30, own), { oldStart: 27, oldLen: 1 }); // shifted by +3
  assert.equal(toCurrent(3, own), 3);
  assert.equal(toCurrent(9, own), 10);
  assert.equal(toCurrent(27, own), 30);
  assert.equal(toCurrent(6, own), 6);
  assert.deepEqual(baseSpan([10, 12], own), { oldStart: 9, oldLen: 3 });
  assert.deepEqual(baseSpan([22, 23], own), { oldStart: 20, oldLen: 0 });
  // Deletion (newLen 0): lines after it shift up.
  const del = [{ path: 'f', oldStart: 4, oldLen: 3, newStart: 3, newLen: 0 }];
  assert.deepEqual(toBase(3, del), { oldStart: 3, oldLen: 1 });
  assert.deepEqual(toBase(4, del), { oldStart: 7, oldLen: 1 });
  assert.equal(toCurrent(7, del), 4);
  assert.equal(gap({ oldStart: 10, oldLen: 3 }, { oldStart: 12, oldLen: 1 }), 0);
  assert.equal(gap({ oldStart: 10, oldLen: 1 }, { oldStart: 21, oldLen: 1 }), 10);
});

const ME = { id: 'me-1', kind: 'agent', label: 'me', branch: 'feat/a' };
const OTHER = {
  id: 'other-1',
  kind: 'agent',
  label: 'agent-b',
  issueKey: 'PAY-14',
  intent: 'Rewrite retry backoff',
  branch: 'feat/b',
  hunks: [{ path: 'src/engine.c', oldStart: 200, oldLen: 141, newStart: 200, newLen: 150, fp: 'x', ids: [] }],
};

function radarWith(...sessions) {
  return { version: 3, sessions: [ME, ...sessions], overlaps: [], decisions: [] };
}

test('nudgeFor: overlapping edit → ≤ 2 factual lines; far or other file → silent', () => {
  const base = { radar: radarWith(OTHER), me: ME, ownIds: [ME.id], ownHunks: [], relPath: 'src/engine.c', editing: true };
  const hit = nudgeFor({ ...base, range: [210, 215] });
  const lines = hit.split('\n');
  assert.ok(lines.length <= 2);
  assert.equal(lines[0], 'Airspace: agent-b (PAY-14: "Rewrite retry backoff") is editing src/engine.c lines 200–340 — same lines as yours.');
  assert.match(lines[1], /coordinate/);
  assert.match(nudgeFor({ ...base, range: [345, 346] }), /next to yours/); // gap 4 → MED
  assert.equal(nudgeFor({ ...base, range: [10, 20] }), null); // far: LOW is radar-only
  assert.equal(nudgeFor({ ...base, relPath: 'src/other.c', range: [210, 215] }), null);
  assert.equal(nudgeFor({ ...base, ownIds: [ME.id, OTHER.id], range: [210, 215] }), null, 'never about yourself');
  // Whole-file tools (Write) and Read without a range: file-level notice.
  assert.match(nudgeFor({ ...base, range: null }), /is editing src\/engine\.c lines 200–340\.$/m);
  // Whitespace-only and expired sessions are ignored.
  assert.equal(nudgeFor({ ...base, radar: radarWith({ ...OTHER, hunks: [{ ...OTHER.hunks[0], ws: true }] }), range: [210, 215] }), null);
  assert.equal(nudgeFor({ ...base, radar: radarWith({ ...OTHER, status: 'expired' }), range: [210, 215] }), null);
});

test('nudgeFor: line numbers shown in the reader’s current coordinates', () => {
  // I inserted 10 lines at the top: their base line 200 is my line 210.
  const own = [{ path: 'src/engine.c', oldStart: 0, oldLen: 0, newStart: 1, newLen: 10 }];
  const t = nudgeFor({ radar: radarWith(OTHER), me: ME, ownIds: [ME.id], ownHunks: own, relPath: 'src/engine.c', range: [215, 216], editing: true });
  assert.match(t, /lines 210–350/);
});

test('nudgeFor: human priority, open decision, more sessions, possible interaction', () => {
  const human = { ...OTHER, id: 'h-1', kind: 'human', label: 'Dana' };
  const radar = {
    version: 9,
    sessions: [ME, OTHER, human],
    overlaps: [],
    decisions: [{ id: 'dec-123456789abc', a: ME.id, b: 'h-1', path: 'src/engine.c', state: 'OPEN', owner: 'lead-1', jiraKey: 'AIR-42' }],
  };
  const t = nudgeFor({ radar, me: ME, ownIds: [ME.id], ownHunks: [], relPath: 'src/engine.c', range: [210, 211], editing: true });
  const [l1, l2] = t.split('\n');
  assert.match(l1, /^Airspace: human Dana \(PAY-14/);
  assert.match(l2, /A human is working here: their change takes priority/);
  assert.match(l2, /Decision AIR-42 is OPEN for this overlap \(owner lead-1\)/);
  assert.equal(t.split('\n').length, 2);
  const two = nudgeFor({ radar: { ...radar, decisions: [] }, me: ME, ownIds: [ME.id], ownHunks: [], relPath: 'src/engine.c', range: [210, 211], editing: true });
  assert.match(two, /\+1 more session in this file/);
  const possible = {
    version: 1,
    sessions: [ME, { ...OTHER, hunks: [{ path: 'config.yaml', oldStart: 2, oldLen: 1, newStart: 2, newLen: 1 }] }],
    overlaps: [{ a: ME.id, b: OTHER.id, path: 'src/engine.c', pathB: 'config.yaml', severity: 'POSSIBLE' }],
    decisions: [],
  };
  assert.match(
    nudgeFor({ radar: possible, me: ME, ownIds: [ME.id], ownHunks: [], relPath: 'src/engine.c', range: [5, 5], editing: true }),
    /changed identifiers used here in config\.yaml — possible interaction/,
  );
});

function fakeRepo({ withRadar = true } = {}) {
  const root = tmpDir();
  const gd = path.join(root, '.git');
  fs.mkdirSync(path.join(gd, 'airspace'), { recursive: true });
  fs.writeFileSync(path.join(gd, 'HEAD'), 'ref: refs/heads/feat/a\n');
  write(root, 'src/engine.c', engineC(400));
  const sd = path.join(gd, 'airspace');
  fs.writeFileSync(path.join(sd, 'session.json'), JSON.stringify({ sessions: { 'feat/a': ME } }));
  // Recent server contact (far future) so the keep-alive never spawns a sync from these fakes.
  fs.writeFileSync(path.join(sd, 'sync.json'), JSON.stringify({ [ME.id]: { hunks: {}, lastAttemptAt: 9e15 } }));
  if (withRadar) fs.writeFileSync(path.join(sd, 'radar.json'), JSON.stringify(radarWith(OTHER)));
  return root;
}

const editInput = (root, oldLine, extra = {}) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Edit',
  cwd: root,
  tool_input: { file_path: path.join(root, 'src/engine.c'), old_string: oldLine, new_string: 'x', ...extra },
});

test('preEdit: resolves Edit/Read/Write ranges from the real file; hook JSON; dedupe', () => {
  const root = fakeRepo();
  const lines = engineC(400).split('\n');
  assert.equal(findGitDirFast(path.join(root, 'src', 'engine.c')).root, root);
  assert.equal(branchFromGitDir(path.join(root, '.git')), 'feat/a');
  assert.deepEqual(touchedRange('Edit', { old_string: lines[211] }, path.join(root, 'src/engine.c')), { range: [212, 212], editing: true });
  assert.deepEqual(touchedRange('Read', { offset: 100, limit: 20 }, path.join(root, 'src/engine.c')), { range: [100, 119], editing: false });
  assert.deepEqual(touchedRange('Write', {}, path.join(root, 'nope.c')), { range: null, editing: true });

  const out = preEdit(editInput(root, lines[211]), { now: 1000 });
  const j = JSON.parse(out);
  assert.equal(j.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(j.hookSpecificOutput.additionalContext, /agent-b .* is editing src\/engine\.c lines 200–340 — same lines as yours\./);
  assert.equal(j.hookSpecificOutput.permissionDecision, undefined, 'never decides permissions');
  assert.equal(preEdit(editInput(root, lines[211]), { now: 2000 }), '', 'same nudge not repeated within 10 min');
  assert.notEqual(preEdit(editInput(root, lines[211]), { now: 1000 + 10 * 60 * 1000 }), '');
  // Far edit, unknown file, missing radar, garbage → silent.
  assert.equal(preEdit(editInput(root, lines[20]), { now: 1 }), '');
  assert.equal(preEdit({ tool_name: 'Edit', tool_input: { file_path: '/nonexistent/x.c', old_string: 'a' } }), '');
  assert.equal(preEdit({ tool_name: 'Bash', tool_input: { command: 'ls' } }), '');
  assert.equal(preEdit(editInput(fakeRepo({ withRadar: false }), lines[211])), '');
  // Read of the region is a heads-up too (D19: agents Read before they Edit).
  const read = preEdit({ tool_name: 'Read', cwd: root, tool_input: { file_path: 'src/engine.c', offset: 190, limit: 30 } }, { now: 5 });
  assert.match(JSON.parse(read).hookSpecificOutput.additionalContext, /is editing src\/engine\.c lines 200–340/);
});

test('preEdit core stays under 50 ms (NFR1, local cache only)', () => {
  const root = fakeRepo();
  // A busy radar: 40 sessions × 50 hunks.
  const sessions = [ME];
  for (let i = 0; i < 40; i++) {
    sessions.push({
      ...OTHER,
      id: `o-${i}`,
      hunks: Array.from({ length: 50 }, (_, k) => ({ path: k % 2 ? 'src/engine.c' : `src/f${k}.c`, oldStart: 1 + k * 8, oldLen: 3, newStart: 1 + k * 8, newLen: 3 })),
    });
  }
  fs.writeFileSync(path.join(root, '.git', 'airspace', 'radar.json'), JSON.stringify({ version: 1, sessions, overlaps: [], decisions: [] }));
  const lines = engineC(400).split('\n');
  preEdit(editInput(root, lines[211]), { now: 0, dedupe: false }); // warm-up
  const times = [];
  for (let i = 0; i < 20; i++) {
    const t0 = process.hrtime.bigint();
    preEdit(editInput(root, lines[100 + i]), { now: i, dedupe: false });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  const median = times[10];
  assert.ok(median < 50, `median ${median.toFixed(2)} ms`);
});

test('hook-pre-edit process: exits 0 on garbage, prints hook JSON on overlap, nothing otherwise', () => {
  const root = fakeRepo();
  const lines = engineC(400).split('\n');
  const env = cleanEnv();
  const run = (input) => spawnSync(process.execPath, [BIN, 'hook-pre-edit'], { input, encoding: 'utf8', env });
  const garbage = run('not json{');
  assert.equal(garbage.status, 0);
  assert.equal(garbage.stdout, '');
  assert.equal(run('').status, 0);
  const far = run(JSON.stringify(editInput(root, lines[20])));
  assert.equal(far.status, 0);
  assert.equal(far.stdout, '');
  const times = [];
  const outs = [];
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const r = run(JSON.stringify(editInput(root, lines[205 + i])));
    times.push(Date.now() - t0);
    assert.equal(r.status, 0);
    outs.push(r.stdout);
  }
  assert.match(JSON.parse(outs[0]).hookSpecificOutput.additionalContext, /agent-b/);
  assert.deepEqual(outs.slice(1), ['', '', '', ''], 'identical nudge de-duplicated across processes');
  times.sort((a, b) => a - b);
  // Whole process incl. Node startup; budget relaxed to < 150 ms on dev machines (D20). CI boxes vary, so
  // only a generous ceiling is asserted here and the median is reported.
  console.log(`hook-pre-edit process median ${times[2]} ms (5 runs)`);
  assert.ok(times[2] < 1500, `median ${times[2]} ms`);
});
