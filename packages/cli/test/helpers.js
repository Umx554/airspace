// Test helpers: temp git repos (bare origin + clones), in-process CLI runs, mock server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../src/index.js';
import { createMockServer } from '../dev/mock-server.js';

export const HAS_GIT = spawnSync('git', ['--version']).status === 0;

export function tmpDir(prefix = 'airspace-cli-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

export function sh(cwd, args, { input } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input, env: { ...process.env, ...GIT_ENV } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** 60 numbered C lines with unique, greppable content (for the privacy audit). */
export function engineC(n = 60) {
  const out = [];
  for (let i = 1; i <= n; i++) out.push(`int line_${i}_secret_${(i * 7919).toString(36)} = ${i};`);
  return out.join('\n') + '\n';
}

export const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

export const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** Replace 1-based lines lo..hi of a file with `lines`. */
export function editLines(root, rel, lo, hi, lines) {
  const cur = read(root, rel).split('\n');
  cur.splice(lo - 1, hi - lo + 1, ...lines);
  write(root, rel, cur.join('\n'));
}

/**
 * origin (bare) with main: src/engine.c, src/util.py, config.yaml, package-lock.json;
 * returns a factory for clones.
 */
export function makeOrigin() {
  const dir = tmpDir();
  const origin = path.join(dir, 'origin.git');
  sh(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
  const seed = path.join(dir, 'seed');
  sh(dir, ['clone', '-q', origin, seed]);
  sh(seed, ['checkout', '-q', '-b', 'main']);
  write(seed, 'src/engine.c', engineC());
  write(seed, 'src/util.py', 'def retry_budget(attempts):\n    return attempts * 2\n\n\ndef unrelated():\n    return 1\n');
  write(seed, 'config.yaml', 'retry:\n  attempts: 3\n  backoff_ms: 200\n');
  write(seed, 'package-lock.json', '{\n  "lockfileVersion": 3\n}\n');
  sh(seed, ['add', '-A']);
  sh(seed, ['commit', '-q', '-m', 'seed']);
  sh(seed, ['push', '-q', 'origin', 'main']);
  sh(origin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  return {
    dir,
    origin,
    clone(name, branch) {
      const p = path.join(dir, name);
      sh(dir, ['clone', '-q', origin, p]);
      sh(p, ['config', 'user.name', name]);
      sh(p, ['config', 'user.email', `${name}@example.invalid`]);
      if (branch) sh(p, ['checkout', '-q', '-b', branch]);
      return p;
    },
  };
}

/** Run the CLI in-process. Returns {code, out, err}. */
export async function cli(argv, { cwd, env = {}, stdin = '' } = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, {
    cwd,
    env: { ...cleanEnv(), ...env },
    stdin,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** process.env without anything that would make a test depend on the developer's machine. */
export function cleanEnv() {
  const e = { ...process.env, ...GIT_ENV };
  for (const k of Object.keys(e)) {
    if (k.startsWith('AIRSPACE_') || k === 'CLAUDECODE' || k === 'CLAUDE_CODE_ENTRYPOINT' || k.startsWith('CURSOR_') || k.startsWith('CODEX_') || k === 'AGENT_NAME') delete e[k];
  }
  return e;
}

export async function startMock(opts = {}) {
  const m = createMockServer({ tokens: ['tok-alpha-123456', 'tok-bravo-123456'], salt: 'test-salt', ...opts });
  const url = await m.listen();
  return { m, url };
}

/** Requests of one route (bodies parsed). */
export const reqs = (m, route) => m.requests.filter((r) => r.route === route).map((r) => ({ ...r, json: r.body ? JSON.parse(r.body) : null }));

/** Init a clone against the mock server without git/Claude hooks (tests drive sync directly). */
export async function initClone(cwd, { url, token = 'tok-alpha-123456', configDir, extra = [] }) {
  // A file remote has no stable name (repo id = local/<root commit>); tests pin a readable one.
  const id = extra.includes('--repo-id') ? [] : ['--repo-id', 'local/origin'];
  return cli(['init', '--server', url, '--token-stdin', '--no-git-hooks', '--no-claude', ...id, ...extra], {
    cwd,
    env: { AIRSPACE_CONFIG_DIR: configDir },
    stdin: token,
  });
}
