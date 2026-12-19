import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, issueNumber, parseSince, parseRemote, detectTool, isPermanentGhError, formatHandoff, stripGhNoise } from '../../scripts/lib/agent.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('stripGhNoise drops version-manager lines a gh wrapper prints before the output', () => {
  assert.equal(stripGhNoise('mise ~/.config/mise/config.toml tools: gh@2.106.1\nL0adn9\n'), 'L0adn9\n');
  assert.equal(stripGhNoise('mise: x\nmise y\n[{"a":1}]'), '[{"a":1}]');
  assert.equal(stripGhNoise('{"login":"mise"}'), '{"login":"mise"}');
  assert.equal(stripGhNoise('miser\n'), 'miser\n');
  assert.equal(stripGhNoise(''), '');
});

test('parseArgs: positionals, value flags, boolean flags, --x=y, --', () => {
  const { pos, f } = parseArgs(['12', 'do the thing', '--force', 'gone', '--branch', '--if-older-than=600', '--', '--literal']);
  assert.deepEqual(pos, ['12', 'do the thing', '--literal']);
  assert.deepEqual(f, { force: 'gone', branch: true, ifOlderThan: '600' });
});

test('issueNumber accepts 12, #12, issue and PR URLs', () => {
  assert.equal(issueNumber('12'), 12);
  assert.equal(issueNumber('#12'), 12);
  assert.equal(issueNumber('https://github.com/o/r/issues/7'), 7);
  assert.equal(issueNumber('https://github.com/o/r/pull/8/'), 8);
  assert.equal(issueNumber('abc'), null);
});

test('parseSince: relative and absolute', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  assert.equal(parseSince('2h', now), '2026-12-16T10:00:00Z');
  assert.equal(parseSince('1d', now), '2026-12-15T12:00:00Z');
  assert.equal(parseSince('2026-12-16T09:30:00.123Z'), '2026-12-16T09:30:00Z');
  assert.equal(parseSince('nope'), null);
});

test('parseRemote handles https and ssh', () => {
  assert.equal(parseRemote('https://github.com/Umx554/airspace.git'), 'Umx554/airspace');
  assert.equal(parseRemote('git@github.com:Umx554/airspace.git\n'), 'Umx554/airspace');
  assert.equal(parseRemote('https://github.com/Umx554/airspace'), 'Umx554/airspace');
  assert.equal(parseRemote('https://gitlab.com/x/y'), null);
});

test('detectTool', () => {
  assert.equal(detectTool({ AGENT_TOOL: 'zed' }), 'zed');
  assert.equal(detectTool({ CLAUDECODE: '1' }), 'claude');
  assert.equal(detectTool({ CURSOR_TRACE_ID: 'x' }), 'cursor');
  assert.equal(detectTool({ CODEX_SANDBOX: 'seatbelt' }), 'codex');
  assert.equal(detectTool({}), 'agent');
});

test('isPermanentGhError: 404/422 permanent, network/5xx/rate-limit transient', () => {
  assert.ok(isPermanentGhError('HTTP 404: Not Found'));
  assert.ok(isPermanentGhError("GraphQL: Could not resolve to an Issue with the number of 999."));
  assert.ok(!isPermanentGhError('error connecting to api.github.com'));
  assert.ok(!isPermanentGhError('HTTP 502: Bad Gateway'));
  assert.ok(!isPermanentGhError('HTTP 403: API rate limit exceeded'));
  assert.ok(!isPermanentGhError(''));
});

test('formatHandoff contains the structured sections', () => {
  const s = formatHandoff({
    me: 'a-claude', host: 'box', n: 12, state: 'parser half done', done: 'adds; deletes', remaining: 'renames', test: 'npm test',
    files: ['packages/engine/src/diff.js'], facts: { branch: 'p1.1-diff', sha: 'abc1234', pushed: false, dirty: true }, to: 'b-cursor',
  });
  for (const re of [/Handoff of #12 by a-claude on box → @agent:b-cursor/, /\*\*Done:\*\*\n- adds\n- deletes/, /\*\*Remaining:\*\*\n- renames/, /Files touched \(1\):\*\* `packages\/engine\/src\/diff\.js`/, /NOT pushed/, /git switch p1\.1-diff/]) assert.match(s, re);
});

test('scripts/agent help works without Node-side setup; hook commands always exit 0', () => {
  const help = spawnSync('bash', [join(root, 'scripts', 'agent'), 'help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /claim <n> "plan"/);
  // A hook run outside any git repo / without network must still exit 0.
  const hook = spawnSync('bash', [join(root, 'scripts', 'agent'), 'inbox', '--if-older-than', '0'], { encoding: 'utf8', cwd: '/', env: { ...process.env, GH_TOKEN: '', AGENT_REPO: '' } });
  assert.equal(hook.status, 0);
  const unknown = spawnSync('bash', [join(root, 'scripts', 'agent'), 'frobnicate'], { encoding: 'utf8' });
  assert.equal(unknown.status, 64);
});
