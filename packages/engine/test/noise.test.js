import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_LOCKFILES, isLockfile, isWhitespaceOnly, filterNoise, globToRegExp, matchGlob } from '../src/noise.js';
import { parseDiff } from '../src/diff.js';

const hunk = (path, removed = ['a'], added = ['b']) => ({
  path, oldStart: 1, oldLen: removed.length, newStart: 1, newLen: added.length, added, removed,
});

test('DEFAULT_LOCKFILES has the required entries and is frozen', () => {
  assert.deepEqual([...DEFAULT_LOCKFILES].sort(), [
    'Cargo.lock', 'Gemfile.lock', 'Pipfile.lock', 'bun.lockb', 'composer.lock', 'flake.lock', 'go.sum',
    'npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'poetry.lock', 'uv.lock', 'yarn.lock',
  ]);
  assert.ok(Object.isFrozen(DEFAULT_LOCKFILES));
});

for (const name of DEFAULT_LOCKFILES) {
  test(`lockfile dropped: ${name} (root and nested)`, () => {
    const { kept, dropped } = filterNoise([hunk(name), hunk(`services/api/${name}`), hunk('src/app.js')]);
    assert.deepEqual(dropped.map((h) => [h.path, h.noise]), [[name, 'lockfile'], [`services/api/${name}`, 'lockfile']]);
    assert.deepEqual(kept.map((h) => h.path), ['src/app.js']);
  });
}

test('lockfile match is on exact file name only', () => {
  assert.equal(isLockfile('yarn.lock'), true);
  assert.equal(isLockfile('./a\\b\\go.sum'), true);
  assert.equal(isLockfile('yarn.lock.bak'), false);
  assert.equal(isLockfile('my-package-lock.json'), false);
  assert.equal(isLockfile('docs/Cargo.lock.md'), false);
  assert.equal(isLockfile('custom.lock', ['custom.lock']), true);
});

test('binary lockfile hunk (bun.lockb) is dropped', () => {
  const [h] = parseDiff('diff --git a/bun.lockb b/bun.lockb\nindex 1..2 100644\nBinary files a/bun.lockb and b/bun.lockb differ\n');
  assert.equal(filterNoise([h]).dropped[0].noise, 'lockfile');
});

test('custom lockfile list replaces the default', () => {
  const { kept, dropped } = filterNoise([hunk('yarn.lock'), hunk('deps.lock')], { lockfiles: ['deps.lock'] });
  assert.deepEqual(kept.map((h) => h.path), ['yarn.lock']);
  assert.deepEqual(dropped.map((h) => h.path), ['deps.lock']);
});

test('custom generated globs', () => {
  const paths = [
    'dist/app.js', 'dist/sub/deep/x.map', 'web/dist/app.js',
    'src/gen/api.pb.go', 'proto/x.pb.go',
    'assets/app.min.js', 'app.min.js',
    'src/a1.gen.ts', 'src/ab.gen.ts',
    'src/main.c',
  ];
  const { kept, dropped } = filterNoise(paths.map((p) => hunk(p)), {
    generatedGlobs: ['/dist/', '**/*.pb.go', '*.min.js', 'src/a?.gen.ts'],
  });
  assert.deepEqual(dropped.map((h) => h.path), [
    'dist/app.js', 'dist/sub/deep/x.map', 'src/gen/api.pb.go', 'proto/x.pb.go', 'assets/app.min.js', 'app.min.js', 'src/a1.gen.ts', 'src/ab.gen.ts',
  ]);
  assert.ok(dropped.every((h) => h.noise === 'generated'));
  assert.deepEqual(kept.map((h) => h.path), ['web/dist/app.js', 'src/main.c']);
});

test('glob semantics: *, ?, **, anchoring, escaping', () => {
  assert.equal(matchGlob('src/a/b.js', 'src/*.js'), false);
  assert.equal(matchGlob('src/b.js', 'src/*.js'), true);
  assert.equal(matchGlob('src/a/b.js', 'src/**/*.js'), true);
  assert.equal(matchGlob('src/b.js', 'src/**/*.js'), true);
  assert.equal(matchGlob('src/a/b/c.js', 'src/**'), true);
  assert.equal(matchGlob('lib/src/b.js', 'src/**'), false);
  assert.equal(matchGlob('x/gen/y/z.ts', '**/gen/**'), true);
  assert.equal(matchGlob('x/genx/z.ts', '**/gen/**'), false);
  assert.equal(matchGlob('a/b/c.snap', 'a/**.snap'), true);
  assert.equal(matchGlob('a.b', 'a?b'), true);
  assert.equal(matchGlob('a/b', 'a?b'), false);
  assert.equal(matchGlob('fooXjs', '*.js'), false, '. is literal');
  assert.equal(matchGlob('a+(b).js', 'a+(b).js'), true, 'regex chars escaped');
  assert.equal(matchGlob('./out/x.js', 'out/*.js'), true);
  assert.equal(matchGlob('out\\x.js', 'out/*.js'), true);
  assert.equal(matchGlob('deep/generated/x', 'generated/'), true, 'bare dir name matches at any depth');
  assert.ok(globToRegExp('*.js') instanceof RegExp);
});

test('whitespace-only hunks are flagged and dropped', () => {
  const [py] = parseDiff(readFileSync(new URL('./fixtures/diffs/python-whitespace.diff', import.meta.url), 'utf8'));
  assert.equal(isWhitespaceOnly(py), true);
  const { kept, dropped } = filterNoise([py, hunk('src/x.c')]);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].ws, true);
  assert.equal(dropped[0].noise, 'whitespace');
  assert.equal(kept[0].ws, false);
  assert.equal('ws' in py, false, 'input not mutated');
});

test('isWhitespaceOnly cases', () => {
  assert.equal(isWhitespaceOnly(hunk('f', ['  a = 1'], ['a=1'])), true);
  assert.equal(isWhitespaceOnly(hunk('f', ['a b'], ['a', 'b'])), true, 'line re-wrap');
  assert.equal(isWhitespaceOnly(hunk('f', [], ['', '   '])), true, 'blank lines added');
  assert.equal(isWhitespaceOnly(hunk('f', ['\t'], [])), true, 'blank line removed');
  assert.equal(isWhitespaceOnly(hunk('f', ['a = 1'], ['a = 2'])), false);
  assert.equal(isWhitespaceOnly(hunk('f', [], ['x'])), false);
  assert.equal(isWhitespaceOnly(hunk('f', [], [])), false, 'rename-only is not ws');
  assert.equal(isWhitespaceOnly({ path: 'f', binary: true, added: [], removed: [] }), false);
  assert.equal(isWhitespaceOnly({ path: 'f' }), false, 'missing arrays');
});

test('rename-only hunks are kept', () => {
  const [ren] = parseDiff(readFileSync(new URL('./fixtures/diffs/rename.diff', import.meta.url), 'utf8'));
  const { kept, dropped } = filterNoise([ren]);
  assert.equal(dropped.length, 0);
  assert.equal(kept[0].ws, false);
  assert.equal(kept[0].rename, true);
});

test('lockfile takes precedence over generated and whitespace', () => {
  const { dropped } = filterNoise([hunk('gen/yarn.lock', [' a'], ['a'])], { generatedGlobs: ['gen/**'] });
  assert.equal(dropped[0].noise, 'lockfile');
  assert.equal(dropped[0].ws, true);
});

test('empty input and defaults', () => {
  assert.deepEqual(filterNoise([]), { kept: [], dropped: [] });
});
