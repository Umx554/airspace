import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildPlan, cycleDecisions, mustMergeFirst } from '../src/mergeplan.js';
import { createDecision, decide, decisionId } from '../src/decisions.js';

const T0 = 1_766_000_000_000;

const sess = (id, linesChanged = 10, startedAt = T0, extra = {}) => ({
  id,
  kind: 'agent',
  issueKey: `K-${id}`,
  intent: id,
  baseSha: 'b',
  branch: id,
  startedAt,
  linesChanged,
  ...extra,
});
const ov = (a, b, severity = 'HIGH', path = 'f.c') => ({ a, b, path, severity, hunksA: [], hunksB: [], route: {} });
const decided = (a, b, choice, now = T0, path = 'f.c', reason = 'overlap') =>
  decide(createDecision({ a, b, path, reason, now }), { choice, now });

describe('buildPlan — heuristic', () => {
  test('fewer lines first', () => {
    const p = buildPlan([sess('a', 50), sess('b', 5)], [ov('a', 'b')], []);
    assert.deepEqual(p.edges, [{ from: 'b', to: 'a', why: 'fewer-lines' }]);
    assert.deepEqual(p.order, ['b', 'a']);
    assert.deepEqual(p.cycles, []);
  });
  test('equal lines → earlier start, then id', () => {
    const p = buildPlan([sess('a', 5, T0 + 10), sess('b', 5, T0)], [ov('a', 'b')], []);
    assert.deepEqual(p.edges, [{ from: 'b', to: 'a', why: 'earlier-start' }]);
    const p2 = buildPlan([sess('b'), sess('a')], [ov('b', 'a')], []);
    assert.deepEqual(p2.edges, [{ from: 'a', to: 'b', why: 'id' }]);
    const p3 = buildPlan([sess('a', 5, T0), sess('b', 5, T0 + 10)], [ov('a', 'b')], []);
    assert.deepEqual(p3.edges, [{ from: 'a', to: 'b', why: 'earlier-start' }]);
    const p4 = buildPlan([sess('a', 1), sess('b', 9)], [ov('a', 'b')], []);
    assert.deepEqual(p4.edges, [{ from: 'a', to: 'b', why: 'fewer-lines' }]);
  });
  test('missing linesChanged/startedAt default to 0', () => {
    const p = buildPlan([{ id: 'b' }, { id: 'a' }], [ov('a', 'b')], []);
    assert.deepEqual(p.edges, [{ from: 'a', to: 'b', why: 'id' }]);
  });
  test('only HIGH/MED overlaps create edges; duplicates collapse', () => {
    const p = buildPlan(
      [sess('a', 1), sess('b', 2), sess('c', 3), sess('d', 4)],
      [ov('a', 'b', 'MED'), ov('b', 'a', 'HIGH', 'g.c'), ov('a', 'c', 'POSSIBLE'), ov('a', 'd', 'LOW'), ov('a', 'a')],
      [],
    );
    assert.deepEqual(p.edges, [{ from: 'a', to: 'b', why: 'fewer-lines' }]);
    assert.deepEqual(p.order, ['a', 'b', 'c', 'd']);
  });
  test('merged/abandoned and unknown sessions ignored', () => {
    const p = buildPlan(
      [sess('a', 1, T0, { mergedAt: T0 }), sess('b', 2), sess('c', 3, T0, { abandoned: true }), null],
      [ov('a', 'b'), ov('b', 'c'), ov('b', 'zz')],
      [],
    );
    assert.deepEqual(p.edges, []);
    assert.deepEqual(p.order, ['b']);
  });
  test('defaults', () => {
    assert.deepEqual(buildPlan(), { order: [], edges: [], cycles: [] });
  });
});

