import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseDiff, unquotePath } from '../src/diff.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/diffs/${name}.diff`, import.meta.url), 'utf8');

test('add-only: insertion after a base line', () => {
  const hunks = parseDiff(fixture('add-only'));
  assert.deepEqual(hunks, [
    { path: 'add/a.txt', oldStart: 5, oldLen: 0, newStart: 6, newLen: 2, added: ['inserted A', 'inserted B'], removed: [] },
  ]);
});

test('delete-only', () => {
  const hunks = parseDiff(fixture('delete-only'));
  assert.deepEqual(hunks, [
    { path: 'del/a.txt', oldStart: 7, oldLen: 3, newStart: 6, newLen: 0, added: [], removed: ['line 7', 'line 8', 'line 9'] },
  ]);
});

test('multi-hunk: one-line counts default to 1, order preserved', () => {
  const hunks = parseDiff(fixture('multi-hunk'));
  assert.equal(hunks.length, 4);
  assert.deepEqual(
    hunks.map((h) => [h.oldStart, h.oldLen, h.newStart, h.newLen]),
    [[2, 1, 2, 1], [10, 1, 9, 0], [15, 0, 15, 1], [19, 2, 19, 2]],
  );
  assert.deepEqual(hunks[0].removed, ['line 2']);
  assert.deepEqual(hunks[0].added, ['changed 2']);
  assert.deepEqual(hunks[3].added, ['LINE 19', 'LINE 20']);
  assert.ok(hunks.every((h) => h.path === 'multi/a.txt' && !('rename' in h) && !('oldPath' in h)));
});

test('rename-only: one zero-length hunk with rename and oldPath', () => {
  assert.deepEqual(parseDiff(fixture('rename')), [
    { path: 'ren/new_name.c', oldPath: 'ren/old_name.c', oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: [], removed: [], rename: true },
  ]);
});

test('rename with modification: hunks carry oldPath and rename', () => {
  assert.deepEqual(parseDiff(fixture('rename-modify')), [
    { path: 'renmod/moved/new_name.c', oldPath: 'renmod/old_name.c', oldStart: 3, oldLen: 1, newStart: 3, newLen: 1, added: ['edited 3'], removed: ['rename me 3'], rename: true },
  ]);
});

test('binary: one binary hunk, no line data', () => {
  assert.deepEqual(parseDiff(fixture('binary')), [
    { path: 'bin/img.png', oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: [], removed: [], binary: true },
  ]);
});

test('binary patch (--binary) is also one binary hunk and its payload is ignored', () => {
  const hunks = parseDiff(fixture('binary-patch'));
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0].binary, true);
  assert.equal(hunks[0].path, 'img.png');
});

test('CRLF file content: carriage returns stripped from lines', () => {
  assert.deepEqual(parseDiff(fixture('crlf')), [
    { path: 'crlf/crlf.txt', oldStart: 2, oldLen: 1, newStart: 2, newLen: 1, added: ['TWO'], removed: ['two'] },
  ]);
});

test('CRLF diff text parses the same as LF', () => {
  for (const name of ['multi-hunk', 'rename-modify', 'no-newline-eof', 'quoted-paths', 'new-and-deleted']) {
    const lf = fixture(name);
    assert.deepEqual(parseDiff(lf.replace(/\r?\n/g, '\r\n')), parseDiff(lf), name);
  }
});

test('no newline at end of file markers are skipped', () => {
  assert.deepEqual(parseDiff(fixture('no-newline-eof')), [
    { path: 'noeol/noeol.txt', oldStart: 2, oldLen: 1, newStart: 2, newLen: 2, added: ['beta', 'gamma'], removed: ['beta'] },
  ]);
});

test('new and deleted files (/dev/null)', () => {
  assert.deepEqual(parseDiff(fixture('new-and-deleted')), [
    { path: 'newdel/dead.txt', oldStart: 1, oldLen: 2, newStart: 0, newLen: 0, added: [], removed: ['gone', 'bye'] },
    { path: 'newdel/fresh.txt', oldStart: 0, oldLen: 0, newStart: 1, newLen: 2, added: ['brand', 'new'], removed: [] },
  ]);
});

test('quoted paths: spaces (trailing tab), escapes and UTF-8 octal', () => {
  const hunks = parseDiff(fixture('quoted-paths'));
  assert.deepEqual(hunks.map((h) => h.path), ['quoted/sp ace.txt', 'quoted/tab\t"q".txt', 'quoted/ünï.txt']);
  assert.deepEqual(hunks.map((h) => h.added), [['x2'], ['z2'], ['y2']]);
});

test('content lines that look like ---/+++ headers are read as content', () => {
  assert.deepEqual(parseDiff(fixture('dash-lines')), [
    { path: 'dashes/q.sql', oldStart: 2, oldLen: 2, newStart: 2, newLen: 2, added: ['++ plus', '+++ triple plus'], removed: ['-- sql comment', '--- triple'] },
  ]);
});

test('whitespace in content is preserved verbatim', () => {
  const [h] = parseDiff(fixture('python-whitespace'));
  assert.deepEqual(h.removed, ['    for i in range(n):', '        call()']);
  assert.deepEqual(h.added, ['\tfor i in range(n):', '        call( )']);
});

