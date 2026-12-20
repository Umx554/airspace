// `airspace brief` and the Claude Code SessionStart hook (D48): the engine's ranked briefing
// (D45) from the cached radar, the same text App 1's airspace-brief MCP tool returns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { brief } from '@airspace/engine';
import { HAS_GIT, makeOrigin, cli, tmpDir, startMock, editLines, read, cleanEnv } from './helpers.js';

const skip = !HAS_GIT && 'git not installed';

/** Two clones on overlapping lines (alice, bob) and a third far away (carol). */
async function scene(t) {
  const { m, url } = await startMock({ tokens: ['tok-alpha-123456', 'tok-bravo-123456', 'tok-carol-123456'] });
  t.after(() => m.close());
  const o = makeOrigin();
  const who = [
    ['alice', 'feat/AIR-1-jitter', 'alice-claude', 'tok-alpha-123456'],
    ['bob', 'feat/AIR-2-caps', 'bob-codex', 'tok-bravo-123456'],
    ['carol', 'feat/AIR-3-docs', 'carol-cursor', 'tok-carol-123456'],
  ];
  const c = {};
  for (const [name, branch, label, token] of who) {
    const root = o.clone(name, branch);
    const env = { ...cleanEnv(), AIRSPACE_CONFIG_DIR: tmpDir(), AIRSPACE_KIND: 'agent', AIRSPACE_LABEL: label };
    const r = await cli(['init', '--server', url, '--token-stdin', '--no-git-hooks', '--repo-id', 'local/origin'], { cwd: root, env, stdin: token });
    assert.equal(r.code, 0, r.err);
    c[name] = { root, env };
  }
  editLines(c.alice.root, 'src/engine.c', 20, 24, ['int a1;', 'int a2;', 'int a3;', 'int a4;', 'int a5;']);
  editLines(c.bob.root, 'src/engine.c', 22, 23, ['int b1;', 'int b2;']);
  editLines(c.carol.root, 'src/util.py', 2, 2, ['# docs']);
  assert.equal((await cli(['intent', 'Add jitter to retry backoff'], { cwd: c.alice.root, env: c.alice.env })).code, 0);
  assert.equal((await cli(['intent', 'Cap retry backoff at 5 s'], { cwd: c.bob.root, env: c.bob.env })).code, 0);
  assert.equal((await cli(['intent', 'Document util'], { cwd: c.carol.root, env: c.carol.env })).code, 0);
  return { m, url, c };
}

/**
 * Run the SessionStart command init installed, like Claude Code does. Async: the mock
 * server lives in this process and must keep answering while the hook runs.
 */
async function sessionStart(root, env) {
  const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.local.json'), 'utf8'));
  const cmd = settings.hooks.SessionStart.find((e) => e.hooks.some((h) => h.command.includes('hook-session-start'))).hooks[0].command;
  const t0 = Date.now();
  const child = spawn('sh', ['-c', cmd], { cwd: root, env });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: root }));
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0, err);
  return { ctx: out.trim() ? JSON.parse(out).hookSpecificOutput : null, ms: Date.now() - t0 };
}

test('airspace brief: the ranked briefing for this branch, same text as the engine gives App 1', { skip }, async (t) => {
  const { c } = await scene(t);
  const r = await cli(['brief'], { cwd: c.alice.root, env: c.alice.env });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Airspace brief for alice-claude \[AIR-1 feat\/AIR-1-jitter\]: 1 overlap, 1 open decision/);
  assert.match(r.out, /- HIGH src\/engine\.c: same lines as bob-codex \[AIR-2 feat\/AIR-2-caps\] lines 22-23 "Cap retry backoff at 5 s" · decision OPEN/);
  assert.ok(!r.out.includes('carol'), 'not nearby, not mentioned');
  // Identical to engine brief() on the cached radar (what the MCP tool returns from the server's radar).
  const radar = JSON.parse(read(c.alice.root, '.git/airspace/radar.json'));
  const me = Object.values(JSON.parse(read(c.alice.root, '.git/airspace/session.json')).sessions)[0];
  assert.equal(r.out.trimEnd(), brief(radar, { sessionId: me.id }).text);

  const j = JSON.parse((await cli(['brief', '--json', '--tokens', '60'], { cwd: c.alice.root, env: c.alice.env })).out);
  assert.ok(j.tokens <= 60 && j.overlaps === 1 && j.openDecisions === 1);
  assert.match((await cli(['brief', '--paths', 'src/util.py', '--cached'], { cwd: c.alice.root, env: c.alice.env })).out, /Also here: carol-cursor/);
  assert.match((await cli(['brief', '--issue', 'AIR-2', '--cached'], { cwd: c.alice.root, env: c.alice.env })).out, /^Airspace brief for bob-codex/);
});

test('SessionStart hook: briefs when something is nearby, silent otherwise, offline within budget', { skip }, async (t) => {
  const { c } = await scene(t);
  const a = await sessionStart(c.alice.root, c.alice.env);
  assert.equal(a.ctx.hookEventName, 'SessionStart');
  assert.match(a.ctx.additionalContext, /same lines as bob-codex/);
  assert.equal((await sessionStart(c.carol.root, c.carol.env)).ctx, null, 'nothing nearby: no tokens spent');

  // Server unreachable (accepts, never answers): answers from the cache, inside the budget.
  const sockets = new Set();
  const black = net.createServer((s) => sockets.add(s));
  await new Promise((r) => black.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise((r) => black.close(r));
  });
  const off = await sessionStart(c.alice.root, { ...c.alice.env, AIRSPACE_SERVER: `http://127.0.0.1:${black.address().port}/x`, AIRSPACE_SESSION_START_BUDGET_MS: '800' });
  assert.match(off.ctx.additionalContext, /same lines as bob-codex/);
  assert.ok(off.ms < 2500, `took ${off.ms} ms`);

  // No session on this branch, or not an Airspace repo: silent, exit 0.
  const plain = tmpDir();
  assert.equal(spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'bin.js'), 'hook-session-start'], { cwd: plain, input: '{}', encoding: 'utf8' }).stdout, '');
});

test('brief without a session says so and shows the repo overview', { skip }, async (t) => {
  const { c } = await scene(t);
  spawnSync('git', ['switch', '-qc', 'feat/AIR-9-new'], { cwd: c.carol.root });
  const r = await cli(['brief'], { cwd: c.carol.root, env: c.carol.env });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^No session on feat\/AIR-9-new yet: run `airspace intent "…"`\. Repo overview:\nAirspace: 3 live sessions, 1 overlap, 1 open decision/);
});
