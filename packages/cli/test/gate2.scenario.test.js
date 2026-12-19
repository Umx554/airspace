// Gate 2 (PLAN.md): two temp clones + mock server — editing overlapping lines produces
// nudges in both; non-overlap stays silent. Uses the real CLI end to end: `init` (with
// the Claude Code hooks it installs), `intent`, `sync`, `radar`, `status`, and the
// hook command exactly as written into .claude/settings.local.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HAS_GIT, makeOrigin, cli, tmpDir, startMock, editLines, read, cleanEnv } from './helpers.js';

const skip = !HAS_GIT && 'git not installed';

/** Run the PreToolUse command init installed, like Claude Code does (shell, JSON on stdin). */
function runInstalledHook(root, toolInput, toolName = 'Edit', env = {}) {
  const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.local.json'), 'utf8'));
  const cmd = settings.hooks.PreToolUse.find((e) => e.hooks.some((h) => h.command.includes('hook-pre-edit'))).hooks[0].command;
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: toolName, cwd: root, tool_input: toolInput });
  const r = spawnSync('sh', ['-c', cmd], { cwd: root, input, encoding: 'utf8', env: { ...cleanEnv(), ...env } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}

const line = (root, rel, n) => read(root, rel).split('\n')[n - 1];

test('Gate 2: overlapping edits nudge both clones; non-overlapping edits are silent', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const A = o.clone('alice', 'feat/AIR-1-jitter');
  const B = o.clone('bob', 'feat/AIR-2-caps');
  const cfgA = tmpDir();
  const cfgB = tmpDir();
  const envA = { AIRSPACE_CONFIG_DIR: cfgA, AIRSPACE_KIND: 'agent', AIRSPACE_LABEL: 'alice-claude' };
  const envB = { AIRSPACE_CONFIG_DIR: cfgB, AIRSPACE_KIND: 'agent', AIRSPACE_LABEL: 'bob-codex' };

  // 1. Each developer sets up their clone (git hooks are installed too, but nothing is committed here).
  for (const [root, env, token] of [
    [A, envA, 'tok-alpha-123456'],
    [B, envB, 'tok-bravo-123456'],
  ]) {
    const r = await cli(['init', '--server', url, '--token-stdin'], { cwd: root, env, stdin: token });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Claude Code hooks: installed/);
  }

  // 2. Both agents work on the retry logic in src/engine.c; B also touches src/util.py.
  editLines(A, 'src/engine.c', 20, 24, ['int retry_delay_ms(int attempt) {', '  int base = 100 << attempt;', '  return base + jitter(base);', '}', '']);
  editLines(B, 'src/engine.c', 22, 23, ['int retry_cap_ms = 5000;', 'int retry_delay_capped = 1;']);
  editLines(B, 'src/util.py', 5, 6, ['def unrelated():', '    return 2']);

  assert.equal((await cli(['intent', 'Add jitter to retry backoff'], { cwd: A, env: envA })).code, 0);
  assert.equal((await cli(['intent', 'Cap retry backoff at 5 s'], { cwd: B, env: envB })).code, 0);
  // A's radar predates B's first sync; the next sync/radar call brings it in.
  assert.match((await cli(['radar'], { cwd: A, env: envA })).out, /2 session\(s\), 1 overlap\(s\), 1 open decision\(s\)/);

  // Server view: HIGH overlap on engine.c → one OPEN decision (different issues, different intents).
  const repoId = JSON.parse(read(A, '.airspace.json')).repoId;
  assert.equal(JSON.parse(read(B, '.airspace.json')).repoId, repoId, 'both clones derive the same repo id');
  const radar = m.radar(repoId);
  assert.equal(radar.overlaps.length, 1);
  assert.deepEqual([radar.overlaps[0].path, radar.overlaps[0].severity, radar.overlaps[0].action], ['src/engine.c', 'HIGH', 'decision']);
  assert.equal(radar.decisions.length, 1);
  assert.equal(radar.decisions[0].state, 'OPEN');

  // 3. Overlapping edits: both agents are nudged, each about the other, in ≤ 2 lines.
  const nudgeA = runInstalledHook(A, { file_path: path.join(A, 'src/engine.c'), old_string: line(A, 'src/engine.c', 21), new_string: 'x' }, 'Edit', envA);
  const nudgeB = runInstalledHook(B, { file_path: path.join(B, 'src/engine.c'), old_string: line(B, 'src/engine.c', 22), new_string: 'x' }, 'Edit', envB);
  for (const [n, other] of [
    [nudgeA, 'bob-codex \\(AIR-2: "Cap retry backoff at 5 s"\\)'],
    [nudgeB, 'alice-claude \\(AIR-1: "Add jitter to retry backoff"\\)'],
  ]) {
    assert.ok(n, 'nudged');
    assert.ok(n.split('\n').length <= 2, n);
    assert.match(n, new RegExp(`^Airspace: ${other} is editing src/engine\\.c lines? \\d`));
    assert.match(n, /same lines as yours/);
    assert.match(n, /Decision [0-9a-f]+ is OPEN for this overlap; merge waits for it\./);
  }
  assert.match(nudgeA, /lines 22–23/);
  assert.match(nudgeB, /lines 20–24/);

  // Nearby (gap ≤ 10) is a nudge too.
  assert.match(
    runInstalledHook(A, { file_path: path.join(A, 'src/engine.c'), old_string: line(A, 'src/engine.c', 30), new_string: 'x' }, 'Edit', envA),
    /next to yours/,
  );

  // 4. Non-overlapping edits stay silent.
  assert.equal(runInstalledHook(A, { file_path: path.join(A, 'src/engine.c'), old_string: line(A, 'src/engine.c', 55), new_string: 'x' }, 'Edit', envA), '');
  assert.equal(runInstalledHook(B, { file_path: path.join(B, 'src/util.py'), old_string: 'def retry_budget(attempts):', new_string: 'x' }, 'Edit', envB), '');
  assert.equal(runInstalledHook(A, { file_path: path.join(A, 'config.yaml'), content: 'x' }, 'Write', envA), '');
  assert.equal(runInstalledHook(B, { file_path: path.join(B, 'README.md'), content: '# new' }, 'Write', envB), '');
  // A reading util.py (B changed lines 5–6 there) is a heads-up, as reads precede edits (D19).
  assert.match(runInstalledHook(A, { file_path: path.join(A, 'src/util.py') }, 'Read', envA), /^Airspace: bob-codex .* is editing src\/util\.py line 6\.$/);

  // 5. Humans see it in the terminal too.
  const st = await cli(['status'], { cwd: B, env: envB });
  assert.match(st.out, /HIGH {5}src\/engine\.c {2}🤖 alice-claude \(AIR-1 "Add jitter to retry backoff"\) lines 20–24 · decision/);

  // 6. The owner decides (Phase 3 does this in Jira; the mock simulates it) → the nudge says so.
  m.decideFor(repoId, 0, 'A_FIRST');
  await cli(['radar'], { cwd: A, env: envA });
  const after = runInstalledHook(A, { file_path: path.join(A, 'src/engine.c'), old_string: line(A, 'src/engine.c', 20), new_string: 'y' }, 'Edit', envA);
  assert.match(after, /same lines as yours/);
  assert.doesNotMatch(after, /Decision .* OPEN/);
});
