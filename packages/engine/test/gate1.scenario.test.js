// Gate 1 scenario — "two branches on demo repo" (docs/PLAN.md, Phase 1).
//
// Builds a real git repo in os.tmpdir(), makes two branches and feeds the real
// `git diff --unified=0 -M <merge-base>...<branch>` output through the whole
// engine pipeline. Only this TEST touches git and the file system; the engine
// stays pure (base file contents are handed in through `baseLinesFor`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  analyse,
  clearanceFor,
  choiceFor,
  decide,
  hunkMetadata,
  METADATA_FIELDS,
  HOUR_MS,
} from '../src/index.js';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const skip = hasGit ? false : 'git is not available';

const T0 = Date.UTC(2026, 11, 16, 9, 0, 0);
const MIN = 60 * 1000;
const SALT = 'gate1-demo-salt';

const pad = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `// filler ${from + i}`);

// src/billing.js: applyDiscount body at lines 8-11; invoiceTotal far below (line 30).
const BILLING = [
  '// billing.js — demo project',
  'export function subtotal(items) {',
  '  let sum = 0;',
  '  for (const it of items) sum += it.price * it.qty;',
  '  return sum;',
  '}',
  '',
  'export function applyDiscount(amount, code) {',
  "  if (code === 'HALF') return amount / 2;",
  '  return amount;',
  '}',
  ...pad(12, 27),
  '',
  'export function invoiceTotal(items, cfg) {',
  '  return subtotal(items) * (1 + cfg.taxRate);',
  '}',
  '',
];
const CART = [
  '// cart.js — demo project',
  'export const cart = [];',
  '',
  '// limits',
  'export const MAX_ITEMS = 50;',
  ...pad(6, 11),
  'export const shippingFee = 4.99;',
  ...pad(13, 24),
  'export function clearCart() { cart.length = 0; }',
  '',
];
const CONFIG = ['service: shop', 'currency: EUR', 'taxRate: 0.2', 'retries: 3', ''];
const LOCK = ['{', '  "name": "demo",', '  "lockfileVersion": 3,', '  "version": "1.0.0"', '}', ''];

let dir;
const git = (...args) =>
  execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Demo',
      GIT_AUTHOR_EMAIL: 'demo@example.invalid',
      GIT_COMMITTER_NAME: 'Demo',
      GIT_COMMITTER_EMAIL: 'demo@example.invalid',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
const write = (path, lines) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), lines.join('\n'));
};
const edit = (path, fn) => {
  const lines = readFileSync(join(dir, path), 'utf8').split('\n');
  write(path, fn(lines));
};
const replaceLine = (n, text) => (lines) => lines.map((l, i) => (i === n - 1 ? text : l));
const commit = (msg) => {
  git('add', '-A');
  git('commit', '-q', '-m', msg);
  return git('rev-parse', 'HEAD').trim();
};

/** Session input for a branch: real merge-base diff + metadata. */
function sessionFor(branch, extra) {
  const baseSha = git('merge-base', 'main', branch).trim();
  const headSha = git('rev-parse', branch).trim();
  const diff = git('diff', '--unified=0', '-M', '--no-color', `${baseSha}...${branch}`);
  return { id: branch, branch, baseSha, headSha, lastSyncSha: headSha, diff, ...extra };
}

/** Merge-base file contents, read by the test (the engine never does I/O). */
function baseLinesFor(sessions) {
  const bases = Object.fromEntries(sessions.map((s) => [s.id, s.baseSha]));
  return (sessionId, path) => {
    try {
      return git('show', `${bases[sessionId]}:${path}`);
    } catch {
      return null;
    }
  };
}

const AGENT = { kind: 'agent', issueKey: 'AIR-2', startedAt: T0 - 30 * MIN };
const HUMAN = { kind: 'human', issueKey: 'AIR-3', lead: 'lead-1', startedAt: T0 - 60 * MIN };

