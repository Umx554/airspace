import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  HOUR_MS,
  decisionId,
  createDecision,
  decide,
  checkStale,
  reask,
  close,
  reconcile,
  choiceFor,
  isDone,
  normFps,
} from '../src/decisions.js';

const T0 = 1_766_000_000_000;
const MIN = 60 * 1000;

const sess = (id, extra = {}) => ({
  id,
  kind: 'agent',
  issueKey: `K-${id}`,
  intent: `intent ${id}`,
  baseSha: 'base',
  branch: `b-${id}`,
  startedAt: T0,
  linesChanged: 10,
  ...extra,
});

const ov = (a, b, path, fpsA, fpsB, extra = {}) => ({
  a,
  b,
  path,
  severity: 'HIGH',
  hunksA: fpsA.map((fp) => ({ fp })),
  hunksB: fpsB.map((fp) => ({ fp })),
  route: { action: 'decision' },
  ...extra,
});

const mk = (extra = {}) =>
  createDecision({ a: 's1', b: 's2', path: 'src/x.c', fpsA: ['f1', 'f2'], fpsB: ['g1'], now: T0, ...extra });

describe('decisionId', () => {
  test('deterministic, 16 hex chars, order-insensitive in sessions', () => {
    const id = decisionId('s1', 's2', 'p', 'overlap');
    assert.match(id, /^[0-9a-f]{16}$/);
    assert.equal(id, decisionId('s2', 's1', 'p', 'overlap'));
    assert.equal(id, decisionId('s1', 's2', 'p'));
  });
  test('path and reason matter', () => {
    assert.notEqual(decisionId('s1', 's2', 'p'), decisionId('s1', 's2', 'q'));
    assert.notEqual(decisionId('s1', 's2', 'p', 'overlap'), decisionId('s1', 's2', 'p', 'cycle'));
    assert.equal(decisionId('s1', 's2', undefined), decisionId('s1', 's2', ''));
  });
});

describe('createDecision', () => {
  test('OPEN, pinned sorted/deduped, owner kept', () => {
    const d = createDecision({ a: 's1', b: 's2', path: 'p', fpsA: ['z', 'a', 'z'], fpsB: [], owner: 'lead', now: T0 });
    assert.equal(d.state, 'OPEN');
    assert.equal(d.reason, 'overlap');
    assert.deepEqual(d.pinned, { a: ['a', 'z'], b: [] });
    assert.equal(d.owner, 'lead');
    assert.equal(d.createdAt, T0);
    assert.deepEqual(d.reasks, []);
    assert.equal(d.escalated, false);
  });
  test('canonicalises a<b and swaps fps', () => {
    const d = createDecision({ a: 's2', b: 's1', path: 'p', fpsA: ['x'], fpsB: ['y'], now: T0 });
    assert.equal(d.a, 's1');
    assert.equal(d.b, 's2');
    assert.deepEqual(d.pinned, { a: ['y'], b: ['x'] });
    assert.equal(d.id, decisionId('s1', 's2', 'p'));
  });
  test('defaults: no owner key, empty path and fps', () => {
    const d = createDecision({ a: 'a', b: 'b', now: T0 });
    assert.equal('owner' in d, false);
    assert.equal(d.path, '');
    assert.deepEqual(d.pinned, { a: [], b: [] });
  });
  test('validates input', () => {
    assert.throws(() => createDecision({ a: 's1', b: 's1', now: T0 }), /distinct/);
    assert.throws(() => createDecision({ a: 's1', now: T0 }), /distinct/);
    assert.throws(() => createDecision({ a: 's1', b: 's2', reason: 'x', now: T0 }), /reason/);
    assert.throws(() => createDecision({ a: 's1', b: 's2' }), /now/);
  });
});

