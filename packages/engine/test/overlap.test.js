import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SEVERITY, gap, classify, findOverlaps, route } from '../src/overlap.js';

const { HIGH, MED, POSSIBLE, LOW } = SEVERITY;

// h(path, oldStart, oldLen, extra)
const h = (path, oldStart, oldLen, extra = {}) => ({
  path, oldStart, oldLen, newStart: oldStart, newLen: oldLen, added: ['x'], removed: [], ...extra,
});

const session = (id, hunks, extra = {}) => ({
  id, kind: 'agent', issueKey: `KEY-${id}`, intent: `intent ${id}`, baseSha: 'base', branch: `b-${id}`, hunks, ...extra,
});

test('SEVERITY values', () => {
  assert.deepEqual(SEVERITY, { HIGH: 'HIGH', MED: 'MED', POSSIBLE: 'POSSIBLE', LOW: 'LOW' });
  assert.ok(Object.isFrozen(SEVERITY));
});

// [name, a, b, expected gap]
const gapCases = [
  ['identical ranges', h('f', 10, 5), h('f', 10, 5), 0],
  ['partial intersect', h('f', 10, 5), h('f', 12, 10), 0],
  ['contained', h('f', 10, 20), h('f', 15, 1), 0],
  ['adjacent lines touch', h('f', 1, 5), h('f', 6, 3), 0],
  ['one line between', h('f', 1, 5), h('f', 7, 3), 1],
  ['symmetric', h('f', 7, 3), h('f', 1, 5), 1],
  ['insertion inside range', h('f', 10, 5), h('f', 12, 0), 0],
  ['insertion right after range', h('f', 10, 5), h('f', 14, 0), 0],
  ['insertion right before range', h('f', 10, 5), h('f', 9, 0), 0],
  ['insertion at file top vs line 1', h('f', 0, 0), h('f', 1, 2), 0],
  ['insertion two lines before', h('f', 10, 5), h('f', 8, 0), 1],
  ['insertion after range +3', h('f', 10, 5), h('f', 17, 0), 3],
  ['same insertion point', h('f', 5, 0), h('f', 5, 0), 0],
  ['insertions one line apart', h('f', 5, 0), h('f', 6, 0), 1],
  ['gap 10', h('f', 1, 5), h('f', 16, 2), 10],
  ['gap 11', h('f', 1, 5), h('f', 17, 2), 11],
];
for (const [name, a, b, expected] of gapCases) {
  test(`gap: ${name}`, () => assert.equal(gap(a, b), expected));
}

const ID1 = 'aaaaaaaaaaaaaaaa';
const ID2 = 'bbbbbbbbbbbbbbbb';

// [name, a, b, opts, expected severity]
const classifyCases = [
  ['intersect → HIGH', h('f.c', 10, 5), h('f.c', 12, 2), {}, HIGH],
  ['touch → HIGH', h('f.c', 1, 5), h('f.c', 6, 1), {}, HIGH],
  ['gap 1 → MED', h('f.c', 1, 5), h('f.c', 7, 1), {}, MED],
  ['gap 10 → MED', h('f.c', 1, 5), h('f.c', 16, 2), {}, MED],
  ['gap 11 → LOW', h('f.c', 1, 5), h('f.c', 17, 2), {}, LOW],
  ['gap 11 + shared id → POSSIBLE', h('f.c', 1, 5, { ids: [ID1] }), h('f.c', 17, 2, { ids: [ID2, ID1] }), {}, POSSIBLE],
  ['gap 11 + different ids → LOW', h('f.c', 1, 5, { ids: [ID1] }), h('f.c', 17, 2, { ids: [ID2] }), {}, LOW],
  ['custom medGap 3: gap 4 → LOW', h('f.c', 1, 5), h('f.c', 10, 1), { medGap: 3 }, LOW],
  ['custom medGap 3: gap 3 → MED', h('f.c', 1, 5), h('f.c', 9, 1), { medGap: 3 }, MED],
  ['different files, shared id → POSSIBLE', h('engine.c', 1, 1, { ids: [ID1] }), h('retry.py', 1, 1, { ids: [ID1] }), {}, POSSIBLE],
  ['different files, no shared id → null', h('engine.c', 1, 1, { ids: [ID1] }), h('retry.py', 1, 1, { ids: [ID2] }), {}, null],
  ['different files, no ids → null', h('engine.c', 1, 1), h('retry.py', 1, 1), {}, null],
  ['ws hunk skipped', h('f.c', 1, 5, { ws: true }), h('f.c', 1, 5), {}, null],
  ['ws hunk skipped (b side)', h('f.c', 1, 5), h('f.c', 1, 5, { ws: true, ids: [ID1] }), {}, null],
  ['binary same path → LOW', h('logo.png', 0, 0, { binary: true }), h('logo.png', 0, 0, { binary: true }), {}, LOW],
  ['binary vs text same path → LOW', h('x.bin', 0, 0, { binary: true }), h('x.bin', 1, 1), {}, LOW],
  ['binary different path → null', h('a.png', 0, 0, { binary: true, ids: [ID1] }), h('b.png', 0, 0, { ids: [ID1] }), {}, null],
  ['rename: oldPath matches other path → HIGH', h('new/name.c', 3, 2, { oldPath: 'old/name.c', rename: true }), h('old/name.c', 4, 1), {}, HIGH],
  ['rename: both renamed to same path', h('n.c', 3, 2, { oldPath: 'a.c', rename: true }), h('n.c', 30, 2, { oldPath: 'b.c', rename: true }), {}, LOW],
  ['pure rename (no line changes) vs edit → LOW', { path: 'n.c', oldPath: 'o.c', rename: true, oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: [], removed: [] }, h('o.c', 1, 3), {}, LOW],
  ['edit vs pure rename with shared id → POSSIBLE', h('o.c', 1, 3, { ids: [ID1] }), { path: 'n.c', oldPath: 'o.c', rename: true, oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, ids: [ID1] }, {}, POSSIBLE],
  ['different bases, same fp → HIGH', h('f.c', 1, 2, { fp: 'fp1' }), h('f.c', 90, 2, { fp: 'fp1' }), { sameBase: false }, HIGH],
  ['different bases, different fp → LOW', h('f.c', 1, 2, { fp: 'fp1' }), h('f.c', 1, 2, { fp: 'fp2' }), { sameBase: false }, LOW],
  ['different bases, null fp + shared id → POSSIBLE', h('f.c', 1, 2, { fp: null, ids: [ID1] }), h('f.c', 1, 2, { fp: null, ids: [ID1] }), { sameBase: false }, POSSIBLE],
];
for (const [name, a, b, opts, expected] of classifyCases) {
  test(`classify: ${name}`, () => {
    assert.equal(classify(a, b, opts), expected);
    assert.equal(classify(b, a, opts), expected, 'symmetric');
  });
}

