// skill/SKILL.md must stay true: valid frontmatter, small, the tool names App 1 exposes,
// the CLI commands that exist, and a git one-liner that really yields the old-side ranges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseDiff } from '../../packages/engine/src/index.js';

const ROOT = path.join(import.meta.dirname, '..', '..');
const SKILL = fs.readFileSync(path.join(ROOT, 'skill', 'SKILL.md'), 'utf8');
const HAS_GIT = spawnSync('git', ['--version']).status === 0;

test('frontmatter: name and a description that says when to use it', () => {
  const m = SKILL.match(/^---\nname: ([a-z0-9-]+)\ndescription: (.+)\n---\n/);
  assert.ok(m, 'frontmatter with name + description');
  assert.equal(m[1], 'airspace');
  assert.ok(m[2].length >= 100 && m[2].length <= 1024, `description length ${m[2].length}`);
  assert.match(m[2], /Use (at|when)/);
});

test('small enough to load into every agent session (≤ ~2000 tokens)', () => {
  assert.ok(SKILL.length / 4 <= 2000, `${Math.round(SKILL.length / 4)} tokens`);
});

test('names exactly the MCP tools ARCHITECTURE §9.2 defines', () => {
  const arch = fs.readFileSync(path.join(ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
  const defined = new Set([...arch.matchAll(/^\| `(airspace-[a-z]+)` \|/gm)].map((m) => m[1]));
  const used = new Set([...SKILL.matchAll(/`(airspace-[a-z]+)`/g)].map((m) => m[1]));
  assert.deepEqual([...defined].sort(), ['airspace-brief', 'airspace-check', 'airspace-clearance', 'airspace-declare', 'airspace-report']);
  assert.deepEqual([...used].filter((t) => !defined.has(t)), [], 'no made-up tools');
  for (const t of defined) assert.ok(used.has(t), `${t} is explained`);
});

test('every `airspace <command>` it tells agents to run exists in the CLI', async (t) => {
  const { USAGE } = await import('../../packages/cli/src/index.js');
  if (!USAGE) return t.skip('CLI commands not on this branch yet (Phase 2, PR #58)');
  const commands = new Set([...USAGE.matchAll(/^\s+airspace ([a-z-]+)/gm)].map((m) => m[1]));
  const used = [...SKILL.matchAll(/`airspace ([a-z-]+)/g)].map((m) => m[1]);
  assert.ok(used.length >= 4);
  for (const c of used) assert.ok(commands.has(c), `airspace ${c} exists`);
});

test('the documented git one-liner + conversion rule give the engine\'s old-side ranges', { skip: !HAS_GIT && 'git not installed' }, () => {
  const cmd = SKILL.match(/^\s+`(git diff -U0 [^`]+)`$/m)?.[1];
  assert.ok(cmd, 'one-liner found');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airspace-skill-'));
  const git = (cwd, ...a) => {
    const r = spawnSync('git', a, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const origin = path.join(tmp, 'origin.git');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  const repo = path.join(tmp, 'w');
  git(tmp, 'clone', '-q', origin, repo);
  const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'net.c'), lines(60, (i) => `int n${i};`));
  fs.writeFileSync(path.join(repo, 'old.c'), lines(5, (i) => `int o${i};`));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  git(repo, 'switch', '-qc', 'feat/AIR-1-x');
  const net = fs.readFileSync(path.join(repo, 'src', 'net.c'), 'utf8').split('\n');
  net.splice(39, 3, 'int a;', 'int b;', 'int c;', 'int d;', 'int e;'); // replace 40-42 by 5 lines
  net.splice(12, 0, 'int i1;', 'int i2;'); // insert after line 12
  net[4] = 'int changed5;'; // a one-line change: git prints @@ -5 +5 @@ (no length)
  fs.writeFileSync(path.join(repo, 'src', 'net.c'), net.join('\n'));
  fs.writeFileSync(path.join(repo, 'new.c'), 'int fresh;\n');
  fs.rmSync(path.join(repo, 'old.c'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'work');
  git(repo, 'fetch', '-q', 'origin');

  const sh = spawnSync('sh', ['-c', cmd], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(sh.status, 0, sh.stderr);
  // The rule as SKILL.md states it: the path after "--- a/" (after "+++ b/" for a new
  // file), and "-start,len" from each @@ line.
  const out = [];
  let file = null;
  for (const l of sh.stdout.split('\n')) {
    const minus = l.match(/^--- (?:a\/(.+)|\/dev\/null)$/);
    if (minus) file = minus[1] ?? null;
    const plus = l.match(/^\+\+\+ b\/(.+)$/);
    if (plus && file === null) file = plus[1];
    const h = l.match(/^@@ -(\d+)(?:,(\d+))? /);
    if (h && file) out.push(`${file}:${h[1]}-${h[2] ?? 1}`);
  }
  const mb = git(repo, 'merge-base', 'HEAD', 'origin/main').trim();
  const expected = parseDiff(git(repo, 'diff', '-U0', '--no-color', mb)).map((h) => `${h.oldPath ?? h.path}:${h.oldStart}-${h.oldLen}`);
  assert.deepEqual(out, expected);
  assert.deepEqual(out.sort(), ['new.c:0-0', 'old.c:1-5', 'src/net.c:12-0', 'src/net.c:40-3', 'src/net.c:5-1']);
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Tool → input names from apps/jira/manifest.yml (`action:` entries), read by indentation. */
function manifestInputs(text) {
  const tools = {};
  let tool = null;
  let inInputs = false;
  for (const line of text.split('\n')) {
    const k = line.match(/^ {4}- key: (airspace-[a-z]+)$/);
    if (k) {
      tool = k[1];
      tools[tool] = new Set();
      inInputs = false;
      continue;
    }
    if (!tool) continue;
    if (/^ {6}inputs:\s*$/.test(line)) inInputs = true;
    else if (/^ {0,6}\S/.test(line)) inInputs = /^ {8}/.test(line) && inInputs;
    const input = inInputs && line.match(/^ {8}([A-Za-z]+):\s*$/);
    if (input) tools[tool].add(input[1]);
  }
  return tools;
}

test('every input the skill names for a tool exists in the App 1 manifest', (t) => {
  const file = path.join(ROOT, 'apps', 'jira', 'manifest.yml');
  const tools = fs.existsSync(file) ? manifestInputs(fs.readFileSync(file, 'utf8')) : {};
  if (!tools['airspace-report']) return t.skip('MCP tools not in the manifest on this branch yet (P4.1, PR #64)');
  const mcp = SKILL.slice(SKILL.indexOf('## MCP path'), SKILL.indexOf('## Acting on signals'));
  const named = [...mcp.matchAll(/`(airspace-[a-z]+)` with ((?:`[A-Za-z]+`(?:, | and )?)+)/g)];
  assert.ok(named.length >= 5, 'each step names its inputs');
  for (const [, tool, list] of named) {
    for (const [, input] of list.matchAll(/`([A-Za-z]+)`/g)) assert.ok(tools[tool]?.has(input), `${tool} takes ${input}`);
  }
  for (const tool of ['airspace-brief', 'airspace-check', 'airspace-clearance', 'airspace-report']) assert.ok(tools[tool].has('branch'), `${tool} takes branch`);
  assert.ok(tools['airspace-report'].has('dirty') && tools['airspace-report'].has('intent'));
});