describe('decide', () => {
  test('OPEN → DECIDED, immutable', () => {
    const d = mk();
    const snapshot = structuredClone(d);
    const d2 = decide(d, { choice: 'A_FIRST', note: 'n', now: T0 + 1 });
    assert.equal(d2.state, 'DECIDED');
    assert.equal(d2.choice, 'A_FIRST');
    assert.equal(d2.note, 'n');
    assert.equal(d2.decidedAt, T0 + 1);
    assert.deepEqual(d, snapshot);
    assert.notEqual(d2.pinned, d.pinned);
  });
  test('STALE → DECIDED clears staleSince, drops old note, optional re-pin', () => {
    let d = decide(mk(), { choice: 'BOTH', note: 'old', now: T0 });
    d = checkStale(d, { fpsA: ['f1', 'f3'], fpsB: ['g1'], now: T0 + 5 });
    assert.equal(d.state, 'STALE');
    const d2 = decide(d, { choice: 'B_FIRST', now: T0 + 6, fpsA: ['f3', 'f1'], fpsB: ['g1'] });
    assert.equal(d2.state, 'DECIDED');
    assert.equal('staleSince' in d2, false);
    assert.equal('note' in d2, false);
    assert.deepEqual(d2.pinned, { a: ['f1', 'f3'], b: ['g1'] });
  });
  test('validates choice, state and now', () => {
    assert.throws(() => decide(mk(), { choice: 'NOPE', now: T0 }), /invalid choice/);
    const decided = decide(mk(), { choice: 'DROP_A', now: T0 });
    assert.throws(() => decide(decided, { choice: 'A_FIRST', now: T0 }), /DECIDED/);
    assert.throws(() => decide(close(mk(), T0), { choice: 'A_FIRST', now: T0 }), /CLOSED/);
    assert.throws(() => decide(mk(), { choice: 'A_FIRST' }), /now/);
    assert.throws(() => decide(mk()), /invalid choice/);
  });
  test('choiceFor maps to stored orientation', () => {
    const d = mk();
    assert.equal(choiceFor(d, 's1', 'A_FIRST'), 'A_FIRST');
    assert.equal(choiceFor(d, 's2', 'A_FIRST'), 'B_FIRST');
    assert.equal(choiceFor(d, 's2', 'DROP_A'), 'DROP_B');
    assert.equal(choiceFor(d, 's2', 'DROP_B'), 'DROP_A');
    assert.equal(choiceFor(d, 's2', 'B_FIRST'), 'A_FIRST');
    assert.equal(choiceFor(d, 's2', 'BOTH'), 'BOTH');
  });
});

describe('checkStale — stale only when a pinned fingerprint changes', () => {
  const decided = () => decide(mk(), { choice: 'A_FIRST', now: T0 });
  test('unchanged (any order, duplicates) → same object', () => {
    const d = decided();
    assert.equal(checkStale(d, { fpsA: ['f2', 'f1', 'f1'], fpsB: ['g1'], now: T0 + 1 }), d);
  });
  test('missing side is treated as unchanged', () => {
    const d = decided();
    assert.equal(checkStale(d, { fpsA: undefined, fpsB: ['g1'], now: T0 + 1 }), d);
  });
  test('A side changed → STALE', () => {
    const d = decided();
    const s = checkStale(d, { fpsA: ['f1'], fpsB: ['g1'], now: T0 + 7 });
    assert.equal(s.state, 'STALE');
    assert.equal(s.staleSince, T0 + 7);
    assert.equal(d.state, 'DECIDED');
  });
  test('B side changed → STALE', () => {
    assert.equal(checkStale(decided(), { fpsA: ['f1', 'f2'], fpsB: ['g2'], now: T0 }).state, 'STALE');
  });
  test('only DECIDED can go stale', () => {
    const open = mk();
    assert.equal(checkStale(open, { fpsA: ['zz'], fpsB: ['zz'], now: T0 }), open);
    const closed = close(decided(), T0);
    assert.equal(checkStale(closed, { fpsA: ['zz'], now: T0 }), closed);
  });
});

