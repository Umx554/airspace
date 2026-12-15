import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeClaims, canClaim, claimWinner, branchName } from '../../scripts/lib/claims.js';
import { formatPost } from '../../scripts/lib/msg.js';

let seq = 0;
const c = (agent, type, at, extra = {}, login = agent.split('-')[0]) => ({
  id: `C${String(++seq).padStart(3, '0')}`,
  author: { login },
  createdAt: at,
  body: formatPost(agent, `${type}`, { type, issue: 1, ...extra }),
});

test('claim/release/handoff lifecycle', () => {
  const hist = [c('a-claude', 'claim', '2026-12-16T10:00:00Z'), c('a-claude', 'update', '2026-12-16T10:05:00Z')];
  assert.deepEqual(activeClaims(hist).map((x) => x.agent), ['a-claude']);
  assert.deepEqual(activeClaims([...hist, c('a-claude', 'release', '2026-12-16T11:00:00Z')]), []);
  assert.deepEqual(activeClaims([...hist, c('a-claude', 'handoff', '2026-12-16T11:00:00Z')]), []);
  assert.deepEqual(activeClaims([{ body: 'plain human comment', createdAt: '2026-12-16T09:00:00Z' }]), []);
});

test('race: earliest claim wins regardless of comment array order', () => {
  const late = c('b-cursor', 'claim', '2026-12-16T10:00:02Z');
  const early = c('a-claude', 'claim', '2026-12-16T10:00:01Z');
  assert.equal(claimWinner([late, early]).agent, 'a-claude');
  // the loser auto-releases -> only the winner stays active
  const after = [late, early, c('b-cursor', 'release', '2026-12-16T10:00:05Z', { auto: true })];
  assert.deepEqual(activeClaims(after).map((x) => x.agent), ['a-claude']);
});

test('same-second tie is broken deterministically by comment id', () => {
  const x = { ...c('x-claude', 'claim', '2026-12-16T10:00:00Z'), id: 'IC_b' };
  const y = { ...c('y-claude', 'claim', '2026-12-16T10:00:00Z'), id: 'IC_a' };
  assert.equal(claimWinner([x, y]).agent, 'y-claude');
  assert.equal(claimWinner([y, x]).agent, 'y-claude');
});

test('forced claim takes over from earlier holders', () => {
  const hist = [c('a-claude', 'claim', '2026-12-16T10:00:00Z'), c('b-codex', 'claim', '2026-12-16T12:00:00Z', { force: true, reason: 'a is gone' })];
  assert.deepEqual(activeClaims(hist).map((x) => [x.agent, x.force]), [['b-codex', true]]);
});

test('canClaim rules', () => {
  const held = [c('a-claude', 'claim', '2026-12-16T10:00:00Z')];
  assert.equal(canClaim({ me: 'b-cursor', login: 'b', comments: held }).ok, false);
  assert.match(canClaim({ me: 'b-cursor', login: 'b', comments: held }).reason, /a-claude/);
  assert.equal(canClaim({ me: 'a-claude', login: 'a', comments: held }).already, true);
  assert.equal(canClaim({ me: 'b-cursor', login: 'b', comments: [] }).ok, true);
  assert.equal(canClaim({ me: 'b-cursor', login: 'b', state: 'CLOSED' }).ok, false);
  // assigned to another human without a claim comment
  assert.equal(canClaim({ me: 'b-cursor', login: 'b', assignees: ['alice'] }).ok, false);
  // assigned to me (e.g. bootstrap assigned owner) -> my agents may claim
  assert.equal(canClaim({ me: 'b-claude', login: 'B', assignees: ['b'], labels: ['status:in-progress'] }).ok, true);
  // in progress with nobody assigned and no claim -> refuse
  assert.equal(canClaim({ me: 'b-cursor', login: 'b', labels: ['status:in-progress'] }).ok, false);
  // two agents of the same human still exclude each other
  assert.equal(canClaim({ me: 'a-cursor', login: 'a', assignees: ['a'], comments: held }).ok, false);
});

test('branchName p<x>.<y>-<slug>', () => {
  assert.equal(branchName('P1.1 `diff.js` — parse `git diff --unified=0 -M` → hunks', 5), 'p1.1-diff-js-parse-git-diff');
  assert.equal(branchName('P0.6 Spike: Claude Code `PreToolUse` hook', 9), 'p0.6-spike-claude-code-pretooluse-hook');
  assert.equal(branchName('G3 Gate 3 — Forge backend', 9), 'g3-gate-3-forge-backend');
  assert.equal(branchName('Fix flaky test', 42), 'issue-42-fix-flaky-test');
});
