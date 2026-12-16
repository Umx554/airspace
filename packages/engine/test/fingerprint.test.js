import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fingerprint, locate, attachFingerprints, normaliseLine } from '../src/fingerprint.js';
import { parseDiff } from '../src/diff.js';

const base = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
const shift = (lines, n) => [...Array.from({ length: n }, (_, i) => `header ${i}`), ...lines];

test('fingerprint is 16 hex chars and deterministic', () => {
  const fp = fingerprint(base, 10, 2);
  assert.match(fp, /^[0-9a-f]{16}$/);
  assert.equal(fingerprint(base, 10, 2), fp);
});

test('same region with shifted lines matches', () => {
  const shifted = shift(base, 7);
  assert.equal(fingerprint(shifted, 17, 2), fingerprint(base, 10, 2));
  assert.equal(fingerprint(shifted, 17, 0), fingerprint(base, 10, 0));
});

test('different region does not match', () => {
  assert.notEqual(fingerprint(base, 11, 2), fingerprint(base, 10, 2));
  assert.notEqual(fingerprint(base, 20, 2), fingerprint(base, 10, 2));
});

test('insertion and modification at the same spot differ; length matters', () => {
  assert.notEqual(fingerprint(base, 10, 0), fingerprint(base, 10, 1));
  assert.notEqual(fingerprint(base, 10, 1), fingerprint(base, 10, 2));
});

test('whitespace-insensitive (indentation, tabs, internal runs, trailing)', () => {
  const noisy = base.map((l) => `\t  ${l.replace(' ', '   \t ')}  \r`);
  assert.equal(fingerprint(noisy, 10, 2), fingerprint(base, 10, 2));
  assert.equal(normaliseLine('  a \t b  '), 'a b');
});

test('a change in context lines changes the fingerprint; outside context does not', () => {
  const ctx = [...base];
  ctx[8] = 'edited'; // line 9: directly above region 10..11
  assert.notEqual(fingerprint(ctx, 10, 2), fingerprint(base, 10, 2));
  const far = [...base];
  far[30] = 'edited';
  assert.equal(fingerprint(far, 10, 2), fingerprint(base, 10, 2));
});

test('context option widens the window', () => {
  const far = [...base];
  far[4] = 'edited'; // line 5: 5 lines above line 10
  assert.equal(fingerprint(far, 10, 1), fingerprint(base, 10, 1));
  assert.notEqual(fingerprint(far, 10, 1, { context: 5 }), fingerprint(base, 10, 1, { context: 5 }));
});

test('regions at file start/end and empty files are handled', () => {
  assert.match(fingerprint(base, 1, 1), /^[0-9a-f]{16}$/);
  assert.match(fingerprint(base, 0, 0), /^[0-9a-f]{16}$/);
  assert.match(fingerprint(base, 40, 1), /^[0-9a-f]{16}$/);
  assert.match(fingerprint(base, 40, 0), /^[0-9a-f]{16}$/);
  assert.match(fingerprint([], 0, 0), /^[0-9a-f]{16}$/);
  assert.notEqual(fingerprint(base, 0, 0), fingerprint(base, 40, 0));
});

test('locate maps a region to its oldStart in a shifted base', () => {
  const shifted = shift(base, 7);
  for (const [s, len] of [[10, 2], [10, 0], [4, 1], [40, 0], [38, 3]]) {
    assert.equal(locate(fingerprint(base, s, len), shifted, len), s + 7, `${s},${len}`);
  }
  // Regions at the very top keep their position when lines are appended below.
  const appended = [...base, 'tail 1', 'tail 2'];
  for (const [s, len] of [[1, 3], [0, 0], [10, 2]]) {
    assert.equal(locate(fingerprint(base, s, len), appended, len), s, `${s},${len}`);
  }
});

test('locate returns null when the region is gone or input is bad', () => {
  const fp = fingerprint(base, 10, 2);
  const edited = [...base];
  edited[9] = 'rewritten';
  assert.equal(locate(fp, edited, 2), null);
  assert.equal(locate(fp, [], 2), null);
  assert.equal(locate(null, base, 2), null);
  assert.equal(locate(fp, null, 2), null);
});

test('locate: duplicated regions are ambiguous unless a near hint is given', () => {
  const block = ['a', 'b', 'c', 'X', 'd', 'e', 'f'];
  const dup = ['p', ...block, 'q', 'r', ...block, 's'];
  const fp = fingerprint(dup, 5, 1); // X at line 5
  assert.equal(locate(fp, dup, 1), null);
  assert.equal(locate(fp, dup, 1, { near: 4 }), 5);
  assert.equal(locate(fp, dup, 1, { near: 20 }), 14);
});

test('attachFingerprints sets fp from base, by oldPath for renames', () => {
  const hunks = parseDiff([
    'diff --git a/src/a.c b/src/a.c',
    '--- a/src/a.c',
    '+++ b/src/a.c',
    '@@ -10,2 +10 @@',
    '-line 10',
    '-line 11',
    '+merged',
    'diff --git a/old.c b/new.c',
    'similarity index 90%',
    'rename from old.c',
    'rename to new.c',
    '--- a/old.c',
    '+++ b/new.c',
    '@@ -5,0 +6 @@',
    '+x',
    'diff --git a/fresh.c b/fresh.c',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/fresh.c',
    '@@ -0,0 +1 @@',
    '+y',
    'diff --git a/img.png b/img.png',
    'Binary files a/img.png and b/img.png differ',
  ].join('\n'));
  const calls = [];
  const files = { 'src/a.c': base, 'old.c': base.join('\r\n'), 'img.png': ['x'] };
  const out = attachFingerprints(hunks, (p) => {
    calls.push(p);
    return files[p] ?? null;
  });
  assert.equal(out[0].fp, fingerprint(base, 10, 2));
  assert.equal(out[1].fp, fingerprint(base, 5, 0));
  assert.equal(out[2].fp, null);
  assert.equal(out[3].fp, null);
  assert.equal('fp' in hunks[0], false, 'input not mutated');
  assert.deepEqual(calls, ['src/a.c', 'old.c', 'fresh.c']);
});

test('attachFingerprints caches base lookups per path and honours context', () => {
  let calls = 0;
  const hunks = [
    { path: 'f', oldStart: 3, oldLen: 1, newStart: 3, newLen: 1, added: ['x'], removed: ['line 3'] },
    { path: 'f', oldStart: 20, oldLen: 1, newStart: 20, newLen: 1, added: ['y'], removed: ['line 20'] },
  ];
  const out = attachFingerprints(hunks, () => (calls++, base), { context: 1 });
  assert.equal(calls, 1);
  assert.equal(out[1].fp, fingerprint(base, 20, 1, { context: 1 }));
});
