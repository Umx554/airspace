import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parsePlan, planToIssues, githubAnchor, emit, parseStatusArg, milestoneTitle } from '../../scripts/lib/parse-plan.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLAN = readFileSync(join(root, 'docs', 'PLAN.md'), 'utf8');

const MINI = `# Plan
**Start:** 2026-12-15 · **Hard deadline:** 2026-12-22 20:00 UTC

## Phase 0 — Setup  (Dec 15–16)
Goal: prove things.

| # | Sub-phase | ⏱ | ✅ Exit criteria |
|---|---|---|---|
| 0.1 | Tooling | 1h | \`npm test\` runs |
| 0.2 | Spike: **SQL** | 2h | row round-trips |

**Gate 0:** all pass.

## Phase 1 — Stretch (only if early)
Order: S1 → S2.

## Phase 2 — Ship  (Dec 22)
| # | Sub-phase | ✅ |
|---|---|---|
| 2.1 | Submit | submitted |

## Schedule at a glance
| Date | Phases |
|---|---|
| Tue 15 Dec | P0.1 |
| Wed 16 Dec | P0.2, P1 |
| Tue 22 Dec | P2 |
| Wed 23 Dec | P2 (late) |
`;

test('githubAnchor matches GitHub heading slugs', () => {
  assert.equal(githubAnchor('Phase 0 — Setup & risk spikes  (Dec 15–16)'), 'phase-0--setup--risk-spikes--dec-1516');
  assert.equal(githubAnchor('Phase 4 — MCP tools + skill.md  (Dec 19 AM)'), 'phase-4--mcp-tools--skillmd--dec-19-am');
});

test('mini plan: phases, sub-phases, estimates, gates, schedule', () => {
  const p = parsePlan(MINI);
  assert.equal(p.start, '2026-12-15');
  assert.equal(p.deadline, '2026-12-22T20:00:00Z');
  assert.deepEqual(p.phases.map((x) => [x.num, x.name, x.window]), [
    [0, 'Setup', 'Dec 15–16'],
    [1, 'Stretch (only if early)', null],
    [2, 'Ship', 'Dec 22'],
  ]);
  const [s1, s2] = p.phases[0].subphases;
  assert.deepEqual(s1, { id: '0.1', phase: 0, name: 'Tooling', estimate: '1h', exitLabel: '✅ Exit criteria', exit: '`npm test` runs' });
  assert.equal(s2.name, 'Spike: SQL', 'bold markers stripped');
  assert.equal(p.phases[2].subphases[0].estimate, null, 'table without ⏱ column');
  assert.deepEqual(p.phases[0].gate, { num: 0, text: 'all pass.' });
  assert.equal(p.phases[1].gate, null);
  assert.equal(p.phases[0].due, '2026-12-16');
  assert.equal(p.phases[1].due, '2026-12-16');
  assert.equal(p.phases[2].due, '2026-12-22', 'capped at the deadline');
});

test('planToIssues: P-issues, P<n>.0 for table-less phase, G-issues, status overrides', () => {
  const issues = planToIssues(parsePlan(MINI), { repo: 'o/r', status: { 'P0.1': 'done' } });
  assert.deepEqual(issues.map((i) => i.title), ['P0.1 Tooling', 'P0.2 Spike: SQL', 'G0 Gate 0 — Setup', 'P1.0 Stretch (only if early)', 'P2.1 Submit']);
  assert.equal(issues[0].status, 'done');
  assert.equal(issues[1].status, 'todo');
  assert.deepEqual(issues[0].labels, ['phase:0', 'type:task']);
  assert.deepEqual(issues[2].labels, ['phase:0', 'type:gate']);
  assert.equal(issues[0].milestone, 'Phase 0 — Setup');
  assert.match(issues[0].body, /https:\/\/github\.com\/o\/r\/blob\/HEAD\/docs\/PLAN\.md#phase-0--setup--dec-1516/);
  assert.match(issues[0].body, /Estimate:\*\* 1h/);
  assert.match(issues[0].body, /Gate 0:\*\* all pass\./);
  assert.match(issues[3].body, /Order: S1 → S2\./);
});

test('real docs/PLAN.md parses into the expected shape', () => {
  const p = parsePlan(PLAN);
  assert.equal(p.phases.length, 10);
  assert.deepEqual(p.phases.map((x) => x.subphases.length), [6, 8, 6, 7, 3, 5, 3, 4, 0, 4]);
  assert.deepEqual(p.phases.filter((x) => x.gate).map((x) => x.num), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(p.phases[0].due, '2026-12-16');
  assert.equal(p.phases[3].due, '2026-12-18');
  assert.equal(p.phases[9].due, '2026-12-22');
  assert.equal(milestoneTitle(p.phases[6]), 'Phase 6 — Bitbucket merge-check app (App 2)');
  const titles = planToIssues(p).map((i) => i.title);
  assert.equal(new Set(titles.map((t) => t.split(' ')[0])).size, titles.length, 'keys unique');
  assert.ok(titles.includes('P0.6 Spike: Claude Code `PreToolUse` hook prints context line'));
});

test('emit writes TSV without empty fields and one body per issue', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plan-'));
  try {
    const r = emit(parsePlan(MINI), dir, { repo: 'o/r', status: parseStatusArg('P0.1=done, P0.2=in-progress') });
    const rows = readFileSync(join(dir, 'issues.tsv'), 'utf8').trim().split('\n').map((l) => l.split('\t'));
    assert.equal(rows.length, r.issues.length);
    for (const row of rows) {
      assert.equal(row.length, 6);
      assert.ok(row.every((c) => c.length > 0));
      assert.ok(readFileSync(row[5], 'utf8').length > 50);
    }
    assert.equal(rows[0][4], 'done');
    assert.equal(rows[1][4], 'in-progress');
    const ms = readFileSync(join(dir, 'milestones.tsv'), 'utf8').trim().split('\n').map((l) => l.split('\t'));
    assert.deepEqual(ms.map((m) => m[2]), ['2026-12-16T23:59:59Z', '2026-12-16T23:59:59Z', '2026-12-22T20:00:00Z']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
