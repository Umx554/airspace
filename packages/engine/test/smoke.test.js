import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../src/index.js';

test('engine module loads', () => {
  assert.equal(engine.VERSION, '0.1.0');
});
