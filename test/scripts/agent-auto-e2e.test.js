// End-to-end tests of the automatic awareness features (auto-update, heartbeat, session-end,
// hook JSON inbox with background refresh, who, watch) against a fake `gh` and a local bare origin.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFooter } from '../../scripts/lib/msg.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const agentBin = path.join(root, 'scripts', 'agent');
let tmp, state, bin, origin, A, B;

const LABELS = ['status:todo', 'status:in-progress', 'status:blocked', 'status:review', 'status:done', 'status:stale', 'needs:owner', 'agent-update', 'phase:2', 'type:task'];
const issue = (number, title, labels = ['status:todo']) => ({ number, title, state: 'OPEN', labels, assignees: [], comments: [] });
const alice = { login: 'alice', agent: 'alice-claude' };
const bob = { login: 'bob', agent: 'bob-cursor' };
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

const sh = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
function commit(cwd, file, subject) {
  fs.writeFileSync(path.join(cwd, file), `${Math.random()}\n`);
  sh(cwd, 'add', file);
  sh(cwd, 'commit', '-q', '-m', subject);
}

function agent(cwd, who, args, env = {}, input) {
  const t0 = Date.now();
  const r = spawnSync('bash', [agentBin, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...GIT_ENV,
      PATH: `${bin}:${process.env.PATH}`,
      AGENT_NODE: process.execPath,
      FAKE_GH_STATE: state,
      FAKE_GH_USER: who.login,
      AGENT_GH_USER: who.login,
      AGENT_NAME: who.agent,
      AGENT_CLAIM_SETTLE_MS: '0',
      AGENT_NO_FETCH: '1',
      AGENT_REPO: 'o/r',
      AGENT_NO_DETACH: '1',
      AGENT_PRESENCE_WINDOW: '3650d',
      FAKE_GH_REALTIME: '1',
      GH_TOKEN: '',
      ...env,
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - t0 };
}
const S = () => JSON.parse(fs.readFileSync(state, 'utf8'));
const comments = (n) => S().issues.find((i) => i.number === n).comments;
const last = (n) => comments(n).at(-1);
const hook = (command, tool = 'Bash') => JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: { command } });
const gitDir = (cwd) => sh(cwd, 'rev-parse', '--absolute-git-dir');

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-auto-'));
  bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const gh = path.join(bin, 'gh');
  fs.writeFileSync(gh, `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, 'test', 'scripts', 'helpers', 'fake-gh.js')}" "$@"\n`);
  fs.chmodSync(gh, 0o755);
  state = path.join(tmp, 'gh.json');
  fs.writeFileSync(state, JSON.stringify({ clock: Date.now() - 3600e3, labels: LABELS, issues: [issue(1, '📡 Agent Bus', ['agent-update']), issue(21, 'P2.1 Forge app shell', ['phase:2', 'type:task', 'status:todo']), issue(22, 'P2.2 other', ['phase:2', 'type:task', 'status:todo'])] }));
  origin = path.join(tmp, 'origin.git');
  sh(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  sh(seed, 'init', '-q', '-b', 'main');
  commit(seed, 'README', 'init');
  sh(seed, 'push', '-q', origin, 'main');
  for (const name of ['alice', 'bob']) sh(tmp, 'clone', '-q', origin, name);
  A = path.join(tmp, 'alice');
  B = path.join(tmp, 'bob');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('auto-update after a commit: posts subjects, counts, branch, push state; dedupes; ignores other commands', () => {
  assert.equal(agent(A, alice, ['claim', '21', 'shell', '--branch']).code, 0);
  assert.equal(sh(A, 'rev-parse', '--abbrev-ref', 'HEAD'), 'p2.1-forge-app-shell');
  assert.equal(JSON.parse(fs.readFileSync(path.join(gitDir(A), 'agent-current-issue'), 'utf8')).issue, 21);
  const n0 = comments(21).length;

  commit(A, 'app.js', 'forge: manifest and resolver ghp_abcdefghijklmnopqrstuvwxyz0123');
  const r = agent(A, alice, ['auto-update', '--hook'], { AGENT_AUTO_MIN_INTERVAL: '0' }, hook('git add -A && git commit -m "forge: manifest"'));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '', 'PostToolUse hook prints nothing');
  assert.equal(comments(21).length, n0 + 1);
  const body = last(21).body;
  assert.match(body, /^\[agent:alice-claude\] ⚙ Auto-update #21: 1 new commit\(s\) on `p2\.1-forge-app-shell` @ [0-9a-f]{7} · 1 commit\(s\) on branch, 1 file\(s\) touched · ⚠ not pushed/);
  assert.match(body, /- [0-9a-f]{7} forge: manifest and resolver \[redacted\]/);
  assert.ok(!/ghp_|app\.js/.test(body), 'no secrets and no file names');
  const meta = parseFooter(body);
  assert.equal(meta.type, 'update');
  assert.equal(meta.auto, 'commit');
  assert.equal(meta.issue, 21);

  // same SHA again: deduped
  agent(A, alice, ['auto-update', '--hook'], { AGENT_AUTO_MIN_INTERVAL: '0' }, hook('git commit --amend --no-edit'));
  assert.equal(comments(21).length, n0 + 1);
  // not a commit/push: nothing at all (bash fast path)
  const ls = agent(A, alice, ['auto-update', '--hook'], { AGENT_AUTO_MIN_INTERVAL: '0' }, hook('ls -la'));
  assert.equal(ls.code, 0);
  assert.equal(comments(21).length, n0 + 1);
  // throttled: a new commit within 10 min is not posted by the hook...
  commit(A, 'b.js', 'forge: storage');
  agent(A, alice, ['auto-update', '--hook'], {}, hook('git commit -m storage'));
  assert.equal(comments(21).length, n0 + 1);
  assert.match(fs.readFileSync(path.join(gitDir(A), 'agent-auto.log'), 'utf8'), /commit #21 skip: throttled/);
  // ...but by the next heartbeat once the throttle allows it (only the commit since the last post)
  const hb = agent(A, alice, ['heartbeat'], { AGENT_AUTO_MIN_INTERVAL: '0' });
  assert.equal(hb.code, 0, hb.err);
  assert.match(last(21).body, /💓 Auto-update #21: 1 new commit\(s\) .*\n- [0-9a-f]{7} forge: storage/);
  assert.equal(parseFooter(last(21).body).auto, 'heartbeat');
});

test('heartbeat: nothing new → silent; keep-alive after the interval', () => {
  const n0 = comments(21).length;
  agent(A, alice, ['heartbeat', '--hook'], { AGENT_AUTO_MIN_INTERVAL: '0' }, '{"hook_event_name":"Stop","stop_hook_active":false}');
  assert.equal(comments(21).length, n0);
  const r = agent(A, alice, ['heartbeat', '--hook'], { AGENT_AUTO_MIN_INTERVAL: '0', AGENT_HEARTBEAT_INTERVAL: '0' }, '{"hook_event_name":"Stop"}');
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
  assert.match(last(21).body, /💓 Still working on #21 · `p2\.1-forge-app-shell` @ [0-9a-f]{7} · 2 commit\(s\) on branch, 2 file\(s\) touched · ⚠ not pushed/);
});

test('session-end: reminds once about unpushed commits, never pushes; push then posts "pushed"', () => {
  const n0 = comments(21).length;
  agent(A, alice, ['session-end', '--hook'], {}, '{"hook_event_name":"SessionEnd","reason":"other"}');
  assert.match(last(21).body, /⏸ Session ended on #21: 2 unpushed commit\(s\) on `p2\.1-forge-app-shell`.*Not pushed automatically/);
  agent(A, alice, ['session-end', '--hook'], {}, '{}');
  assert.equal(comments(21).length, n0 + 1, 'reminded once per SHA');
  assert.equal(spawnSync('git', ['ls-remote', '--heads', origin, 'p2.1-forge-app-shell'], { encoding: 'utf8' }).stdout, '', 'nothing was pushed');

  sh(A, 'push', '-q', '-u', 'origin', 'p2.1-forge-app-shell');
  agent(A, alice, ['auto-update', '--hook'], { AGENT_AUTO_MIN_INTERVAL: '0' }, hook('git push -u origin p2.1-forge-app-shell'));
  assert.match(last(21).body, /Auto-update #21: pushed on `p2\.1-forge-app-shell` .* ✓ pushed/);
  const n1 = comments(21).length;
  agent(A, alice, ['session-end', '--hook'], {}, '{}');
  assert.equal(comments(21).length, n1, 'nothing unpushed → no reminder');
});

test('current issue from the branch name; other agents\' claims are respected', () => {
  fs.rmSync(path.join(gitDir(A), 'agent-current-issue'));
  commit(A, 'c.js', 'forge: ui');
  const r = agent(A, alice, ['auto-update'], { AGENT_AUTO_MIN_INTERVAL: '0' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /#21 posted/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(gitDir(A), 'agent-current-issue'), 'utf8')).source, 'branch');

  // bob on the same branch does not post on alice's claim
  sh(B, 'fetch', '-q', 'origin');
  sh(B, 'switch', '-q', 'p2.1-forge-app-shell');
  commit(B, 'd.js', 'bob change');
  const n0 = comments(21).length;
  const rb = agent(B, bob, ['auto-update'], { AGENT_AUTO_MIN_INTERVAL: '0' });
  assert.match(rb.out, /skip: not claimed by me/);
  assert.equal(comments(21).length, n0);
  // no claim, no feature branch → silent no-op
  sh(B, 'switch', '-q', 'main');
  assert.match(agent(B, bob, ['auto-update']).out, /skip: no current issue/);
  assert.equal(agent(B, bob, ['heartbeat', '--hook'], {}, '{}').code, 0);
});

test('offline: auto posts go to the outbox', () => {
  commit(A, 'e.js', 'forge: offline work');
  const r = agent(A, alice, ['auto-update'], { AGENT_AUTO_MIN_INTERVAL: '0', FAKE_GH_FAIL: '1' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /queued in outbox \(1 pending\)/);
  assert.match(agent(A, alice, ['flush']).out, /sent 1, pending 0/);
  assert.match(last(21).body, /forge: offline work/);
});

test('who: active agents with current issue', () => {
  agent(B, bob, ['broadcast', 'engine API frozen']);
  const r = agent(A, alice, ['who', '--since', '2026-12-01T00:00:00Z']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /bob-cursor \(@bob\) → no task · broadcast/);
  assert.match(r.out, /alice-claude \(@alice\) → #21 P2\.1 Forge app shell · update \(commit\) .* \(you\)/);
  const j = JSON.parse(agent(A, alice, ['who', '--json', '--since', '2026-12-01T00:00:00Z']).out);
  assert.equal(j.agents.find((a) => a.agent === 'alice-claude').issue, 21);
});

test('inbox --hook-json: PostToolUse JSON with news + Active now; empty when nothing new or throttled', () => {
  const first = agent(B, bob, ['inbox', '--hook-json', 'PostToolUse', '--if-older-than', '300']);
  assert.equal(first.code, 0, first.err);
  const j = JSON.parse(first.out);
  assert.deepEqual(Object.keys(j), ['hookSpecificOutput']);
  assert.equal(j.hookSpecificOutput.hookEventName, 'PostToolUse');
  const ctx = j.hookSpecificOutput.additionalContext;
  assert.match(ctx, /Team update \(automatic, mid-task\)/);
  assert.match(ctx, /\[agent:alice-claude\] ⚙ Auto-update #21/);
  assert.match(ctx, /Active now \(last 2h\):\n {2}alice-claude \(@alice\) → #21/);
  // throttled (bash fast path, no Node): empty and fast
  const again = agent(B, bob, ['inbox', '--hook-json', 'PostToolUse', '--if-older-than', '300']);
  assert.equal(again.out, '', `ms=${again.ms} err=${again.err}`);
  assert.ok(again.ms < 1500, `fast path took ${again.ms} ms`);
  // due but nothing new: empty
  assert.equal(agent(B, bob, ['inbox', '--hook-json', 'PostToolUse', '--if-older-than', '0']).out, '');
  // GitHub down: still exit 0 and silent
  const down = agent(B, bob, ['inbox', '--hook-json', 'PostToolUse', '--if-older-than', '0'], { FAKE_GH_FAIL: '1' });
  assert.equal(down.code, 0);
  assert.equal(down.out, '');
});

test('inbox --hook-json refreshes in a detached background process and delivers on the next call', async () => {
  const gd = gitDir(B);
  agent(A, alice, ['msg', 'bob-cursor', 'please rebase on p2.1']);
  fs.rmSync(path.join(gd, 'agent-last-check'), { force: true });
  const r = agent(B, bob, ['inbox', '--hook-json', 'PostToolUse'], { AGENT_NO_DETACH: '' });
  assert.equal(r.code, 0, r.err);
  assert.ok(r.ms < 1500, `hook returned in ${r.ms} ms`);
  const cache = path.join(gd, 'agent-inbox-cache.json');
  for (let i = 0; i < 100 && !fs.existsSync(cache) && !r.out; i++) await new Promise((res) => setTimeout(res, 100));
  const got = r.out || agent(B, bob, ['inbox', '--hook-json', 'PostToolUse'], { AGENT_NO_DETACH: '' }).out;
  const ctx = JSON.parse(got).hookSpecificOutput.additionalContext;
  assert.match(ctx, /‼ For you:\n.*please rebase on p2\.1/);
  assert.ok(!fs.existsSync(cache), 'cache is consumed once');
  // a plain inbox (UserPromptSubmit) also delivers leftover cache text
  fs.writeFileSync(cache, JSON.stringify({ ts: 'x', text: 'cached news line' }));
  const ups = agent(B, bob, ['inbox', '--if-older-than', '600']);
  assert.match(ups.out, /^cached news line/);
});

test('watch: polls and prints news; --count bounds it', () => {
  agent(A, alice, ['broadcast', 'watch me']);
  const r = agent(B, bob, ['watch', '--interval', '0', '--count', '2']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /broadcast: 📣 watch me/);
  assert.equal((r.out.match(/watch me/g) || []).length, 1, 'news printed once');
});

test('session-start mentions automatic posting and shows Active now', () => {
  const r = agent(A, alice, ['session-start']);
  assert.equal(r.code, 0);
  assert.match(r.out, /Automatic: team news arrives mid-task/);
  assert.match(r.out, /posted to #21/);
});

test('release clears the current issue so auto posts stop', () => {
  assert.equal(agent(A, alice, ['release', '21', 'done for now']).code, 0);
  assert.ok(!fs.existsSync(path.join(gitDir(A), 'agent-current-issue')) || JSON.parse(fs.readFileSync(path.join(gitDir(A), 'agent-current-issue'), 'utf8')).issue !== 21);
  const n0 = comments(21).length;
  commit(A, 'f.js', 'after release');
  const r = agent(A, alice, ['auto-update'], { AGENT_AUTO_MIN_INTERVAL: '0' });
  assert.match(r.out, /skip: not claimed by me/);
  assert.equal(comments(21).length, n0);
});
