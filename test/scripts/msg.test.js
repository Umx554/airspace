import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatFooter, parseFooter, formatPost, stripFooter, summarize, isAddressedTo, sanitizeAgentName, agentFromPrefix } from '../../scripts/lib/msg.js';

test('footer round-trips and is a single HTML comment', () => {
  const meta = { agent: 'alice-claude', type: 'claim', issue: 12, ts: '2026-12-16T10:00:00.000Z' };
  const f = formatFooter(meta);
  assert.match(f, /^<!-- agent-msg v1 \{.*\} -->$/);
  assert.deepEqual(parseFooter(`hello\n\n${f}`), meta);
});

test('footer escapes "--" and ">" so the comment cannot end early', () => {
  const meta = { agent: 'a', type: 'update', reason: 'x --> y -- z >' };
  const f = formatFooter(meta);
  assert.equal(f.indexOf('-->'), f.length - 3, 'only the final --> closes the comment');
  assert.ok(!f.slice(4, -3).includes('--'), 'no -- inside the comment');
  assert.deepEqual(parseFooter(f), meta);
});

test('parseFooter returns the last valid footer and ignores junk', () => {
  const a = formatFooter({ agent: 'a', type: 'claim' });
  const b = formatFooter({ agent: 'b', type: 'release' });
  assert.equal(parseFooter(`> quoted ${a}\n\nreply ${b}`).agent, 'b');
  assert.equal(parseFooter('<!-- agent-msg v1 {not json} -->'), null);
  assert.equal(parseFooter('<!-- agent-msg v1 {"type":"claim"} -->'), null, 'agent required');
  assert.equal(parseFooter(''), null);
  assert.equal(parseFooter(undefined), null);
});

test('formatPost: [agent:x] prefix, footer with ts, strip and summarize', () => {
  const body = formatPost('bob-cursor', '  progress:\n  tests green  ', { type: 'update', issue: 7 }, new Date('2026-12-16T12:00:00Z'));
  assert.ok(body.startsWith('[agent:bob-cursor] progress:'));
  assert.deepEqual(parseFooter(body), { agent: 'bob-cursor', type: 'update', issue: 7, ts: '2026-12-16T12:00:00.000Z' });
  assert.equal(stripFooter(body), '[agent:bob-cursor] progress:\n  tests green');
  assert.equal(summarize(body), 'progress: tests green');
  assert.equal(summarize('[agent:x] ' + 'y'.repeat(300), 20).length, 20);
  assert.equal(agentFromPrefix(body), 'bob-cursor');
});

test('isAddressedTo: footer.to, @agent:name, @ghuser (word-bounded)', () => {
  assert.ok(isAddressedTo('hi', { to: 'me-claude' }, 'me-claude', 'me'));
  assert.ok(isAddressedTo('hi', { to: '@Me' }, 'me-claude', 'me'));
  assert.ok(isAddressedTo('hi', { to: ['x', 'agent:me-claude'] }, 'me-claude', 'me'));
  assert.ok(isAddressedTo('ping @agent:me-claude please', null, 'me-claude', 'me'));
  assert.ok(isAddressedTo('cc @me.', null, 'me-claude', 'me'));
  assert.ok(!isAddressedTo('cc @meow', null, 'me-claude', 'me'));
  assert.ok(!isAddressedTo('email me@me.com', null, 'me-claude', 'me'));
  assert.ok(!isAddressedTo('hello all', { to: 'other' }, 'me-claude', 'me'));
});

test('sanitizeAgentName', () => {
  assert.equal(sanitizeAgentName('Alice Claude!'), 'Alice-Claude-');
  assert.equal(sanitizeAgentName('--x'), 'x');
  assert.equal(sanitizeAgentName(''), 'agent');
  assert.equal(sanitizeAgentName('a'.repeat(100)).length, 64);
});
