// P2.1 airspace init — config written; hooks installed idempotently; token not in repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HAS_GIT, makeOrigin, cli, tmpDir, startMock, sh, write } from './helpers.js';
import { repoIdFromUrl } from '../src/git.js';
import { mergeHookScript, mergeClaudeSettings, hookInterpreter, GIT_HOOKS, BEGIN, END, CLAUDE_MARK } from '../src/install.js';
import { readCredentials } from '../src/config.js';

const skip = !HAS_GIT && 'git not installed';
const TOKEN = 'tok-alpha-123456';

function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

test('repoIdFromUrl normalises https, ssh, scp-style and local remotes', () => {
  assert.equal(repoIdFromUrl('https://user@bitbucket.org/airspace-demo/airspace-demo.git'), 'bitbucket.org/airspace-demo/airspace-demo');
  assert.equal(repoIdFromUrl('git@github.com:Umx554/airspace.git'), 'github.com/umx554/airspace');
  assert.equal(repoIdFromUrl('ssh://git@BitBucket.org:22/ws/repo.git/'), 'bitbucket.org/ws/repo');
  // Case-insensitive slugs: every spelling of one repo gives one id (App 2 rebuilds it).
  assert.equal(repoIdFromUrl('git@bitbucket.org:WS/Repo.git'), repoIdFromUrl('https://bitbucket.org/ws/repo'));
  assert.equal(repoIdFromUrl('https://github.com/o/r'), 'github.com/o/r');
  // Local paths and file:// remotes have no stable name (init falls back to the root commit).
  assert.equal(repoIdFromUrl('/tmp/x/origin.git'), null);
  assert.equal(repoIdFromUrl('file:///tmp/x/origin.git'), null);
  assert.equal(repoIdFromUrl(null), null);
});

test('mergeHookScript puts our block right after the shebang, replaces it, refuses non-shell hooks', () => {
  const block = `${BEGIN}\nX\n${END}\n`;
  assert.equal(mergeHookScript(null, block), `#!/bin/sh\n${block}`);
  // A hook that ends in `exit 0` / `exec …` still runs our block (it comes first).
  const user = '#!/bin/sh\necho mine\nexit 0\n';
  const once = mergeHookScript(user, block);
  assert.equal(once, `#!/bin/sh\n${block}echo mine\nexit 0\n`);
  const twice = mergeHookScript(once, `${BEGIN}\nY\n${END}\n`);
  assert.equal(twice, `#!/bin/sh\n${BEGIN}\nY\n${END}\necho mine\nexit 0\n`);
  assert.equal(mergeHookScript(twice, `${BEGIN}\nY\n${END}\n`), twice);
  // An old install (block appended at the end) moves to the top.
  assert.equal(mergeHookScript(`#!/bin/bash\nexec husky\n${block}`, block), `#!/bin/bash\n${block}exec husky\n`);
  assert.equal(mergeHookScript('#!/usr/bin/env bash\nx\n', block), `#!/usr/bin/env bash\n${block}x\n`);
  assert.equal(mergeHookScript('echo no-shebang\n', block), `${block}echo no-shebang\n`);
  // Python/Node hooks are left alone: shell code there would break git push.
  assert.equal(mergeHookScript('#!/usr/bin/env python3\nprint(1)\n', block), null);
  assert.equal(mergeHookScript('#!/usr/bin/node\n', block), null);
  assert.equal(hookInterpreter('#!/usr/bin/env python3\n'), 'python3');
  assert.equal(hookInterpreter('#!/bin/sh -e\n'), 'sh');
  assert.equal(hookInterpreter('true\n'), 'sh');
});

test('mergeClaudeSettings keeps other hooks and replaces only ours', () => {
  const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo theirs' }] };
  const s1 = mergeClaudeSettings({ permissions: { allow: ['x'] }, hooks: { PreToolUse: [other] } }, 'airspace');
  assert.deepEqual(s1.permissions, { allow: ['x'] });
  assert.equal(s1.hooks.PreToolUse.length, 2);
  assert.deepEqual(s1.hooks.PreToolUse[0], other);
  assert.match(s1.hooks.PreToolUse[1].hooks[0].command, new RegExp(`hook-pre-edit # ${CLAUDE_MARK}`));
  assert.equal(s1.hooks.PreToolUse[1].matcher, 'Read|Edit|Write|MultiEdit|NotebookEdit');
  assert.match(s1.hooks.PostToolUse[0].hooks[0].command, /hook-post-edit/);
  assert.match(s1.hooks.SessionStart[0].hooks[0].command, new RegExp(`hook-session-start # ${CLAUDE_MARK}`));
  assert.equal(s1.hooks.SessionStart[0].matcher, 'startup|resume|clear|compact');
  const s2 = mergeClaudeSettings(s1, 'other-cmd');
  assert.equal(s2.hooks.PreToolUse.length, 2);
  assert.match(s2.hooks.PreToolUse[1].hooks[0].command, /^other-cmd hook-pre-edit/);
});