describe('reask — at most one per hour, escalate on the second', () => {
  const stale = (now = T0) =>
    checkStale(decide(mk(), { choice: 'A_FIRST', note: 'n', now }), { fpsA: ['new'], fpsB: ['g1'], now });

  test('first re-ask reopens', () => {
    const r = reask(stale(), T0 + MIN, { fpsA: ['new'] });
    assert.equal(r.reasked, true);
    assert.equal(r.action, 'reask');
    assert.equal(r.decision.state, 'OPEN');
    assert.deepEqual(r.decision.reasks, [T0 + MIN]);
    assert.equal('choice' in r.decision, false);
    assert.equal('note' in r.decision, false);
    assert.equal('staleSince' in r.decision, false);
    assert.deepEqual(r.decision.pinned.a, ['new']);
    assert.deepEqual(r.decision.pinned.b, ['g1']);
  });

  test('second within the hour → escalate (stays STALE), only once', () => {
    let d = reask(stale(), T0).decision;
    d = decide(d, { choice: 'B_FIRST', now: T0 + 10 * MIN, fpsA: ['new'] });
    d = checkStale(d, { fpsA: ['newer'], fpsB: ['g1'], now: T0 + 20 * MIN });
    const r2 = reask(d, T0 + 30 * MIN);
    assert.equal(r2.reasked, false);
    assert.equal(r2.action, 'escalate');
    assert.equal(r2.decision.state, 'STALE');
    assert.equal(r2.decision.escalated, true);
    assert.equal(r2.decision.escalatedAt, T0 + 30 * MIN);
    assert.deepEqual(r2.decision.reasks, [T0]);
    const r3 = reask(r2.decision, T0 + 40 * MIN);
    assert.equal(r3.action, null);
    assert.equal(r3.decision, r2.decision);
    // after the hour the owner is re-asked again
    const r4 = reask(r2.decision, T0 + HOUR_MS);
    assert.equal(r4.action, 'reask');
    assert.equal(r4.decision.state, 'OPEN');
    assert.deepEqual(r4.decision.reasks, [T0, T0 + HOUR_MS]);
  });

  test('escalation repeats after its own hour passes', () => {
    const d = { ...stale(), reasks: [T0 + 2 * HOUR_MS - MIN], escalated: true, escalatedAt: T0 };
    const r = reask(d, T0 + 2 * HOUR_MS);
    assert.equal(r.action, 'escalate');
    assert.equal(r.decision.escalatedAt, T0 + 2 * HOUR_MS);
  });

  test('missing reasks array tolerated', () => {
    const d = stale();
    delete d.reasks;
    assert.equal(reask(d, T0).action, 'reask');
  });

  test('non-STALE is a no-op', () => {
    const d = mk();
    assert.deepEqual(reask(d, T0), { decision: d, reasked: false, action: null });
  });
});

describe('close / isDone', () => {
  test('close is idempotent', () => {
    const c = close(mk(), T0 + 1);
    assert.equal(c.state, 'CLOSED');
    assert.equal(c.closedAt, T0 + 1);
    assert.equal(close(c, T0 + 2), c);
  });
  test('isDone', () => {
    assert.equal(isDone(undefined), false);
    assert.equal(isDone(sess('x')), false);
    assert.equal(isDone(sess('x', { mergedAt: 1 })), true);
    assert.equal(isDone(sess('x', { abandoned: true })), true);
  });
  test('normFps', () => {
    assert.deepEqual(normFps(undefined), []);
    assert.deepEqual(normFps(['b', 'a', 'b']), ['a', 'b']);
  });
});