function run(decisions, now, overrides = {}) {
  const sessions = [
    sessionFor('feat-a', { ...AGENT, ...overrides['feat-a'] }),
    sessionFor('feat-b', { ...HUMAN, ...overrides['feat-b'] }),
  ];
  return analyse({
    sessions,
    baseLinesFor: baseLinesFor(sessions),
    salt: SALT,
    generatedGlobs: ['dist/**'],
    decisions,
    now,
  });
}

const summary = (r) => r.overlaps.map((o) => [o.a, o.b, o.path, o.pathB ?? '-', o.severity].join(' '));
const codes = (c) => c.reasons.map((x) => x.code);

before(() => {
  if (!hasGit) return;
  dir = mkdtempSync(join(tmpdir(), 'airspace-gate1-'));
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  write('src/billing.js', BILLING);
  write('src/cart.js', CART);
  write('config.yaml', CONFIG);
  write('package-lock.json', LOCK);
  commit('demo project');

  // feat-a (agent, AIR-2): discount rule, item limit, tax rate, lockfile bump.
  git('checkout', '-q', '-b', 'feat-a', 'main');
  edit('src/billing.js', replaceLine(9, "  if (code === 'HALF') return Math.round(amount / 2);"));
  edit('src/cart.js', replaceLine(5, 'export const MAX_ITEMS = 100;'));
  edit('config.yaml', replaceLine(3, 'taxRate: 0.21'));
  edit('package-lock.json', replaceLine(4, '  "version": "1.0.1"'));
  commit('AIR-2 discount rounding, bigger carts, tax 21%');

  // feat-b (human, AIR-3): VIP discount on the same line, shipping fee 7 lines
  // below the agent's cart edit, tax formula using the same config key, and a
  // whitespace-only re-indent.
  git('checkout', '-q', '-b', 'feat-b', 'main');
  edit('src/billing.js', (l) =>
    replaceLine(9, "  if (code === 'HALF' || code === 'VIP') return amount * 0.5;")(l).map((x, i) =>
      i === 29 ? '  return subtotal(items) * (1 + cfg.taxRate + cfg.levy);' : x,
    ),
  );
  edit('src/cart.js', (l) =>
    replaceLine(12, 'export const shippingFee = 5.99;')(l).map((x, i) => (i === 24 ? `    ${x}` : x)),
  );
  commit('AIR-3 VIP discount, shipping fee, levy');
  git('checkout', '-q', 'main');
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('gate 1: overlaps, noise, routing and one decision for the HIGH', { skip }, () => {
  const r = run([], T0);

  assert.deepEqual(summary(r), [
    'feat-a feat-b src/billing.js - HIGH',
    'feat-a feat-b src/cart.js - MED',
    'feat-a feat-b config.yaml src/billing.js POSSIBLE',
  ]);

  // Noise: the lockfile bump (feat-a) and the whitespace-only re-indent (feat-b) are dropped.
  const a = r.sessions.find((s) => s.id === 'feat-a');
  const b = r.sessions.find((s) => s.id === 'feat-b');
  assert.deepEqual(a.dropped.map((h) => [h.path, h.noise]), [['package-lock.json', 'lockfile']]);
  assert.deepEqual(b.dropped.map((h) => [h.path, h.noise]), [['src/cart.js', 'whitespace']]);
  assert.ok(a.hunks.every((h) => h.path !== 'package-lock.json'));
  assert.ok(a.hunks.every((h) => typeof h.fp === 'string' && h.fp.length === 16));

  // Human priority: only the agent is nudged; the HIGH routes to a decision owned by the lead.
  const high = r.overlaps[0];
  assert.deepEqual(high.route, {
    action: 'decision',
    nudge: ['feat-a'],
    humanPriority: { human: 'feat-b', agent: 'feat-a' },
    owner: 'lead-1',
  });
  assert.deepEqual(
    r.routes.map((x) => [x.session, x.other, x.path, x.severity, x.action]),
    [
      ['feat-a', 'feat-b', 'config.yaml', 'POSSIBLE', 'nudge'],
      ['feat-a', 'feat-b', 'src/billing.js', 'HIGH', 'decision'],
      ['feat-a', 'feat-b', 'src/cart.js', 'MED', 'nudge'],
    ],
  );

  // Exactly one decision, for the HIGH, pinned to both sides' fingerprints.
  assert.equal(r.decisions.length, 1);
  const [d] = r.decisions;
  assert.equal(d.state, 'OPEN');
  assert.equal(d.owner, 'lead-1');
  assert.equal(d.path, 'src/billing.js');
  assert.deepEqual([d.a, d.b], ['feat-a', 'feat-b']);
  assert.deepEqual(d.pinned, { a: high.fpsA, b: high.fpsB });
  assert.equal(d.pinned.a.length, 1);
  assert.deepEqual(r.events, [{ type: 'created', decisionId: d.id }]);
  assert.equal(r.routes.find((x) => x.action === 'decision').decisionId, d.id);

  // Merge plan before deciding: equal size, the human started earlier → feat-b first.
  assert.deepEqual(r.plan.order, ['feat-b', 'feat-a']);
  assert.deepEqual(r.plan.edges, [{ from: 'feat-b', to: 'feat-a', why: 'earlier-start' }]);
  assert.deepEqual(r.plan.cycles, []);

  // Clearance before deciding: both blocked by the open decision.
  const ca = clearanceFor(r, { sessionId: 'feat-a' });
  const cb = clearanceFor(r, { branch: 'feat-b' });
  assert.equal(ca.verdict, 'BLOCKED');
  assert.deepEqual(codes(ca), ['DECISION', 'ORDER']);
  assert.equal(cb.verdict, 'BLOCKED');
  assert.deepEqual(codes(cb), ['DECISION']);

  // Analysing again with the stored decisions is idempotent.
  const again = run(r.decisions, T0 + MIN);
  assert.deepEqual(again.events, []);
  assert.deepEqual(again.decisions, r.decisions);

  // Only metadata would leave the machine (D5).
  for (const h of a.hunks.map(hunkMetadata)) {
    assert.ok(Object.keys(h).every((k) => METADATA_FIELDS.includes(k)));
    assert.equal(h.added, undefined);
    assert.equal(h.removed, undefined);
  }
});

test('gate 1: decide A_FIRST → order and clearance follow, then merge feat-a', { skip }, () => {
  const r0 = run([], T0);
  const [open] = r0.decisions;
  const decided = decide(open, { choice: choiceFor(open, 'feat-a', 'A_FIRST'), now: T0 + 5 * MIN });

  const r1 = run([decided], T0 + 6 * MIN);
  assert.deepEqual(r1.events, []);
  assert.equal(r1.decisions[0].state, 'DECIDED');
  assert.deepEqual(r1.plan.order, ['feat-a', 'feat-b']);
  assert.deepEqual(r1.plan.edges, [{ from: 'feat-a', to: 'feat-b', why: 'decision' }]);

  const headA = git('rev-parse', 'feat-a').trim();
  const ca = clearanceFor(r1, { sessionId: 'feat-a' });
  assert.equal(ca.verdict, 'CLEARED');
  assert.equal(ca.allowed, true);
  assert.equal(ca.headSha, headA);

  // An unsynced head SHA is never cleared.
  const unsynced = clearanceFor(r1, { sessionId: 'feat-a', headSha: 'f'.repeat(40) });
  assert.deepEqual(codes(unsynced), ['RESYNC']);

  const cb = clearanceFor(r1, { sessionId: 'feat-b' });
  assert.equal(cb.verdict, 'BLOCKED');
  assert.deepEqual(codes(cb), ['ORDER']);
  assert.equal(cb.reasons[0].ref, 'feat-a');
  assert.match(cb.reasons[0].message, /AIR-2/);

  // feat-a merges → feat-b is cleared; the decision stays DECIDED until both are done.
  const r2 = run([decided], T0 + 10 * MIN, { 'feat-a': { mergedAt: T0 + 9 * MIN } });
  assert.deepEqual(r2.plan.order, ['feat-b']);
  const cb2 = clearanceFor(r2, { sessionId: 'feat-b' });
  assert.equal(cb2.verdict, 'CLEARED');
  assert.equal(cb2.headSha, git('rev-parse', 'feat-b').trim());
  assert.equal(r2.decisions[0].state, 'DECIDED');

  // Both done → the decision closes.
  const r3 = run(r2.decisions, T0 + 20 * MIN, {
    'feat-a': { mergedAt: T0 + 9 * MIN },
    'feat-b': { mergedAt: T0 + 19 * MIN },
  });
  assert.deepEqual(r3.events, [{ type: 'closed', decisionId: decided.id }]);
  assert.equal(r3.decisions[0].state, 'CLOSED');
});

test('gate 1: pinned region changes → STALE → re-ask → escalation on 2nd change within the hour', { skip }, () => {
  const r0 = run([], T0);
  const [open] = r0.decisions;
  let d = decide(open, { choice: choiceFor(open, 'feat-a', 'A_FIRST'), now: T0 + 5 * MIN });
  const pinnedA = d.pinned.a;

  // A non-pinned edit elsewhere on feat-a does not make the decision stale.
  git('checkout', '-q', 'feat-a');
  edit('src/cart.js', replaceLine(24, '// filler 24 (touched)'));
  commit('AIR-2 unrelated cart tweak');
  const quiet = run([d], T0 + 8 * MIN);
  assert.deepEqual(quiet.events, []);
  assert.equal(quiet.decisions[0].state, 'DECIDED');

  // The agent widens its edit of the pinned region (lines 9-10).
  edit('src/billing.js', replaceLine(10, '  return Math.round(amount);'));
  commit('AIR-2 round all amounts');
  const r1 = run([d], T0 + 10 * MIN);
  assert.deepEqual(
    r1.events.map((e) => e.type),
    ['stale', 'reask'],
  );
  d = r1.decisions[0];
  assert.equal(d.state, 'OPEN');
  assert.equal(d.reasks.length, 1);
  assert.notDeepEqual(d.pinned.a, pinnedA);
  assert.deepEqual(d.pinned.a, r1.overlaps.find((o) => o.severity === 'HIGH').fpsA);
  // Re-opened: the decided order no longer applies, the heuristic puts the human first again.
  assert.deepEqual(codes(clearanceFor(r1, { sessionId: 'feat-a' })), ['DECISION', 'ORDER']);

  // Owner decides again; the agent changes the region again 15 minutes later.
  d = decide(d, { choice: choiceFor(d, 'feat-a', 'A_FIRST'), now: T0 + 15 * MIN });
  edit('src/billing.js', replaceLine(8, 'export function applyDiscount(amount, code = "") {'));
  commit('AIR-2 default discount code');
  const r2 = run([d], T0 + 25 * MIN);
  assert.deepEqual(
    r2.events.map((e) => e.type),
    ['stale', 'escalate'],
  );
  d = r2.decisions[0];
  assert.equal(d.state, 'STALE');
  assert.equal(d.escalated, true);
  assert.equal(d.escalatedAt, T0 + 25 * MIN);
  assert.deepEqual(codes(clearanceFor(r2, { sessionId: 'feat-b' })), ['DECISION']);

  // No further noise within the hour; after the hour the owner is re-asked again.
  assert.deepEqual(run([d], T0 + 40 * MIN).events, []);
  const r4 = run([d], T0 + 10 * MIN + HOUR_MS + MIN);
  assert.deepEqual(r4.events.map((e) => e.type), ['reask']);
  assert.equal(r4.decisions[0].state, 'OPEN');
  git('checkout', '-q', 'main');
});
