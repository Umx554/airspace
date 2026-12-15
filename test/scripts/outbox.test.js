import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { enqueue, readQueue, flush, pendingCount, MAX_ATTEMPTS } from '../../scripts/lib/outbox.js';

let dir;
let file;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'outbox-'));
  file = join(dir, 'agent-outbox.jsonl');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ids = (f) => readQueue(f).entries.map((e) => e.body);

test('enqueue appends entries with id/queuedAt/attempts', () => {
  enqueue(file, { op: 'comment', issue: 1, body: 'a' });
  enqueue(file, { op: 'comment', issue: 2, body: 'b' });
  const { entries } = readQueue(file);
  assert.equal(entries.length, 2);
  assert.ok(entries[0].id && entries[0].queuedAt);
  assert.equal(entries[0].attempts, 0);
  assert.deepEqual(ids(file), ['a', 'b']);
});

test('flush sends everything in order and empties the queue', async () => {
  for (const b of ['a', 'b', 'c']) enqueue(file, { op: 'comment', body: b });
  const sent = [];
  const r = await flush(file, async (e) => (sent.push(e.body), { ok: true }));
  assert.deepEqual(sent, ['a', 'b', 'c']);
  assert.deepEqual(r, { sent: 3, remaining: 0, dead: 0, error: null });
  assert.equal(pendingCount(file), 0);
  assert.ok(!existsSync(`${file}.inflight`));
});

test('transient failure stops the flush (order preserved) and counts attempts', async () => {
  for (const b of ['a', 'b', 'c']) enqueue(file, { op: 'comment', body: b });
  const sent = [];
  const r = await flush(file, async (e) => (e.body === 'b' ? { ok: false, error: 'network down' } : (sent.push(e.body), { ok: true })));
  assert.deepEqual(sent, ['a']);
  assert.equal(r.sent, 1);
  assert.equal(r.remaining, 2);
  assert.equal(r.error, 'network down');
  const { entries } = readQueue(file);
  assert.deepEqual(entries.map((e) => e.body), ['b', 'c']);
  assert.equal(entries[0].attempts, 1);
  assert.equal(entries[0].lastError, 'network down');
  // next flush succeeds
  const r2 = await flush(file, async (e) => (sent.push(e.body), { ok: true }));
  assert.equal(r2.sent, 2);
  assert.deepEqual(sent, ['a', 'b', 'c']);
});

test('exceptions from send are treated as transient failures', async () => {
  enqueue(file, { op: 'comment', body: 'a' });
  const r = await flush(file, async () => {
    throw new Error('boom');
  });
  assert.equal(r.remaining, 1);
  assert.equal(r.error, 'boom');
});

test('permanent failures and too many attempts go to the dead-letter file, not lost', async () => {
  enqueue(file, { op: 'comment', body: 'gone' });
  enqueue(file, { op: 'comment', body: 'tired', attempts: MAX_ATTEMPTS - 1 });
  enqueue(file, { op: 'comment', body: 'ok' });
  const r = await flush(file, async (e) => (e.body === 'gone' ? { ok: false, permanent: true, error: 'HTTP 404' } : e.body === 'tired' ? { ok: false, error: 'timeout' } : { ok: true }));
  assert.deepEqual([r.sent, r.dead, r.remaining], [1, 2, 0]);
  const dead = readQueue(join(dir, 'agent-outbox.dead.jsonl')).entries;
  assert.deepEqual(dead.map((e) => e.body), ['gone', 'tired']);
  assert.equal(dead[0].lastError, 'HTTP 404');
});

test('corrupt lines are preserved in a side file', async () => {
  enqueue(file, { op: 'comment', body: 'a' });
  appendFileSync(file, '{broken json\n');
  enqueue(file, { op: 'comment', body: 'b' });
  const r = await flush(file, async () => ({ ok: true }));
  assert.equal(r.sent, 2);
  assert.match(readFileSync(join(dir, 'agent-outbox.corrupt.jsonl'), 'utf8'), /\{broken json/);
});

test('posts queued while a flush is sending are kept, after the unsent ones', async () => {
  for (const b of ['a', 'b']) enqueue(file, { op: 'comment', body: b });
  const r = await flush(file, async (e) => {
    if (e.body === 'a') {
      enqueue(file, { op: 'comment', body: 'new' }); // another process posts meanwhile
      return { ok: true };
    }
    return { ok: false, error: 'offline' };
  });
  assert.equal(r.remaining, 2);
  assert.deepEqual(ids(file), ['b', 'new']);
});

test('a second concurrent flush does nothing (single sender)', async () => {
  enqueue(file, { op: 'comment', body: 'a' });
  let inner;
  const outer = await flush(file, async () => {
    inner = await flush(file, async () => ({ ok: true }));
    return { ok: true };
  });
  assert.equal(outer.sent, 1);
  assert.equal(inner.sent, 0);
  assert.match(inner.error, /another process/);
});

test('crash recovery: a leftover inflight file is re-sent first', async () => {
  writeFileSync(`${file}.inflight`, JSON.stringify({ id: 'x', op: 'comment', body: 'from-crash' }) + '\n');
  enqueue(file, { op: 'comment', body: 'later' });
  const sent = [];
  const r = await flush(file, async (e) => (sent.push(e.body), { ok: true }));
  assert.deepEqual(sent, ['from-crash', 'later']);
  assert.equal(r.remaining, 0);
  assert.ok(!existsSync(`${file}.inflight`));
});

test('flush on a missing queue is a no-op', async () => {
  assert.deepEqual(await flush(file, async () => ({ ok: true })), { sent: 0, remaining: 0, dead: 0, error: null });
});