test('classify: default options', () => {
  assert.equal(classify(h('f', 1, 1), h('f', 1, 1)), HIGH);
});

test('findOverlaps: same session id ignored', () => {
  const s1 = session('s1', [h('f.c', 1, 5)]);
  const s1dup = session('s1', [h('f.c', 1, 5)]);
  assert.deepEqual(findOverlaps([s1, s1dup]), []);
  assert.deepEqual(findOverlaps([s1]), []);
  assert.deepEqual(findOverlaps([]), []);
  assert.deepEqual(findOverlaps(undefined), []);
});

test('findOverlaps: one aggregated overlap per pair+path at highest severity', () => {
  const A = session('A', [h('f.c', 1, 5), h('f.c', 40, 2), h('f.c', 100, 1), h('g.c', 1, 1)]);
  const B = session('B', [h('f.c', 3, 1), h('f.c', 41, 1), h('f.c', 50, 1), h('h.c', 1, 1)]);
  const out = findOverlaps([B, A]);
  assert.equal(out.length, 1);
  const [o] = out;
  assert.equal(o.a, 'A');
  assert.equal(o.b, 'B');
  assert.equal(o.path, 'f.c');
  assert.equal(o.severity, HIGH);
  assert.deepEqual(o.hunksA, [0, 1]);
  assert.deepEqual(o.hunksB, [0, 1]);
  assert.equal(o.pathB, undefined);
  assert.deepEqual(o.route, { action: 'decision', nudge: ['A', 'B'], owner: null });
});

test('findOverlaps: shared identifier across files → POSSIBLE with pathB', () => {
  const A = session('A', [h('engine.c', 10, 2, { ids: [ID1] })]);
  const B = session('B', [h('payments/retry.py', 3, 1, { ids: [ID1, ID2] })]);
  const [o, ...rest] = findOverlaps([A, B]);
  assert.equal(rest.length, 0);
  assert.equal(o.severity, POSSIBLE);
  assert.equal(o.path, 'engine.c');
  assert.equal(o.pathB, 'payments/retry.py');
  assert.deepEqual(o.route, { action: 'nudge', nudge: ['A', 'B'] });
});

test('findOverlaps: deterministic order (severity desc, then ids, then path)', () => {
  const A = session('A', [h('x.c', 1, 1), h('y.c', 1, 1), h('z.c', 1, 1)]);
  const B = session('B', [h('y.c', 100, 1), h('x.c', 5, 1)]);
  const C = session('C', [h('z.c', 1, 1), h('x.c', 1, 1)]);
  const run = (list) => findOverlaps(list).map((o) => [o.a, o.b, o.path, o.severity].join(' '));
  const expected = [
    'A C x.c HIGH',
    'A C z.c HIGH',
    'A B x.c MED',
    'B C x.c MED',
    'A B y.c LOW',
  ];
  assert.deepEqual(run([A, B, C]), expected);
  assert.deepEqual(run([C, B, A]), expected);
  assert.deepEqual(run([B, C, A]), expected);
});

