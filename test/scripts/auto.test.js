import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCommitOrPush, hookWantsAutoUpdate, redact, issueFromBranch, decideAuto, formatAuto, hookOutput, autoKey } from '../../scripts/lib/auto.js';
import { buildPresence, formatPresence, presenceLine, ago } from '../../scripts/lib/inbox.js';
import { formatPost } from '../../scripts/lib/msg.js';

test('isCommitOrPush recognises commit/push in chains, with -C and options; ignores the rest', () => {
  for (const c of ['git commit -m "x"', 'git add -A && git commit -am wip', 'git push -u origin p1.1-x', 'cd a; git -C repo push', 'git -c user.name=x commit -m y', '(git push)'])
    assert.ok(isCommitOrPush(c), c);
  for (const c of ['git status', 'git log --grep commit', 'npm test', 'echo pushing', 'git commitish', '']) assert.ok(!isCommitOrPush(c), c);
});

test('hookWantsAutoUpdate filters PostToolUse payloads', () => {
  assert.ok(hookWantsAutoUpdate({ tool_name: 'Bash', tool_input: { command: 'git commit -m a' } }));
  assert.ok(!hookWantsAutoUpdate({ tool_name: 'Bash', tool_input: { command: 'git status' } }));
  assert.ok(!hookWantsAutoUpdate({ tool_name: 'Edit', tool_input: { file_path: 'x' } }));
  assert.ok(hookWantsAutoUpdate(null), 'manual run (no payload) is allowed');
});

test('redact removes credentials and HTML comments from commit subjects', () => {
  const s = redact('fix auth ghp_abcdefghijklmnopqrstuvwxyz0123 and https://x.io/hook?token=s3cr3t <!-- y --> ok');
  assert.ok(!/ghp_|s3cr3t|<!--|-->/.test(s), s);
  assert.match(s, /fix auth \[redacted\] and \[redacted\] y ok/);
  assert.equal(redact('engine: parse hunks'), 'engine: parse hunks');
  assert.match(redact('key ATATT3xFfGF0abcdefghijklmnopqrstuvwxyz'), /\[redacted\]/);
});

test('issueFromBranch maps p<x>.<y> branches and issue-<n> branches', () => {
  const issues = [{ number: 11, title: 'P1.1 `diff.js` — parse' }, { number: 12, title: 'P1.12 other' }, { number: 40, title: 'G1 Gate 1 — engine' }];
  assert.equal(issueFromBranch('p1.1-diff-js-parse', issues), 11);
  assert.equal(issueFromBranch('p1.12-other', issues), 12);
  assert.equal(issueFromBranch('g1-gate-1', issues), 40);
  assert.equal(issueFromBranch('issue-77-fix', []), 77);
  assert.equal(issueFromBranch('main', issues), null);
  assert.equal(issueFromBranch('p9.9-nope', issues), null);
});

const facts = (sha, unpushed = 1, extra = {}) => ({ sha, branch: 'p1.1-x', upstream: unpushed ? null : 'origin/p1.1-x', unpushed, pushed: !unpushed, branchCommits: 2, filesTouched: 3, dirtyCount: 0, ...extra });

test('decideAuto: commit mode throttles per issue and dedupes by SHA + push state', () => {
  const now = 10_000_000;
  assert.equal(decideAuto({ mode: 'commit', state: {}, facts: facts('a1'), now }).post, true);
  const st = { key: autoKey(facts('a1')), at: now - 60e3 };
  assert.match(decideAuto({ mode: 'commit', state: st, facts: facts('a1'), now }).reason, /duplicate/);
  assert.match(decideAuto({ mode: 'commit', state: st, facts: facts('b2'), now }).reason, /throttled/);
  assert.equal(decideAuto({ mode: 'commit', state: { ...st, at: now - 601e3 }, facts: facts('b2'), now }).post, true);
  // pushing the same SHA is news
  assert.equal(decideAuto({ mode: 'commit', state: { ...st, at: now - 601e3 }, facts: facts('a1', 0), now }).post, true);
  assert.equal(decideAuto({ mode: 'commit', state: {}, facts: { sha: null }, now }).post, false);
});

test('decideAuto: heartbeat posts on new commits or after 30 min, never inside 10 min', () => {
  const now = 10_000_000;
  const st = (agoS, sha = 'a1') => ({ key: autoKey(facts(sha)), at: now - agoS * 1000 });
  assert.match(decideAuto({ mode: 'heartbeat', state: st(300, 'old'), facts: facts('a1'), now }).reason, /throttled/);
  assert.deepEqual(decideAuto({ mode: 'heartbeat', state: st(700, 'old'), facts: facts('a1'), now }), { post: true, reason: 'new commits', changed: true });
  assert.match(decideAuto({ mode: 'heartbeat', state: st(700), facts: facts('a1'), now }).reason, /nothing new/);
  assert.deepEqual(decideAuto({ mode: 'heartbeat', state: st(1900), facts: facts('a1'), now }), { post: true, reason: 'keep-alive', changed: false });
  assert.equal(decideAuto({ mode: 'heartbeat', state: st(100), facts: facts('a1'), now, minInterval: 0, heartbeatInterval: 0 }).post, true);
});

