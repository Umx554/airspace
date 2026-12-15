// End-to-end tests of scripts/agent against a fake `gh` (no network).
// Two "members" = two temp clones with different AGENT_NAME / GitHub users sharing one fake GitHub.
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
let tmp;
let state;
let bin;

const LABELS = ['status:todo', 'status:in-progress', 'status:blocked', 'status:review', 'status:done', 'status:stale', 'needs:owner', 'agent-update', 'phase:1', 'type:task'];
const issue = (number, title, labels = ['status:todo'], extra = {}) => ({ number, title, state: 'OPEN', labels, assignees: [], comments: [], ...extra });

function clone(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:o/r.git'], { cwd: dir });
  return dir;
}

function agent(cwd, who, args, env = {}) {
  const r = spawnSync('bash', [agentBin, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      AGENT_NODE: process.execPath,
      FAKE_GH_STATE: state,
      FAKE_GH_USER: who.login,
      AGENT_GH_USER: who.login,
      AGENT_NAME: who.agent,
      AGENT_CLAIM_SETTLE_MS: '0',
      AGENT_NO_FETCH: '1',
      AGENT_REPO: '',
      GH_REPO: '',
      GH_TOKEN: '',
      ...env,
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const S = () => JSON.parse(fs.readFileSync(state, 'utf8'));
const lastMeta = (n) => parseFooter(S().issues.find((i) => i.number === n).comments.at(-1).body);

const alice = { login: 'alice', agent: 'alice-claude' };
const bob = { login: 'bob', agent: 'bob-cursor' };
let A;
let B;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-e2e-'));
  bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const gh = path.join(bin, 'gh');
  fs.writeFileSync(gh, `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, 'test', 'scripts', 'helpers', 'fake-gh.js')}" "$@"\n`);
  fs.chmodSync(gh, 0o755);
  state = path.join(tmp, 'gh.json');
  fs.writeFileSync(state, JSON.stringify({
    labels: LABELS,
    issues: [
      issue(1, '📡 Agent Bus', ['agent-update']),
      issue(11, 'P1.1 `diff.js` — parse hunks', ['phase:1', 'type:task', 'status:todo']),
      issue(12, 'P1.2 fingerprint', ['phase:1', 'type:task', 'status:todo']),
      issue(13, 'P1.3 noise', ['phase:1', 'type:task', 'status:todo']),
    ],
  }));
  A = clone('alice');
  B = clone('bob');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('claim: posts footer, assigns, labels; second member is refused', () => {
  const r = agent(A, alice, ['claim', '11', 'parse hunks with tests']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /#11 is yours .*Branch: p1\.1-diff-js-parse-hunks/);
  const i = S().issues.find((x) => x.number === 11);
  assert.deepEqual(i.assignees, ['alice']);
  assert.ok(i.labels.includes('status:in-progress') && !i.labels.includes('status:todo'));
  assert.deepEqual({ ...lastMeta(11), ts: 'x' }, { agent: 'alice-claude', type: 'claim', issue: 11, branch: 'p1.1-diff-js-parse-hunks', host: os.hostname().split('.')[0], ts: 'x' });
  assert.match(i.comments[0].body, /^\[agent:alice-claude\] 🔒 Claimed by alice-claude on .* — plan: parse hunks with tests/);

  const r2 = agent(B, bob, ['claim', '11', 'me too']);
  assert.equal(r2.code, 2);
  assert.match(r2.err, /not free: claimed by alice-claude/);
  // claiming again as the holder is idempotent
  assert.equal(agent(A, alice, ['claim', '11']).code, 0);
  assert.equal(S().issues.find((x) => x.number === 11).comments.length, 1);
});

test('claim race: the earlier claim wins and the loser auto-releases', () => {
  const r = agent(B, bob, ['claim', '12', 'go'], { FAKE_GH_RACE_AGENT: 'carol-codex' });
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /Lost the claim race for #12 to carol-codex/);
  const meta = lastMeta(12);
  assert.equal(meta.type, 'release');
  assert.equal(meta.auto, true);
  assert.deepEqual(S().issues.find((x) => x.number === 12).assignees, []);
});

test('forced takeover notifies the previous holder', () => {
  const r = agent(B, bob, ['claim', '11', 'continuing', '--force', 'alice is offline']);
  assert.equal(r.code, 0, r.err);
  const meta = lastMeta(11);
  assert.equal(meta.force, true);
  assert.deepEqual(meta.to, ['alice-claude']);
  assert.deepEqual(S().issues.find((x) => x.number === 11).assignees, ['bob']);
});

test('update / block --owner / unblock / review / release / handoff set labels and post typed footers', () => {
  assert.equal(agent(A, alice, ['claim', '13', 'noise']).code, 0);
  assert.equal(agent(A, alice, ['update', '13', 'lockfiles done']).code, 0);
  assert.equal(lastMeta(13).type, 'update');
  assert.equal(agent(A, alice, ['block', '13', 'need Forge access', '--owner']).code, 0);
  let i = S().issues.find((x) => x.number === 13);
  assert.ok(i.labels.includes('status:blocked') && i.labels.includes('needs:owner') && !i.labels.includes('status:in-progress'));
  assert.match(i.comments.at(-1).body, /@o owner action needed/);
  assert.equal(agent(A, alice, ['unblock', '13', 'got it']).code, 0);
  i = S().issues.find((x) => x.number === 13);
  assert.ok(i.labels.includes('status:in-progress') && !i.labels.includes('needs:owner'));
  assert.equal(agent(A, alice, ['review', '13', '--pr', '40']).code, 0);
  assert.equal(lastMeta(13).pr, 40);
  const h = agent(A, alice, ['handoff', '13', 'half done', '--done', 'a; b', '--remaining', 'c', '--to', 'bob-cursor']);
  assert.equal(h.code, 0, h.err);
  const m = lastMeta(13);
  assert.equal(m.type, 'handoff');
  assert.equal(m.to, 'bob-cursor');
  i = S().issues.find((x) => x.number === 13);
  assert.deepEqual(i.assignees, []);
  assert.ok(i.labels.includes('status:todo'));
  // after a handoff the issue is free again
  assert.equal(agent(B, bob, ['claim', '13', 'continue from handoff']).code, 0);
});

test('offline: posts are queued in order and flushed later; nothing lost', () => {
  const before = S().issues.find((x) => x.number === 1).comments.length;
  const r1 = agent(A, alice, ['broadcast', 'first'], { FAKE_GH_FAIL: '1' });
  assert.equal(r1.code, 0);
  assert.match(r1.err, /queued in outbox \(1 pending\)/);
  agent(A, alice, ['msg', 'bob-cursor', 'second'], { FAKE_GH_FAIL: '1' });
  assert.match(agent(A, alice, ['whoami']).out, /\(2 pending\)/);
  assert.equal(S().issues.find((x) => x.number === 1).comments.length, before);
  const f = agent(A, alice, ['flush']);
  assert.equal(f.code, 0, f.err);
  assert.match(f.out, /sent 2, pending 0/);
  const bus = S().issues.find((x) => x.number === 1).comments.slice(before);
  assert.deepEqual(bus.map((c) => parseFooter(c.body).type), ['broadcast', 'msg']);
  assert.match(bus[1].body, /✉ → @agent:bob-cursor: second/);
});

test('inbox: bob sees the DM highlighted; --json is structured; throttle and hook exit codes', () => {
  const r = agent(B, bob, ['inbox', '--since', '2026-12-16T00:00:00Z', '--board']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /‼ For you:\n {2}bus .*\[agent:alice-claude\] msg: ✉ → @agent:bob-cursor: second/);
  assert.match(r.out, /Agent Bus:\n.*broadcast: 📣 first/);
  assert.ok(!/\[agent:bob-cursor\]/.test(r.out.split('In progress')[0]), 'own posts are not shown');
  assert.ok(r.out.split('\n').length <= 40);

  const j = JSON.parse(agent(B, bob, ['inbox', '--json', '--since', '2026-12-16T00:00:00Z']).out);
  assert.equal(j.ok, true);
  const dm = j.events.find((e) => e.msgType === 'msg');
  assert.equal(dm.forMe, true);
  assert.equal(dm.meta.to, 'bob-cursor');

  // first plain run marks seen; throttled run right after prints nothing
  agent(B, bob, ['inbox']);
  assert.equal(agent(B, bob, ['inbox', '--if-older-than', '600']).out, '');
  // hook mode never fails even when GitHub is down
  const down = agent(B, bob, ['inbox', '--if-older-than', '0'], { FAKE_GH_FAIL: '1' });
  assert.equal(down.code, 0);
  assert.equal(down.out, '', 'quiet in prompt-hook mode');
  const ss = agent(B, bob, ['session-start'], { FAKE_GH_FAIL: '1' });
  assert.equal(ss.code, 0);
  assert.match(ss.out, /GitHub unreachable/);
});
