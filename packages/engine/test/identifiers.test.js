import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  STOP_WORDS,
  extractIdentifiers,
  hashIdentifier,
  attachIdentifiers,
} from '../src/identifiers.js';

const fixture = (name) =>
  readFileSync(new URL(`./fixtures/identifiers/${name}`, import.meta.url), 'utf8').split('\n');

const samples = [
  ['C', 'sample.c', ['stdint', 'retry_count', 'engine_start', 'engine_cfg', 'cfg', 'flags', 'MAX_RETRIES']],
  ['Python', 'sample.py', ['compute_backoff', 'attempt', 'base_delay', 'enabled', 'min', 'MAX_BACKOFF']],
  ['YAML', 'sample.yaml', ['retry_policy', 'max_attempts', 'enabled', 'backoff', 'endpoints', 'payments_api', 'ledger']],
  ['SQL', 'sample.sql', ['order_id', 'customer_name', 'orders', 'customers', 'customer_id', 'status', 'paid', 'total']],
];

for (const [lang, file, expected] of samples) {
  test(`extractIdentifiers: ${lang} sample`, () => {
    assert.deepEqual(extractIdentifiers(fixture(file)), expected);
  });
}

test('extractIdentifiers: stop-words excluded, case-insensitively', () => {
  const ids = extractIdentifiers([
    'return this.value if True else None',
    'SELECT * FROM t WHERE x IS NULL',
    'import foo from "bar"; const self = true; false; null; undefined',
  ]);
  for (const w of ['return', 'this', 'True', 'None', 'SELECT', 'FROM', 'WHERE', 'NULL', 'import', 'from', 'const', 'self', 'true', 'false', 'null', 'undefined']) {
    assert.ok(!ids.includes(w), `${w} should be a stop word`);
  }
  assert.deepEqual(ids, ['value', 'foo', 'bar']);
});

test('STOP_WORDS covers common keywords across languages', () => {
  for (const w of ['true', 'false', 'null', 'self', 'this', 'return', 'import', 'func', 'def', 'select', 'struct', 'impl', 'esac', 'elif']) {
    assert.ok(STOP_WORDS.has(w), w);
  }
  for (const w of STOP_WORDS) assert.equal(w, w.toLowerCase());
});

test('extractIdentifiers: min length 3, unique, no number-suffix fragments', () => {
  assert.deepEqual(extractIdentifiers(['a = ab + abc + abc + _x1 + 0xff + 10px + x9y']), ['abc', '_x1', 'x9y']);
});

test('extractIdentifiers: tolerates empty / non-string input', () => {
  assert.deepEqual(extractIdentifiers([]), []);
  assert.deepEqual(extractIdentifiers(undefined), []);
  assert.deepEqual(extractIdentifiers([null, 42, 'foo_bar']), ['foo_bar']);
});

test('hashIdentifier: deterministic, salted, 16 hex chars', () => {
  const h = hashIdentifier('retry_count', 'salt-1');
  assert.match(h, /^[0-9a-f]{16}$/);
  assert.equal(hashIdentifier('retry_count', 'salt-1'), h, 'same salt → same hash');
  assert.notEqual(hashIdentifier('retry_count', 'salt-2'), h, 'different salt → different hash');
  assert.notEqual(hashIdentifier('retry_counts', 'salt-1'), h);
  assert.equal(hashIdentifier('x', ''), hashIdentifier('x', ''));
});

test('hashIdentifier: known vector', () => {
  // echo -n 's:abc' | sha256sum → first 16 hex chars
  assert.equal(hashIdentifier('abc', 's'), 'efff0385da714c85');
});

test('hashIdentifier: rejects non-string arguments', () => {
  assert.throws(() => hashIdentifier(1, 's'), TypeError);
  assert.throws(() => hashIdentifier('abc'), TypeError);
});

test('attachIdentifiers: ids from added + removed, deduped, input not mutated', () => {
  const hunks = [
    { path: 'a.c', oldStart: 1, oldLen: 1, newStart: 1, newLen: 1, removed: ['int retry_count = 0;'], added: ['int retry_count = 1; // MAX_RETRIES'] },
    { path: 'img.png', oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: [], removed: [], binary: true },
    { path: 'b.py', oldStart: 3, oldLen: 0, newStart: 4, newLen: 1 },
  ];
  const out = attachIdentifiers(hunks, 'repo-salt');
  assert.deepEqual(out[0].ids, [hashIdentifier('retry_count', 'repo-salt'), hashIdentifier('MAX_RETRIES', 'repo-salt')]);
  assert.deepEqual(out[1].ids, []);
  assert.deepEqual(out[2].ids, []);
  assert.equal(hunks[0].ids, undefined, 'input untouched');
  assert.notEqual(out[0], hunks[0]);
  assert.equal(out[0].path, 'a.c');
  // privacy: no identifier text in the ids
  assert.ok(!JSON.stringify(out.map((h) => h.ids)).includes('retry_count'));
});

test('attachIdentifiers: same identifier in different files → same hash (same salt)', () => {
  const [a, b] = attachIdentifiers([
    { path: 'engine.c', added: ['retry_count++;'], removed: [] },
    { path: 'retry.py', added: ['self.retry_count += 1'], removed: [] },
  ], 'k');
  assert.ok(a.ids.some((id) => b.ids.includes(id)));
  const [c] = attachIdentifiers([{ path: 'x', added: ['retry_count++;'] }], 'other');
  assert.ok(!c.ids.some((id) => a.ids.includes(id)));
});

test('attachIdentifiers: requires a string salt; empty list ok', () => {
  assert.throws(() => attachIdentifiers([], undefined), TypeError);
  assert.deepEqual(attachIdentifiers(undefined, 's'), []);
});
