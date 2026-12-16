import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../src/index.js';
import {
  analyse,
  clearanceFor,
  prepareSession,
  fpIndex,
  hunkMetadata,
  linesChanged,
  findOverlaps,
  reconcile,
  filterNoise,
  classify,
  decide,
  choiceFor,
  closeDecision,
} from '../src/index.js';

const T0 = 1_766_000_000_000;
const h = (path, oldStart, oldLen, fp, extra = {}) => ({ path, oldStart, oldLen, newStart: oldStart, newLen: oldLen, fp, ids: [], ...extra });
const s = (id, hunks, extra = {}) => ({ id, kind: 'agent', issueKey: `K-${id}`, hunks, startedAt: T0, ...extra });

test('index re-exports every module without clashes', () => {
  for (const name of [
    'parseDiff', 'attachFingerprints', 'locate', 'filterNoise', 'attachIdentifiers', 'findOverlaps', 'route',
    'reconcile', 'reask', 'closeDecision', 'buildPlan', 'cycleDecisions', 'clearance', 'analyse', 'clearanceFor',
  ]) {
    assert.equal(typeof engine[name], 'function', name);
  }
  assert.equal(engine.close, undefined, 'decisions.close is exported as closeDecision');
});

test('regression: findOverlaps carries fpsA/fpsB so reconcile pins real fingerprints', () => {
  // findOverlaps lists hunk *indices*; reconcile used to read `.fp` off them and pinned [].
  const A = s('a', [h('f.c', 10, 2, 'fa1'), h('f.c', 11, 1, 'fa2')]);
  const B = s('b', [h('f.c', 10, 1, 'fb1')], { kind: 'human', issueKey: 'K-b', lead: 'L' });
  const [o] = findOverlaps([A, B]);
  assert.deepEqual(o.fpsA, ['fa1', 'fa2']);
  assert.deepEqual(o.fpsB, ['fb1']);
  const { decisions } = reconcile([], [o], { a: A, b: B }, {}, T0);
  assert.deepEqual(decisions[0].pinned, { a: ['fa1', 'fa2'], b: ['fb1'] });
  assert.equal(decisions[0].owner, 'L');
});

test('metadata-only hunks: client ws flag kept, newLen-only insertions still overlap', () => {
  const { kept, dropped } = filterNoise([{ path: 'x.c', oldStart: 1, oldLen: 1, newStart: 1, newLen: 1, ws: true }]);
  assert.equal(kept.length, 0);
  assert.equal(dropped[0].noise, 'whitespace');
  // A renamed file with an insertion but no source lines is not a "pure rename".
  const ins = { path: 'n.c', oldPath: 'o.c', rename: true, oldStart: 5, oldLen: 0, newStart: 6, newLen: 2 };
  assert.equal(classify(ins, { path: 'o.c', oldStart: 5, oldLen: 1, newStart: 5, newLen: 1 }), 'HIGH');
});

test('prepareSession keeps client metadata when no base or salt is given', () => {
  const p = prepareSession({ id: 'a', hunks: [{ path: 'f.c', oldStart: 1, oldLen: 1, newStart: 1, newLen: 2 }] });
  assert.deepEqual(p.hunks[0].fp, null);
  assert.deepEqual(p.hunks[0].ids, []);
  assert.equal(p.linesChanged, 3);
  const q = prepareSession({ id: 'b', hunks: [h('f.c', 1, 1, 'keep', { ids: ['i1'] })], linesChanged: 7 });
  assert.equal(q.hunks[0].fp, 'keep');
  assert.deepEqual(q.hunks[0].ids, ['i1']);
  assert.equal(q.linesChanged, 7);
  const r = prepareSession({ id: 'c', diff: '' });
  assert.deepEqual(r.hunks, []);
  assert.equal('diff' in r, false);
  const lf = prepareSession({ id: 'd', hunks: [h('my.lock', 1, 1, 'x')] }, { lockfiles: ['my.lock'] });
  assert.equal(lf.dropped[0].noise, 'lockfile');
  const ctx = prepareSession(
    { id: 'e', hunks: [{ path: 'f.c', oldStart: 3, oldLen: 1, newStart: 3, newLen: 1, added: ['x'], removed: ['y'] }] },
    { baseLinesFor: () => 'a\nb\nc\nd\ne', context: 1 },
  );
  assert.equal(ctx.hunks[0].fp.length, 16);
});

test('linesChanged, hunkMetadata and fpIndex', () => {
  assert.equal(linesChanged(undefined), 0);
  assert.equal(linesChanged([{ oldLen: 2, newLen: 3 }, {}]), 5);
  assert.deepEqual(hunkMetadata({ path: 'p', oldStart: 1, added: ['secret'], removed: ['x'], fp: 'f', extra: 1 }), {
    path: 'p',
    oldStart: 1,
    fp: 'f',
  });
  const idx = fpIndex([
    { id: 'a', hunks: [h('new.c', 1, 1, 'f2', { oldPath: 'old.c' }), h('new.c', 9, 1, 'f1', { oldPath: 'old.c' }), h('z.c', 1, 1, null)] },
    { id: 'b' },
  ]);
  assert.deepEqual(idx, { a: { 'old.c': ['f1', 'f2'], 'new.c': ['f1', 'f2'] }, b: {} });
  assert.deepEqual(fpIndex(undefined), {});
});

