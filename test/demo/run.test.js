// demo/run.sh --local end to end (P7.4): the two-agent demo used for the video must stay
// reproducible. Runs offline against demo/mock.js; ~10 s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const hasGit = spawnSync('git', ['--version']).status === 0;
const hasBash = spawnSync('bash', ['--version']).status === 0;

test('demo/run.sh --local runs the whole two-agent story and ends CLEARED', { skip: !(hasGit && hasBash) && 'needs git and bash', timeout: 120_000 }, () => {
  const r = spawnSync('bash', [path.join(root, 'demo', 'run.sh'), '--local'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, DEMO_PAUSE: '0', NO_COLOR: '1' },
    timeout: 110_000,
  });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out.slice(-4000));
  // The story, in order: HIGH overlap → OPEN decision → nudge → decided → CLEARED / BLOCKED (ORDER) → CLEARED.
  const marks = [
    /HIGH {5}src\/http\/retry\.js/,
    /decision [0-9a-f]{12} is OPEN/,
    /Airspace: bob-codex \(AIR-102: "Cap retry backoff at 5 s"\) is editing src\/http\/retry\.js/,
    /→ DECIDED/,
    /CLEARED · feat\/AIR-102-cap/,
    /BLOCKED \(merge blocked\) · feat\/AIR-101-jitter[^\n]*\n\s+- ORDER:/,
    /CLEARED · feat\/AIR-101-jitter/,
  ];
  let at = 0;
  for (const m of marks) {
    const hit = m.exec(out.slice(at));
    assert.ok(hit, `missing (in order): ${m}\n${out.slice(-4000)}`);
    at += hit.index + hit[0].length;
  }
  const lines = out.trimEnd().split('\n');
  assert.match(lines[lines.length - 1], /Done: CLEARED/);
  assert.doesNotMatch(out, /FAIL:/);
});