describe('reconcile', () => {
  const sessions = { s1: sess('s1'), s2: sess('s2', { kind: 'human', lead: 'lead-h' }), s3: sess('s3', { lead: 'lead-3' }) };

  test('creates decisions only for HIGH + route decision, idempotent', () => {
    const overlaps = [
      ov('s2', 's1', 'a.c', ['b1'], ['a1']),
      ov('s1', 's2', 'a.c', ['a2'], ['b2']), // second hunk pair, same pair+path
      ov('s1', 's3', 'b.c', ['x'], ['y'], { route: { action: 'nudge' } }),
      ov('s1', 's3', 'c.c', ['x'], ['y'], { severity: 'MED' }),
      ov('s1', 's1', 'd.c', ['x'], ['y']),
      ov('s1', 's3', 'e.c', ['x'], ['y'], { route: { action: 'decision', owner: 'routed' } }),
    ];
    const r1 = reconcile([], overlaps, sessions, {}, T0);
    assert.equal(r1.decisions.length, 2);
    const ac = r1.decisions.find((d) => d.path === 'a.c');
    assert.deepEqual(ac.pinned, { a: ['a1', 'a2'], b: ['b1', 'b2'] });
    assert.equal(ac.owner, 'lead-h', 'human lead owns by default');
    assert.equal(r1.decisions.find((d) => d.path === 'e.c').owner, 'routed');
    assert.deepEqual(
      r1.events.map((e) => e.type),
      ['created', 'created'],
    );
    assert.deepEqual(r1.decisions.map((d) => d.id), [...r1.decisions.map((d) => d.id)].sort());

    const r2 = reconcile(r1.decisions, overlaps, sessions, {}, T0 + 1000);
    assert.deepEqual(r2.decisions, r1.decisions);
    assert.deepEqual(r2.events, []);
  });

  test('owner fallback: agent lead, then none', () => {
    const r = reconcile([], [ov('s1', 's3', 'p', ['x'], ['y'])], sessions, {}, T0);
    assert.equal(r.decisions[0].owner, 'lead-3');
    const r2 = reconcile([], [ov('q1', 'q2', 'p', ['x'], ['y'])], {}, {}, T0);
    assert.equal('owner' in r2.decisions[0], false);
    const r3 = reconcile([], [ov('q1', 'q2', 'p', ['x'], [])], {}, {}, T0);
    assert.deepEqual(r3.decisions[0].pinned.b, []);
    const r4 = reconcile([], [{ a: 'q1', b: 'q2', path: 'p', severity: 'HIGH', route: { action: 'decision' }, hunksA: [{}] }], {}, {}, T0);
    assert.deepEqual(r4.decisions[0].pinned, { a: [], b: [] });
  });

  test('does not create for merged/abandoned sessions', () => {
    const s = { ...sessions, s1: sess('s1', { mergedAt: T0 }) };
    assert.equal(reconcile([], [ov('s1', 's2', 'p', ['x'], ['y'])], s, {}, T0).decisions.length, 0);
  });

  test('DECIDED goes STALE when pinned fp changes; not otherwise', () => {
    const o = ov('s1', 's2', 'p', ['x'], ['y']);
    const created = reconcile([], [o], sessions, {}, T0).decisions[0];
    const decided = decide(created, { choice: 'A_FIRST', now: T0 + 1 });
    const same = reconcile([decided], [o], sessions, {}, T0 + 2);
    assert.equal(same.decisions[0], decided);
    assert.deepEqual(same.events, []);
    const changed = reconcile([decided], [ov('s1', 's2', 'p', ['x2'], ['y'])], sessions, {}, T0 + 3);
    assert.equal(changed.decisions[0].state, 'STALE');
    assert.equal(changed.decisions[0].staleSince, T0 + 3);
    assert.deepEqual(changed.events, [{ type: 'stale', decisionId: decided.id }]);
    // STALE stays STALE (re-ask is a separate step) and the pin is not moved
    const again = reconcile(changed.decisions, [ov('s1', 's2', 'p', ['x3'], ['y'])], sessions, {}, T0 + 4);
    assert.equal(again.decisions[0], changed.decisions[0]);
    assert.deepEqual(again.events, []);
  });

  test('DECIDED does not go STALE once one side merged (the decision was carried out, D69)', () => {
    const o = ov('s1', 's2', 'p', ['x'], ['y']);
    const created = reconcile([], [o], sessions, {}, T0).decisions[0];
    const decided = decide(created, { choice: 'A_FIRST', now: T0 + 1 });
    const merged = { ...sessions, s1: sess('s1', { mergedAt: T0 + 2 }) };
    // s2 rebases onto s1: its lines change, but nobody is re-asked
    const r = reconcile([decided], [ov('s1', 's2', 'p', ['x'], ['y2'])], merged, {}, T0 + 3);
    assert.equal(r.decisions[0].state, 'DECIDED');
    assert.deepEqual(r.events, []);
    // both merged → CLOSED as before
    const both = { ...merged, s2: sess('s2', { kind: 'human', lead: 'lead-h', mergedAt: T0 + 4 }) };
    assert.equal(reconcile(r.decisions, [], both, {}, T0 + 5).decisions[0].state, 'CLOSED');
  });

  test('overlap gone: fallback to fpsBySession, unchanged when pinned fps still present', () => {
    const o = ov('s1', 's2', 'p', ['x'], ['y']);
    const decided = decide(reconcile([], [o], sessions, {}, T0).decisions[0], { choice: 'B_FIRST', now: T0 });
    // no data at all → unchanged
    assert.equal(reconcile([decided], [], sessions, {}, T0).decisions[0], decided);
    assert.equal(reconcile([decided], [], sessions, undefined, T0).decisions[0], decided);
    // pinned fps still present among session fps (plus unrelated ones) → unchanged
    const fps = { s1: { p: ['x', 'other'] }, s2: ['y'] };
    assert.equal(reconcile([decided], [], sessions, fps, T0).decisions[0], decided);
    // path not reported → unchanged
    assert.equal(reconcile([decided], [], sessions, { s1: { q: ['zz'] } }, T0).decisions[0], decided);
    // pinned fp vanished → stale
    const r = reconcile([decided], [], sessions, { s1: { p: ['x-edited'] } }, T0 + 9);
    assert.equal(r.decisions[0].state, 'STALE');
  });

  test('OPEN decisions are re-pinned to current fps without an event', () => {
    const created = reconcile([], [ov('s1', 's2', 'p', ['x'], ['y'])], sessions, {}, T0).decisions[0];
    const r = reconcile([created], [ov('s1', 's2', 'p', ['x2'], ['y'])], sessions, {}, T0 + 1);
    assert.deepEqual(r.decisions[0].pinned, { a: ['x2'], b: ['y'] });
    assert.equal(r.decisions[0].state, 'OPEN');
    assert.deepEqual(r.events, []);
    const r2 = reconcile([created], [ov('s1', 's2', 'p', ['x'], ['y2'])], sessions, {}, T0 + 1);
    assert.deepEqual(r2.decisions[0].pinned, { a: ['x'], b: ['y2'] });
    assert.deepEqual(created.pinned, { a: ['x'], b: ['y'] }, 'input untouched');
  });

  test('closes when both sessions merged/abandoned; CLOSED left alone', () => {
    const created = reconcile([], [ov('s1', 's2', 'p', ['x'], ['y'])], sessions, {}, T0).decisions[0];
    const oneDone = { ...sessions, s1: sess('s1', { mergedAt: T0 }) };
    assert.equal(reconcile([created], [], oneDone, {}, T0).decisions[0].state, 'OPEN');
    const bothDone = { ...oneDone, s2: sess('s2', { abandoned: true }) };
    const r = reconcile([created], [], bothDone, {}, T0 + 5);
    assert.equal(r.decisions[0].state, 'CLOSED');
    assert.deepEqual(r.events, [{ type: 'closed', decisionId: created.id }]);
    const r2 = reconcile(r.decisions, [ov('s1', 's2', 'p', ['x'], ['y'])], bothDone, {}, T0 + 6);
    assert.equal(r2.decisions[0], r.decisions[0]);
    assert.deepEqual(r2.events, []);
  });

  test('cycle decisions are not stale-checked but are closed', () => {
    const cyc = createDecision({ a: 's1', b: 's2', path: 'cycle:s1,s2', reason: 'cycle', now: T0 });
    assert.equal(reconcile([cyc], [], sessions, { s1: ['zz'] }, T0).decisions[0], cyc);
    const done = { s1: sess('s1', { mergedAt: 1 }), s2: sess('s2', { mergedAt: 2 }) };
    assert.equal(reconcile([cyc], [], done, {}, T0).decisions[0].state, 'CLOSED');
  });

  test('defaults', () => {
    assert.deepEqual(reconcile(undefined, undefined, undefined, undefined, T0), { decisions: [], events: [] });
  });
});