test('init writes .airspace.json, stores the token outside the repo, installs hooks idempotently', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone('alice', 'feat/AIR-7-retry');
  const configDir = tmpDir('airspace-cfg-');
  // A pre-existing user hook and Claude settings must survive.
  const hooksDir = path.join(repo, '.git', 'hooks');
  fs.writeFileSync(path.join(hooksDir, 'post-commit'), '#!/bin/sh\necho user-hook\n', { mode: 0o755 });
  write(repo, '.claude/settings.local.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] } }));

  const env = { AIRSPACE_CONFIG_DIR: configDir };
  const r1 = await cli(['init', '--server', url, '--token-stdin', '--generated', 'dist/**, *.min.js'], { cwd: repo, env, stdin: `${TOKEN}\n` });
  assert.equal(r1.code, 0, r1.err);
  assert.match(r1.out, /Wrote \.airspace\.json/);
  assert.match(r1.out, /Connected: radar v1/);

  const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.airspace.json'), 'utf8'));
  const repoId = `local/${sh(repo, ['rev-list', '--max-parents=0', 'HEAD']).slice(0, 12)}`;
  assert.deepEqual(cfg, { version: 1, repoId, baseBranch: 'main', generatedGlobs: ['dist/**', '*.min.js'] });

  // Token: in the credentials file (0600, outside the repo), nowhere in the repo or .git.
  const credFile = path.join(configDir, 'credentials.json');
  const creds = JSON.parse(fs.readFileSync(credFile, 'utf8'));
  assert.equal(creds.repos[repoId].token, TOKEN);
  assert.equal(creds.repos[repoId].server, url);
  assert.equal(fs.statSync(credFile).mode & 0o777, 0o600);
  assert.ok(!credFile.startsWith(repo));
  for (const f of filesUnder(repo)) {
    assert.ok(!fs.readFileSync(f).includes(TOKEN), `token leaked into ${path.relative(repo, f)}`);
  }
  assert.deepEqual(readCredentials(repoId, env), { server: url, token: TOKEN });

  // Hooks installed, user content kept.
  for (const h of GIT_HOOKS) {
    const body = fs.readFileSync(path.join(hooksDir, h), 'utf8');
    assert.ok(body.includes(BEGIN) && body.includes(`hook-git ${h}`), h);
    assert.ok(fs.statSync(path.join(hooksDir, h)).mode & 0o100, `${h} executable`);
  }
  assert.match(fs.readFileSync(path.join(hooksDir, 'post-commit'), 'utf8'), /^#!\/bin\/sh\n# >>> airspace >>>[\s\S]*# <<< airspace <<<\necho user-hook\n$/);
  assert.match(fs.readFileSync(path.join(hooksDir, 'pre-push'), 'utf8'), /hook-git pre-push "\$@" < "\$__airspace_in" \|\| true/);
  // Hooks call the per-repo wrapper (survives a Node upgrade), never a bare versioned node path.
  // git reports the real path; on macOS os.tmpdir() is under the /var -> /private/var symlink.
  const wrapper = path.join(fs.realpathSync(repo), '.git', 'airspace', 'bin', 'airspace');
  assert.ok(fs.statSync(wrapper).mode & 0o100);
  assert.ok(fs.readFileSync(path.join(hooksDir, 'pre-push'), 'utf8').includes(`'${wrapper}' hook-git pre-push`));
  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude/settings.local.json'), 'utf8'));
  assert.equal(settings.hooks.Stop[0].hooks[0].command, 'echo stop');
  assert.equal(settings.hooks.PreToolUse.length, 1);
  // settings.local.json holds machine paths: excluded from git locally.
  assert.equal(sh(repo, ['status', '--porcelain', '--', '.claude']), '');

  // Idempotent: same files byte for byte on a second run.
  const snapshot = () =>
    Object.fromEntries([...GIT_HOOKS.map((h) => path.join(hooksDir, h)), wrapper, path.join(repo, '.claude/settings.local.json'), path.join(repo, '.airspace.json'), path.join(repo, '.git/info/exclude')].map((f) => [f, fs.readFileSync(f, 'utf8')]));
  const before = snapshot();
  const r2 = await cli(['init'], { cwd: repo, env });
  assert.equal(r2.code, 0, r2.err);
  assert.match(r2.out, /Kept \.airspace\.json/);
  assert.match(r2.out, /Git hooks: already installed/);
  assert.match(r2.out, /Claude Code hooks: already installed/);
  assert.deepEqual(snapshot(), before);
});

test('init without a server works offline and says what to do next; bad tokens are refused', { skip }, async () => {
  const o = makeOrigin();
  const repo = o.clone('bob');
  const configDir = tmpDir('airspace-cfg-');
  const r = await cli(['init', '--no-claude', '--repo-id', 'bitbucket.org/ws/repo', '--base', 'develop'], { cwd: repo, env: { AIRSPACE_CONFIG_DIR: configDir } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Next: airspace init --server/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, '.airspace.json'), 'utf8')).baseBranch, 'develop');
  assert.ok(!fs.existsSync(path.join(configDir, 'credentials.json')));
  const bad = await cli(['init', '--token-stdin'], { cwd: repo, env: { AIRSPACE_CONFIG_DIR: configDir }, stdin: 'has spaces in it' });
  assert.equal(bad.code, 64);
  // Tokens never go on the command line (shell history, ps).
  const argv = await cli(['init', '--token', 'tok-on-argv-123'], { cwd: repo, env: { AIRSPACE_CONFIG_DIR: configDir } });
  assert.equal(argv.code, 64);
  assert.match(argv.err, /--token-stdin/);
  assert.ok(!fs.existsSync(path.join(configDir, 'credentials.json')));
  const outside = await cli(['init'], { cwd: tmpDir() });
  assert.equal(outside.code, 64);
  assert.match(outside.err, /Not inside a git repository/);
});

