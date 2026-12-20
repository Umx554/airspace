import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffDelay, withRetry } from '../src/http/retry.js';

test('backoff grows with each attempt', () => {
  assert.ok(backoffDelay(3) > backoffDelay(0));
});

test('withRetry retries 503 and then succeeds', async () => {
  let calls = 0;
  const res = await withRetry(async () => ({ status: ++calls < 3 ? 503 : 200 }), undefined, async () => {});
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
});
