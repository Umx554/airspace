import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { clearance } from '../src/clearance.js';
import { buildPlan } from '../src/mergeplan.js';
import { createDecision, decide, checkStale, close } from '../src/decisions.js';

const T0 = 1_766_000_000_000;
const HEAD = 'abc123';

const sess = (id, extra = {}) => ({
  id,
  kind: 'agent',
  issueKey: `K-${id}`,
  intent: id,
  baseSha: 'base',
  branch: id,
  startedAt: T0,
  linesChanged: 10,
  lastSyncSha: HEAD,
  ...extra,
});
const ov = (a, b) => ({ a, b, path: 'f.c', severity: 'HIGH', hunksA: [], hunksB: [], route: {} });

describe('clearance', () => {
  test('clean session → CLEARED', () => {
    const s = sess('a');
    const r = clearance({ session: s, headSha: HEAD, decisions: [], plan: buildPlan([s], [], []), sessionsById: { a: s } });
    assert.deepEqual(r, { verdict: 'CLEARED', allowed: true, reasons: [], headSha: HEAD });
  });

  test('no plan / defaults → CLEARED', () => {
    assert.equal(clearance({ session: sess('a'), headSha: HEAD }).verdict, 'CLEARED');
  });

  test('no session → UNKNOWN, allowed per policy', () => {
    const r = clearance({ session: null, headSha: HEAD });
    assert.equal(r.verdict, 'UNKNOWN');
    assert.equal(r.allowed, true);
    assert.equal(r.reasons[0].code, 'NO_SESSION');
    assert.equal(r.headSha, HEAD);
    const r2 = clearance({ headSha: HEAD, policy: { unknown: 'BLOCK' } });
    assert.equal(r2.verdict, 'UNKNOWN');
    assert.equal(r2.allowed, false);
    assert.match(r2.reasons[0].message, /blocked/);
    assert.equal(clearance().verdict, 'UNKNOWN');
  });

  test('unsynced head SHA → BLOCKED RESYNC', () => {
    const r = clearance({ session: sess('a', { lastSyncSha: 'old' }), headSha: HEAD });
    assert.equal(r.verdict, 'BLOCKED');
    assert.equal(r.allowed, false);
    assert.deepEqual(r.reasons.map((x) => x.code), ['RESYNC']);
    assert.match(r.reasons[0].message, /old/);
    const never = clearance({ session: sess('a', { lastSyncSha: undefined }), headSha: HEAD });
    assert.match(never.reasons[0].message, /nothing/);
  });

  test('OPEN and STALE decisions block; DECIDED/CLOSED and unrelated do not', () => {
    const open = createDecision({ a: 'a', b: 'b', path: 'x', now: T0 });
    const stale = checkStale(decide(createDecision({ a: 'a', b: 'c', path: 'y', now: T0 }), { choice: 'A_FIRST', now: T0 }), {
      fpsA: ['new'],
      now: T0,
    });
    const done = decide(createDecision({ a: 'a', b: 'd', path: 'z', now: T0 }), { choice: 'BOTH', now: T0 });
    const closed = close(createDecision({ a: 'a', b: 'e', path: 'w', now: T0 }), T0);
    const other = createDecision({ a: 'b', b: 'c', path: 'v', now: T0 });
    const r = clearance({ session: sess('a'), headSha: HEAD, decisions: [stale, other, done, closed, open] });
    assert.equal(r.verdict, 'BLOCKED');
    assert.deepEqual(r.reasons.map((x) => x.code), ['DECISION', 'DECISION']);
    assert.deepEqual(r.reasons.map((x) => x.ref), [open.id, stale.id].sort());
    assert.ok(r.reasons.some((x) => /STALE/.test(x.message)));
  });

  test('open cycle decision blocks every member', () => {
    const cyc = { ...createDecision({ a: 'a', b: 'b', path: 'cycle:a,b,c', reason: 'cycle', now: T0 }), members: ['a', 'b', 'c'] };
    const r = clearance({ session: sess('c'), headSha: HEAD, decisions: [cyc] });
    assert.deepEqual(r.reasons.map((x) => x.code), ['DECISION']);
  });

  test('plan order: unmerged predecessor blocks; merged or overridden does not', () => {
    const a = sess('a', { linesChanged: 1 });
    const b = sess('b', { linesChanged: 5 });
    const plan = buildPlan([a, b], [ov('a', 'b')], []);
    const r = clearance({ session: b, headSha: HEAD, plan, sessionsById: { a, b } });
    assert.equal(r.verdict, 'BLOCKED');
    assert.deepEqual(r.reasons, [{ code: 'ORDER', message: 'Merge plan: a (K-a) must merge first.', ref: 'a' }]);
    // predecessor unknown to sessionsById still blocks, labelled by id
    assert.equal(clearance({ session: b, headSha: HEAD, plan }).reasons[0].message, 'Merge plan: a must merge first.');
    // predecessor merged since the plan was built
    const merged = clearance({ session: b, headSha: HEAD, plan, sessionsById: { a: { ...a, mergedAt: T0 }, b } });
    assert.equal(merged.verdict, 'CLEARED');
    // owner override
    const over = clearance({ session: { ...b, overrides: ['a'] }, headSha: HEAD, plan, sessionsById: { a, b } });
    assert.equal(over.verdict, 'CLEARED');
    // the first in order is cleared
    assert.equal(clearance({ session: a, headSha: HEAD, plan, sessionsById: { a, b } }).verdict, 'CLEARED');
  });

  test('all reasons collected in deterministic order', () => {
    const a = sess('a', { linesChanged: 1 });
    const c = sess('c', { linesChanged: 2 });
    const b = sess('b', { linesChanged: 5, lastSyncSha: 'old' });
    const plan = buildPlan([a, b, c], [ov('a', 'b'), ov('c', 'b')], []);
    const d = createDecision({ a: 'a', b: 'b', path: 'p', now: T0 });
    const r = clearance({ session: b, headSha: HEAD, decisions: [d], plan, sessionsById: { a, b, c } });
    assert.deepEqual(r.reasons.map((x) => `${x.code}:${x.ref}`), ['RESYNC:abc123', `DECISION:${d.id}`, 'ORDER:a', 'ORDER:c']);
  });
});