test('analyse requires now and is pure (same input, same output)', () => {
  assert.throws(() => analyse({ sessions: [] }), /now/);
  assert.throws(() => analyse(), /now/);
  const input = { sessions: [s('a', [h('f.c', 1, 1, 'x')]), s('b', [h('f.c', 1, 1, 'y')])], now: T0 };
  assert.deepEqual(analyse(input), analyse(input));
  const empty = analyse({ now: T0 });
  assert.deepEqual(empty.overlaps, []);
  assert.deepEqual(empty.plan, { order: [], edges: [], cycles: [] });
});

test('analyse: policy.medGap and autoReask=false', () => {
  const A = s('a', [h('f.c', 1, 1, 'x')]);
  const B = s('b', [h('f.c', 5, 1, 'y')]);
  assert.equal(analyse({ sessions: [A, B], now: T0 }).overlaps[0].severity, 'MED');
  assert.equal(analyse({ sessions: [A, B], now: T0, policy: { medGap: 2 } }).overlaps[0].severity, 'LOW');

  const A2 = s('a', [h('f.c', 5, 1, 'x')]);
  const r = analyse({ sessions: [A2, B], now: T0 });
  const d = decide(r.decisions[0], { choice: 'A_FIRST', now: T0 });
  const moved = s('a', [h('f.c', 5, 2, 'x2')]);
  const manual = analyse({ sessions: [moved, B], decisions: [d], now: T0 + 1, policy: { autoReask: false } });
  assert.deepEqual(manual.events.map((e) => e.type), ['stale']);
  assert.equal(manual.decisions[0].state, 'STALE');
  // A later run with the decision still STALE re-asks (auto) without a new stale event.
  const auto = analyse({ sessions: [moved, B], decisions: manual.decisions, now: T0 + 2 });
  assert.deepEqual(auto.events.map((e) => e.type), ['reask']);
  assert.deepEqual(auto.decisions[0].pinned.a, ['x2']);
});

test('analyse: decided precedences that form a cycle create one cycle decision; deciding it breaks the cycle', () => {
  // Three sessions all HIGH on f.c, each pair decided so that a→b, b→c, c→a.
  const S = ['a', 'b', 'c'].map((id) => s(id, [h('f.c', 1, 1, `fp-${id}`)]));
  const r0 = analyse({ sessions: S, now: T0 });
  assert.equal(r0.decisions.length, 3);
  const want = { 'a|b': 'a', 'b|c': 'b', 'a|c': 'c' };
  const decided = r0.decisions.map((d) => decide(d, { choice: choiceFor(d, want[`${d.a}|${d.b}`], 'A_FIRST'), now: T0 }));
  const r1 = analyse({ sessions: S, decisions: decided, now: T0 + 1, policy: { cycleOwner: 'lead' } });
  assert.deepEqual(r1.plan.cycles, [['a', 'b', 'c']]);
  const cyc = r1.decisions.find((d) => d.reason === 'cycle');
  assert.equal(cyc.state, 'OPEN');
  assert.equal(cyc.owner, 'lead');
  assert.deepEqual(cyc.members, ['a', 'b', 'c']);
  assert.deepEqual(r1.events, [{ type: 'created', decisionId: cyc.id }]);
  for (const id of ['a', 'b', 'c']) assert.ok(clearanceFor(r1, { sessionId: id }).reasons.some((x) => x.ref === cyc.id));

  // Idempotent: no second cycle decision.
  const r2 = analyse({ sessions: S, decisions: r1.decisions, now: T0 + 2 });
  assert.deepEqual(r2.events, []);

  // Deciding the cycle (a first) breaks it.
  const done = r2.decisions.map((d) => (d.id === cyc.id ? decide(d, { choice: 'A_FIRST', now: T0 + 3 }) : d));
  const r3 = analyse({ sessions: S, decisions: done, now: T0 + 4 });
  assert.deepEqual(r3.plan.cycles, []);
  assert.equal(r3.plan.order[0], 'a');

  // If the cycle disappears while its decision is still OPEN (one side dropped), it closes.
  const reopened = r2.decisions.map((d) =>
    d.reason === 'overlap' && d.a === 'a' && d.b === 'c' ? decide({ ...d, state: 'OPEN' }, { choice: 'A_FIRST', now: T0 + 5 }) : d,
  );
  const r4 = analyse({ sessions: S, decisions: reopened, now: T0 + 6 });
  assert.deepEqual(r4.plan.cycles, []);
  assert.deepEqual(r4.events, [{ type: 'closed', decisionId: cyc.id }]);
  assert.equal(r4.decisions.find((d) => d.id === cyc.id).state, 'CLOSED');
  assert.equal(closeDecision(cyc, T0 + 7).state, 'CLOSED');
});

test('clearanceFor: unknown session, branch lookup skips merged sessions, policy', () => {
  const A = s('a', [h('f.c', 1, 1, 'x')], { branch: 'feat', mergedAt: T0 });
  const B = s('b', [h('g.c', 1, 1, 'y')], { branch: 'feat', headSha: 'h1', lastSyncSha: 'h1' });
  const r = analyse({ sessions: [A, B], now: T0 });
  const c = clearanceFor(r, { branch: 'feat' });
  assert.equal(c.verdict, 'CLEARED');
  assert.equal(c.headSha, 'h1');
  const u = clearanceFor(r, { branch: 'nope', headSha: 'z' });
  assert.equal(u.verdict, 'UNKNOWN');
  assert.equal(u.allowed, true);
  assert.equal(clearanceFor(r, { sessionId: 'zz', policy: { unknown: 'BLOCK' } }).allowed, false);
  assert.equal(clearanceFor(undefined, {}).verdict, 'UNKNOWN');
  assert.equal(clearanceFor(r).verdict, 'UNKNOWN');
});