test('multiple files in one diff keep input order', () => {
  const text = ['add-only', 'binary', 'rename', 'delete-only'].map(fixture).join('');
  assert.deepEqual(parseDiff(text).map((h) => h.path), ['add/a.txt', 'bin/img.png', 'ren/new_name.c', 'del/a.txt']);
});

test('empty or non-string input yields no hunks', () => {
  assert.deepEqual(parseDiff(''), []);
  assert.deepEqual(parseDiff(undefined), []);
  assert.deepEqual(parseDiff('commit abc\nAuthor: x\n\n    message\n'), []);
});

test('mode-only change yields no hunks', () => {
  const text = 'diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n';
  assert.deepEqual(parseDiff(text), []);
});

test('git log -p preamble is ignored', () => {
  const text = `commit 0123456789\nAuthor: A <a@b>\nDate: now\n\n    msg\n\n${fixture('add-only')}`;
  assert.equal(parseDiff(text).length, 1);
});

test('plain unified diff without diff --git header', () => {
  const text = [
    '--- a/x.txt\t2026-01-01',
    '+++ b/x.txt\t2026-01-02',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '--- a/y.txt',
    '+++ b/y.txt',
    '@@ -3,0 +4 @@',
    '+c',
    '',
  ].join('\n');
  assert.deepEqual(parseDiff(text), [
    { path: 'x.txt', oldStart: 1, oldLen: 1, newStart: 1, newLen: 1, added: ['b'], removed: ['a'] },
    { path: 'y.txt', oldStart: 3, oldLen: 0, newStart: 4, newLen: 1, added: ['c'], removed: [] },
  ]);
});

test('context lines (unified > 0) are skipped but counted', () => {
  const text = [
    'diff --git a/f b/f',
    '--- a/f',
    '+++ b/f',
    '@@ -1,4 +1,4 @@',
    ' one',
    '-two',
    '+TWO',
    '',
    ' four',
  ].join('\n');
  assert.deepEqual(parseDiff(text), [
    { path: 'f', oldStart: 1, oldLen: 4, newStart: 1, newLen: 4, added: ['TWO'], removed: ['two'] },
  ]);
});

test('truncated hunk keeps the lines it has and the next file still parses', () => {
  const text = [
    'diff --git a/f b/f',
    '--- a/f',
    '+++ b/f',
    '@@ -1,3 +1,0 @@',
    '-one',
    fixture('add-only').trimEnd(),
  ].join('\n');
  const hunks = parseDiff(text);
  assert.deepEqual(hunks[0].removed, ['one']);
  assert.equal(hunks[1].path, 'add/a.txt');
});

test('malformed @@ line is ignored', () => {
  const text = 'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ nonsense @@\n';
  assert.deepEqual(parseDiff(text), []);
});

test('rename of a path containing " b/" and quoted rename targets', () => {
  const text = [
    'diff --git a/x b/y.txt "b/\\303\\274.txt"',
    'similarity index 100%',
    'rename from x b/y.txt',
    'rename to "\\303\\274.txt"',
    '',
  ].join('\n');
  assert.deepEqual(parseDiff(text), [
    { path: 'ü.txt', oldPath: 'x b/y.txt', oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: [], removed: [], rename: true },
  ]);
});

test('header-only paths: unrenamed path containing " b/" splits correctly', () => {
  const text = 'diff --git a/d b/e.bin b/d b/e.bin\nindex 1..2 100644\nBinary files a/d b/e.bin and b/d b/e.bin differ\n';
  assert.equal(parseDiff(text)[0].path, 'd b/e.bin');
});

test('header paths: quoted first, plain second / no b/ prefix', () => {
  const t1 = 'diff --git "a/\\303\\274" b/plain\nindex 1..2\nBinary files differ\n';
  assert.equal(parseDiff(t1)[0].path, 'plain');
  const t2 = 'diff --git foo bar\nBinary files differ\n';
  assert.equal(parseDiff(t2)[0].path, 'foo bar');
});

test('quoted ---/+++ header paths override diff --git paths', () => {
  const text = [
    'diff --git "a/\\303\\274" "b/\\303\\274"',
    '--- "a/\\303\\274"',
    '+++ "b/\\303\\274"',
    '@@ -1 +1 @@',
    '-a',
    '+b',
  ].join('\n');
  assert.equal(parseDiff(text)[0].path, 'ü');
});

test('unquotePath handles C escapes, bare backslash and non-ASCII', () => {
  assert.equal(unquotePath('plain'), 'plain');
  assert.equal(unquotePath('"'), '"');
  assert.equal(unquotePath('"a\\tb\\nc\\\\d\\"e"'), 'a\tb\nc\\d"e');
  assert.equal(unquotePath('"\\a\\b\\f\\r\\v"'), '\x07\b\f\r\v');
  assert.equal(unquotePath('"\\303\\251"'), 'é');
  assert.equal(unquotePath('"x\\qy"'), 'x\\qy');
  assert.equal(unquotePath('"😀 ü"'), '😀 ü');
});

test('unterminated quoted path does not throw', () => {
  const text = 'diff --git "a/broken b/broken\nBinary files differ\n';
  assert.equal(parseDiff(text).length, 1);
});