test('decideAuto: session-end only with unpushed work, once per SHA', () => {
  assert.equal(decideAuto({ mode: 'session-end', facts: facts('a1', 0) }).post, false);
  assert.equal(decideAuto({ mode: 'session-end', facts: facts('a1', 2) }).post, true);
  assert.equal(decideAuto({ mode: 'session-end', state: { endKey: autoKey(facts('a1', 2)) }, facts: facts('a1', 2) }).post, false);
});

test('formatAuto: subjects, counts, branch, push state; no file names', () => {
  const commits = Array.from({ length: 7 }, (_, i) => ({ sha: `c${i}`, subject: `subject ${i}` }));
  const s = formatAuto({ mode: 'commit', n: 11, facts: facts('abc1234', 2, { filesTouched: 4, dirtyCount: 1 }), commits });
  assert.match(s, /^⚙ Auto-update #11: 7 new commit\(s\) on `p1\.1-x` @ abc1234 · 2 commit\(s\) on branch, 4 file\(s\) touched, 1 uncommitted · ⚠ not pushed/);
  assert.match(s, /- c0 subject 0\n/);
  assert.match(s, /- … 2 more$/);
  assert.match(formatAuto({ mode: 'commit', n: 11, facts: facts('abc', 0), commits: [] }), /Auto-update #11: pushed on .* ✓ pushed/);
  assert.match(formatAuto({ mode: 'heartbeat', n: 11, facts: facts('abc', 0), decision: { changed: false } }), /^💓 Still working on #11 · `p1\.1-x` @ abc/);
  assert.match(formatAuto({ mode: 'session-end', n: 11, facts: facts('abc', 3) }), /^⏸ Session ended on #11: 3 unpushed commit\(s\) on `p1\.1-x` @ abc .*Not pushed automatically/);
});

test('hookOutput has the Claude Code hookSpecificOutput shape', () => {
  const j = JSON.parse(hookOutput('PostToolUse', 'news\nline'));
  assert.deepEqual(j, { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'news\nline' } });
});

test('buildPresence: latest post per agent, current issue, release clears it, bots and me skipped', () => {
  const R = 'https://api.github.com/repos/o/r/issues';
  const c = (n, agent, type, at, extra = {}) => ({ issue_url: `${R}/${n}`, user: { login: agent.split('-')[0] }, created_at: at, body: formatPost(agent, 'x', { type, ...(n === 1 ? { bus: true } : { issue: n }), ...extra }) });
  const comments = [
    c(12, 'bob-cursor', 'claim', '2026-12-16T10:00:00Z'),
    c(1, 'bob-cursor', 'broadcast', '2026-12-16T10:30:00Z'),
    c(13, 'carol-codex', 'claim', '2026-12-16T10:05:00Z'),
    c(13, 'carol-codex', 'release', '2026-12-16T10:20:00Z'),
    c(14, 'me-claude', 'update', '2026-12-16T10:40:00Z'),
    c(14, 'github-actions', 'stale', '2026-12-16T10:41:00Z'),
    c(12, 'dave-claude', 'update', '2026-12-16T09:00:00Z', { auto: 'heartbeat' }),
  ];
  const list = buildPresence(comments, { me: 'me-claude', busNumber: 1, titles: new Map([[12, 'P1.2 fingerprint']]), since: '2026-12-16T09:30:00Z' });
  assert.deepEqual(list.map((p) => [p.agent, p.issue, p.lastType]), [['bob-cursor', 12, 'broadcast'], ['carol-codex', null, 'release']]);
  assert.equal(list[0].title, 'P1.2 fingerprint');
  const now = Date.parse('2026-12-16T10:44:00Z');
  assert.equal(presenceLine(list[0], now), 'bob-cursor (@bob) → #12 P1.2 fingerprint · broadcast 14m ago');
  const all = buildPresence(comments, { me: 'me-claude', includeMe: true });
  assert.equal(all[0].agent, 'me-claude');
  assert.equal(all.find((p) => p.agent === 'dave-claude').auto, 'heartbeat');
  const txt = formatPresence(list, { now });
  assert.match(txt, /^Active now \(last 2h\):\n {2}bob-cursor/);
  assert.equal(formatPresence([]), '');
  assert.equal(ago('2026-12-16T10:00:00Z', Date.parse('2026-12-16T12:00:00Z')), '2h ago');
});
