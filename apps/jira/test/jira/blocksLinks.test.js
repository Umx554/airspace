import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeJira } from './fakeJira.js';
import { syncBlocksLinks, desiredBlocks } from '../../src/jira/blocksLinks.js';

const sessionsById = {
  s1: { issueKey: 'AIR-1' },
  s2: { issueKey: 'AIR-2' },
  s3: { issueKey: 'AIR-3' },
  s4: { issueKey: 'AIR-1' }, // same work issue as s1
  s5: {}, // no issue key
};

function setup(opts) {
  const j = fakeJira(opts);
  for (const k of ['AIR-1', 'AIR-2', 'AIR-3']) j.addIssue(k);
  return j;
}
const blocks = (j) =>
  [...j.links.values()].filter((l) => l.typeId === '10000').map((l) => `${l.source}>${l.dest}`).sort();
const run = (j, plan, existingLinks) => syncBlocksLinks({ requestJira: j.requestJira, plan, sessionsById, existingLinks, sleep: async () => {} });

test('desiredBlocks: from blocks to; skips same-issue, missing keys, duplicates', () => {
  const plan = { edges: [{ from: 's2', to: 's3' }, { from: 's1', to: 's2' }, { from: 's1', to: 's4' }, { from: 's5', to: 's1' }, { from: 's4', to: 's2' }, { from: 'zz', to: 's1' }] };
  assert.deepEqual(desiredBlocks(plan, sessionsById), [
    { outward: 'AIR-1', inward: 'AIR-2' },
    { outward: 'AIR-2', inward: 'AIR-3' },
  ]);
  assert.deepEqual(desiredBlocks(undefined), []);
});

test('creates links, second run makes zero calls, then removes only what is no longer desired', async () => {
  const j = setup();
  const plan = { edges: [{ from: 's1', to: 's2' }, { from: 's2', to: 's3' }] };
  const r1 = await run(j, plan, []);
  assert.deepEqual(blocks(j), ['AIR-1>AIR-2', 'AIR-2>AIR-3']);
  assert.equal(r1.created.length, 2);
  assert.deepEqual(r1.removed, []);
  assert.ok(r1.links.every((l) => typeof l.id === 'string' && j.links.has(l.id)));
  const post = j.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body, { type: { id: '10000' }, inwardIssue: { key: 'AIR-1' }, outwardIssue: { key: 'AIR-2' } });

  j.reset();
  const r2 = await run(j, plan, r1.links);
  assert.equal(j.calls.length, 0, 'idempotent: no calls when nothing changed');
  assert.deepEqual(r2.links, r1.links);
  assert.deepEqual([r2.created, r2.removed], [[], []]);

  // plan flips: AIR-2 now first for AIR-1 pair; AIR-2>AIR-3 gone
  const r3 = await run(j, { edges: [{ from: 's2', to: 's1' }] }, r2.links);
  assert.deepEqual(blocks(j), ['AIR-2>AIR-1']);
  assert.equal(r3.removed.length, 2);
  assert.deepEqual(r3.links.map((l) => `${l.outward}>${l.inward}`), ['AIR-2>AIR-1']);
});

test('human-made links are never removed nor duplicated', async () => {
  const j = setup();
  const human1 = j.addLink('Blocks', 'AIR-3', 'AIR-1'); // not in plan, not ours
  j.addLink('Blocks', 'AIR-1', 'AIR-2'); // same as desired, made by a human
  j.addLink('Relates', 'AIR-2', 'AIR-3'); // other type, same pair as desired
  const r = await run(j, { edges: [{ from: 's1', to: 's2' }, { from: 's2', to: 's3' }] }, []);
  assert.ok(j.links.has(human1));
  assert.deepEqual(blocks(j), ['AIR-1>AIR-2', 'AIR-2>AIR-3', 'AIR-3>AIR-1']);
  assert.deepEqual(r.created.map((l) => `${l.outward}>${l.inward}`), ['AIR-2>AIR-3']);
  assert.deepEqual(r.links.map((l) => `${l.outward}>${l.inward}`), ['AIR-2>AIR-3'], 'human link not adopted');
  // empty plan removes only ours
  const r2 = await run(j, { edges: [] }, r.links);
  assert.deepEqual(blocks(j), ['AIR-1>AIR-2', 'AIR-3>AIR-1']);
  assert.equal(r2.removed.length, 1);
});

test('already-deleted tracked links and duplicate tracking are cleaned up quietly', async () => {
  const j = setup();
  const id = j.addLink('Blocks', 'AIR-1', 'AIR-2');
  const r = await run(j, { edges: [{ from: 's1', to: 's2' }] }, [
    { id, outward: 'AIR-1', inward: 'AIR-2' },
    { id: '999', outward: 'AIR-1', inward: 'AIR-2' }, // duplicate record, link already gone (404)
    { id: '998', outward: 'AIR-3', inward: 'AIR-2' },
  ]);
  assert.deepEqual(r.removed.map((l) => l.id), ['999', '998']);
  assert.deepEqual(r.links, [{ id, outward: 'AIR-1', inward: 'AIR-2' }]);
});

test('missing work issues are skipped', async () => {
  const j = fakeJira();
  j.addIssue('AIR-1');
  const r = await run(j, { edges: [{ from: 's1', to: 's2' }, { from: 's3', to: 's1' }] }, []);
  assert.deepEqual(r, { created: [], removed: [], links: [] });
});

test('errors: no Blocks type, unreadable link id, server error', async () => {
  const j = setup({ linkTypes: [{ id: '1', name: 'Relates' }] });
  await assert.rejects(run(j, { edges: [{ from: 's1', to: 's2' }] }, []), /no "Blocks" issue link type/);

  const j2 = setup();
  let n = 0;
  j2.overrides.push({
    match: (m, p) => m === 'GET' && p.startsWith('/rest/api/3/issue/AIR-1') && n++ === 1,
    respond: (res) => res(200, { fields: { issuelinks: [] } }),
  });
  // the second read of AIR-1 (after creating) is overridden to show no links
  await assert.rejects(run(j2, { edges: [{ from: 's1', to: 's2' }] }, []), /could not read its id/);

  // A persistent 500 surfaces after the bounded retries (D67: idempotent calls retry 5xx).
  const j3 = setup();
  for (let i = 0; i < 5; i++) j3.overrides.push({ match: (m) => m === 'DELETE', respond: (res) => res(500, {}) });
  await assert.rejects(run(j3, { edges: [] }, [{ id: '1', outward: 'AIR-1', inward: 'AIR-2' }]), (e) => e.status === 500 && /DELETE \/rest\/api\/3\/issueLink\/1 failed with 500$/.test(e.message));
  // 1 + 2 + 4 s of back-off; the next 8 s wait would pass the 8 s retry budget.
  assert.equal(j3.calls.filter((c) => c.method === 'DELETE').length, 4, 'first try + 3 retries');

  // A single transient 500 on the DELETE is retried and the sync goes through.
  const j4 = setup();
  j4.overrides.push({ match: (m) => m === 'DELETE', respond: (res) => res(500, {}) });
  const r4 = await run(j4, { edges: [] }, [{ id: '1', outward: 'AIR-1', inward: 'AIR-2' }]);
  assert.equal(r4.removed.length, 1);
});
