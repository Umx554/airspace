import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERSION, run } from '../src/index.js';

test('cli module loads and resolves the engine workspace', () => {
  assert.equal(VERSION, '0.1.0');
  assert.match(run(['--version']), /^airspace 0\.1\.0 \(engine 0\.1\.0\)$/);
  assert.match(run([]), /usage/);
});