test('init respects core.hooksPath; never writes machine paths into committed hook dirs', { skip }, async () => {
  const o = makeOrigin();
  const repo = o.clone('carol');
  const outside = tmpDir('airspace-hooks-');
  sh(repo, ['config', 'core.hooksPath', outside]);
  const r = await cli(['init', '--no-claude'], { cwd: repo, env: { AIRSPACE_CONFIG_DIR: tmpDir() } });
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.readFileSync(path.join(outside, 'pre-push'), 'utf8').includes(BEGIN));
  // An in-tree hooks dir (.githooks, .husky) is shared through git: leave it, say what to add.
  sh(repo, ['config', 'core.hooksPath', '.githooks']);
  const r2 = await cli(['init', '--no-claude'], { cwd: repo, env: { AIRSPACE_CONFIG_DIR: tmpDir() } });
  assert.equal(r2.code, 0, r2.err);
  assert.ok(!fs.existsSync(path.join(repo, '.githooks')));
  assert.match(r2.err, /did not touch the pre-push hook \(hooks directory is in the work tree \(committed\)\)/);
  assert.match(r2.err, /git rev-parse --git-common-dir\)\/airspace\/bin\/airspace"; \[ -x "\$w" \] && "\$w" hook-git post-commit/);
  assert.ok(!r2.err.includes(repo), 'the suggested line holds no machine path');
});

test('the line init suggests for a committed hooks dir works when pasted (real push)', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const repo = o.clone('hugo', 'feat/AIR-5-husky');
  sh(repo, ['config', 'core.hooksPath', '.githooks']);
  const env = { AIRSPACE_CONFIG_DIR: tmpDir(), AIRSPACE_KIND: 'agent' };
  const r = await cli(['init', '--server', url, '--token-stdin', '--no-claude', '--repo-id', 'local/origin'], { cwd: repo, env, stdin: 'tok-alpha-123456' });
  assert.equal(r.code, 0, r.err);
  const line = r.err.match(/add this line to \S+pre-push:\n {4}(.+)/)[1];
  fs.mkdirSync(path.join(repo, '.githooks'));
  fs.writeFileSync(path.join(repo, '.githooks', 'pre-push'), `#!/bin/sh\n${line}\n`, { mode: 0o755 });
  const sha = sh(repo, ['rev-parse', 'HEAD']);
  const { execFile } = await import('node:child_process');
  await new Promise((res, rej) =>
    execFile('git', ['push', '-q', 'origin', 'HEAD'], { cwd: repo, env: { ...process.env, ...env, GIT_CONFIG_NOSYSTEM: '1' } }, (e, _o, err) => (e ? rej(new Error(err)) : res())),
  );
  assert.ok(m.requests.some((q) => q.route === '/ingest' && JSON.parse(q.body).session.headSha === sha && !JSON.parse(q.body).session.dirty), 'clean sync of the pushed sha');
});

test('init leaves a Python hook alone (git push keeps working) and warns', { skip }, async () => {
  const o = makeOrigin();
  const repo = o.clone('dave');
  const hook = path.join(repo, '.git', 'hooks', 'pre-push');
  const py = '#!/usr/bin/env python3\nimport sys\nsys.exit(0)\n';
  fs.writeFileSync(hook, py, { mode: 0o755 });
  const r = await cli(['init', '--no-claude'], { cwd: repo, env: { AIRSPACE_CONFIG_DIR: tmpDir() } });
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(hook, 'utf8'), py);
  assert.match(r.err, /did not touch the pre-push hook \(existing pre-push hook is a python3 script\)/);
  assert.match(r.out, /installed post-commit, post-checkout, post-merge, post-rewrite/);
});