describe('buildPlan — shapes', () => {
  test('chain a→b→c', () => {
    const p = buildPlan([sess('c', 30), sess('a', 10), sess('b', 20)], [ov('b', 'c'), ov('a', 'b')], []);
    assert.deepEqual(p.order, ['a', 'b', 'c']);
    assert.deepEqual(
      p.edges.map((e) => `${e.from}>${e.to}`),
      ['a>b', 'b>c'],
    );
    assert.deepEqual(mustMergeFirst(p, 'c'), ['b']);
    assert.deepEqual(mustMergeFirst(p, 'a'), []);
  });
  test('diamond a→{b,c}→d with deterministic tie by id', () => {
    const s = [sess('d', 40), sess('c', 20), sess('b', 20), sess('a', 10)];
    const p = buildPlan(s, [ov('a', 'b'), ov('a', 'c'), ov('b', 'd'), ov('c', 'd')], []);
    assert.deepEqual(p.order, ['a', 'b', 'c', 'd']);
    assert.deepEqual(mustMergeFirst(p, 'd'), ['b', 'c']);
    // input order does not matter
    const p2 = buildPlan([...s].reverse(), [ov('c', 'd'), ov('d', 'b'), ov('c', 'a'), ov('b', 'a')], []);
    assert.deepEqual(p2, p);
  });
  test('decided precedence overrides heuristic', () => {
    const s = [sess('a', 10), sess('b', 500)];
    const d = decided('a', 'b', 'B_FIRST');
    const p = buildPlan(s, [ov('a', 'b')], [d]);
    assert.deepEqual(p.edges, [{ from: 'b', to: 'a', why: 'decision' }]);
    assert.deepEqual(p.order, ['b', 'a']);
    const p2 = buildPlan(s, [ov('b', 'a')], [decided('a', 'b', 'A_FIRST')]);
    assert.deepEqual(p2.edges, [{ from: 'a', to: 'b', why: 'decision' }]);
  });
  test('only DECIDED decisions count; latest decision wins', () => {
    const s = [sess('a', 10), sess('b', 500)];
    const open = createDecision({ a: 'a', b: 'b', path: 'f.c', now: T0 });
    assert.equal(buildPlan(s, [ov('a', 'b')], [open]).edges[0].why, 'fewer-lines');
    const older = decided('a', 'b', 'A_FIRST', T0, 'f.c');
    const newer = decided('a', 'b', 'B_FIRST', T0 + 5, 'g.c');
    assert.deepEqual(buildPlan(s, [ov('a', 'b')], [older, newer]).edges[0].from, 'b');
    assert.deepEqual(buildPlan(s, [ov('a', 'b')], [newer, older]).edges[0].from, 'b');
    // same decidedAt → smaller id wins
    const x = decided('a', 'b', 'A_FIRST', T0, 'x.c');
    const y = decided('a', 'b', 'B_FIRST', T0, 'y.c');
    const first = [x, y].sort((p, q) => (p.id < q.id ? -1 : 1))[0];
    const expected = first.choice === 'A_FIRST' ? 'a' : 'b';
    assert.equal(buildPlan(s, [ov('a', 'b')], [y, x]).edges[0].from, expected);
    assert.equal(buildPlan(s, [ov('a', 'b')], [{ ...x, decidedAt: undefined }, { ...y, decidedAt: undefined }]).edges[0].from, expected);
  });
  test('BOTH falls back to heuristic; DROP_x removes x edges', () => {
    const s = [sess('a', 10), sess('b', 500), sess('c', 600)];
    const both = decided('a', 'b', 'BOTH');
    assert.equal(buildPlan(s, [ov('a', 'b')], [both]).edges[0].why, 'fewer-lines');
    const drop = decided('a', 'b', 'DROP_A');
    const p = buildPlan(s, [ov('a', 'b'), ov('a', 'c'), ov('b', 'c')], [drop]);
    assert.deepEqual(p.edges, [{ from: 'b', to: 'c', why: 'fewer-lines' }]);
    assert.deepEqual(p.order, ['a', 'b', 'c']);
    const dropB = decided('a', 'b', 'DROP_B');
    assert.deepEqual(buildPlan(s, [ov('a', 'b'), ov('b', 'c')], [dropB]).edges, []);
  });
});