test('findOverlaps: different base SHAs fall back to fingerprints', () => {
  const A = session('A', [h('f.c', 1, 2, { fp: 'same' })], { baseSha: 'b1' });
  const B = session('B', [h('f.c', 80, 2, { fp: 'same' })], { baseSha: 'b2' });
  assert.equal(findOverlaps([A, B])[0].severity, HIGH);
  const C = session('C', [h('f.c', 1, 2, { fp: 'other' })], { baseSha: 'b3' });
  assert.equal(findOverlaps([A, C])[0].severity, LOW);
});

test('findOverlaps: medGap option passed through', () => {
  const A = session('A', [h('f.c', 1, 5)]);
  const B = session('B', [h('f.c', 10, 1)]);
  assert.equal(findOverlaps([A, B])[0].severity, MED);
  assert.equal(findOverlaps([A, B], { medGap: 3 })[0].severity, LOW);
});

test('findOverlaps: sessions without hunks / ws-only produce nothing', () => {
  const A = session('A', [h('f.c', 1, 5, { ws: true })]);
  const B = session('B', [h('f.c', 1, 5)]);
  const C = { id: 'C', kind: 'agent' };
  assert.deepEqual(findOverlaps([A, B, C]), []);
});

// ---- routing ----

const ov = (severity) => ({ a: 'A', b: 'B', path: 'f.c', severity });

test('route: LOW → radar, nobody nudged', () => {
  assert.deepEqual(route(ov(LOW), session('A', []), session('B', [])), { action: 'radar', nudge: [] });
});

test('route: MED and POSSIBLE → nudge both', () => {
  for (const sev of [MED, POSSIBLE]) {
    assert.deepEqual(route(ov(sev), session('A', []), session('B', [])), { action: 'nudge', nudge: ['A', 'B'] });
  }
});

test('route: HIGH + different issue → decision (no owner between agents)', () => {
  assert.deepEqual(route(ov(HIGH), session('A', []), session('B', [])), { action: 'decision', nudge: ['A', 'B'], owner: null });
});

test('route: HIGH + same issue → nudge only', () => {
  const A = session('A', [], { issueKey: 'PAY-1' });
  const B = session('B', [], { issueKey: 'PAY-1' });
  assert.deepEqual(route(ov(HIGH), A, B), { action: 'nudge', nudge: ['A', 'B'] });
});

test('route: HIGH with missing issue keys is treated as different intents', () => {
  const A = session('A', [], { issueKey: undefined });
  const B = session('B', [], { issueKey: undefined });
  assert.equal(route(ov(HIGH), A, B).action, 'decision');
});

test('route: human priority — agent nudged, decision owner is the human lead', () => {
  const human = session('H', [], { kind: 'human', lead: 'lead-account-1' });
  const agent = session('A', []);
  const r = route({ a: 'A', b: 'H', path: 'f.c', severity: HIGH }, agent, human);
  assert.deepEqual(r, {
    action: 'decision',
    nudge: ['A'],
    humanPriority: { human: 'H', agent: 'A' },
    owner: 'lead-account-1',
  });
  // order of arguments does not matter
  assert.deepEqual(route({ a: 'H', b: 'A', path: 'f.c', severity: HIGH }, human, agent).humanPriority, { human: 'H', agent: 'A' });
});

test('route: human priority without a lead → owner null', () => {
  const human = session('H', [], { kind: 'human' });
  const r = route(ov(HIGH), human, session('B', []));
  assert.equal(r.owner, null);
  assert.deepEqual(r.humanPriority, { human: 'H', agent: 'B' });
});

test('route: human priority on MED nudges only the agent; LOW stays radar', () => {
  const human = session('H', [], { kind: 'human' });
  assert.deepEqual(route(ov(MED), human, session('B', [])), { action: 'nudge', nudge: ['B'], humanPriority: { human: 'H', agent: 'B' } });
  assert.deepEqual(route(ov(LOW), human, session('B', [])), { action: 'radar', nudge: [], humanPriority: { human: 'H', agent: 'B' } });
});

test('route: two humans → no human priority, decision owner null', () => {
  const h1 = session('H1', [], { kind: 'human', lead: 'x' });
  const h2 = session('H2', [], { kind: 'human', lead: 'y' });
  assert.deepEqual(route(ov(HIGH), h1, h2), { action: 'decision', nudge: ['H1', 'H2'], owner: null });
});

test('findOverlaps: human vs agent end to end', () => {
  const human = session('human-1', [h('payments/retry.py', 10, 3)], { kind: 'human', lead: 'lead-1' });
  const agent = session('agent-1', [h('payments/retry.py', 11, 1)]);
  const [o] = findOverlaps([human, agent]);
  assert.equal(o.a, 'agent-1');
  assert.equal(o.b, 'human-1');
  assert.deepEqual(o.route, { action: 'decision', nudge: ['agent-1'], humanPriority: { human: 'human-1', agent: 'agent-1' }, owner: 'lead-1' });
});