describe('cycles', () => {
  // a→b by decision, b→c heuristic, c→a by decision: a cycle the heuristic alone can't make.
  const s = [sess('a', 10), sess('b', 20), sess('c', 30), sess('d', 40)];
  const o = [ov('a', 'b', 'HIGH', 'p1'), ov('b', 'c', 'MED', 'p2'), ov('a', 'c', 'HIGH', 'p3'), ov('c', 'd')];
  const ds = [decided('a', 'c', 'B_FIRST', T0, 'p3')];

  test('detected, reported sorted, order still total and deterministic', () => {
    const p = buildPlan(s, o, ds);
    assert.deepEqual(p.cycles, [['a', 'b', 'c']]);
    assert.deepEqual(p.order, ['a', 'b', 'c', 'd']);
    assert.deepEqual(mustMergeFirst(p, 'a'), ['c']);
    assert.deepEqual(mustMergeFirst(p, 'd'), ['c']);
  });

  test('cycle → reason:cycle decision', () => {
    const p = buildPlan(s, o, ds);
    const [cd] = cycleDecisions(p.cycles, T0, { owner: 'lead' });
    assert.equal(cd.reason, 'cycle');
    assert.equal(cd.state, 'OPEN');
    assert.deepEqual(cd.members, ['a', 'b', 'c']);
    assert.equal(cd.a, 'a');
    assert.equal(cd.b, 'b');
    assert.equal(cd.path, 'cycle:a,b,c');
    assert.equal(cd.owner, 'lead');
    assert.equal(cd.id, decisionId('a', 'b', 'cycle:a,b,c', 'cycle'));
    assert.equal('owner' in cycleDecisions(p.cycles, T0)[0], false);
    assert.deepEqual(cycleDecisions([['x'], ['q', 'p']], T0).map((x) => x.members), [['p', 'q']]);
    assert.deepEqual(cycleDecisions(undefined, T0), []);
  });

  test('two disjoint cycles reported in order', () => {
    const ss = [sess('a', 1), sess('b', 2), sess('x', 1), sess('y', 2)];
    const p = buildPlan(
      ss,
      [ov('a', 'b'), ov('x', 'y'), ov('a', 'b', 'HIGH', 'q'), ov('x', 'y', 'HIGH', 'q')],
      [],
    );
    assert.deepEqual(p.cycles, []);
    // force cycles with 3-node loops
    const s3 = [sess('a', 1), sess('b', 2), sess('c', 3), sess('x', 1), sess('y', 2), sess('z', 3)];
    const o3 = [ov('a', 'b'), ov('b', 'c'), ov('a', 'c'), ov('x', 'y'), ov('y', 'z'), ov('x', 'z')];
    const p3 = buildPlan(s3, o3, [decided('a', 'c', 'B_FIRST'), decided('x', 'z', 'B_FIRST')]);
    assert.deepEqual(p3.cycles, [['a', 'b', 'c'], ['x', 'y', 'z']]);
    assert.deepEqual(p3.order, ['a', 'b', 'c', 'x', 'y', 'z']);
  });

  test('decided cycle decision breaks the cycle', () => {
    const p = buildPlan(s, o, ds);
    const [cd] = cycleDecisions(p.cycles, T0);
    // A_FIRST → 'a' first: in-cycle edges into a removed
    const pa = buildPlan(s, o, [...ds, decide(cd, { choice: 'A_FIRST', now: T0 })]);
    assert.deepEqual(pa.cycles, []);
    assert.deepEqual(pa.order, ['a', 'b', 'c', 'd']);
    assert.deepEqual(mustMergeFirst(pa, 'a'), []);
    // B_FIRST → 'b' first
    const pb = buildPlan(s, o, [...ds, decide(cd, { choice: 'B_FIRST', now: T0 })]);
    assert.deepEqual(pb.cycles, []);
    assert.deepEqual(pb.order, ['b', 'c', 'a', 'd']);
    // BOTH → all in-cycle edges removed, outside edges kept
    const pboth = buildPlan(s, o, [...ds, decide(cd, { choice: 'BOTH', now: T0 })]);
    assert.deepEqual(pboth.edges, [{ from: 'c', to: 'd', why: 'fewer-lines' }]);
    // DROP_A → a's edges gone
    const pdrop = buildPlan(s, o, [...ds, decide(cd, { choice: 'DROP_A', now: T0 })]);
    assert.deepEqual(pdrop.cycles, []);
    assert.equal(pdrop.edges.some((e) => e.from === 'a' || e.to === 'a'), false);
    // cycle decision without members uses a/b
    const bare = { ...decide(cd, { choice: 'BOTH', now: T0 }) };
    delete bare.members;
    const pbare = buildPlan(s, o, [...ds, bare]);
    assert.equal(pbare.edges.some((e) => e.from === 'a' && e.to === 'b'), false);
  });
});

describe('mustMergeFirst', () => {
  test('tolerates missing plan', () => {
    assert.deepEqual(mustMergeFirst(undefined, 'a'), []);
    assert.deepEqual(mustMergeFirst({}, 'a'), []);
  });
});
