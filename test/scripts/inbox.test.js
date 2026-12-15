import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEvents, formatDigest, isEmpty, ACTIVITY_LOG_MARKER } from '../../scripts/lib/inbox.js';
import { formatPost } from '../../scripts/lib/msg.js';

const SINCE = '2026-12-16T10:00:00Z';
const R = 'https://api.github.com/repos/o/r/issues';
const issue = (number, title, extra = {}) => ({
  number,
  title,
  state: 'open',
  created_at: '2026-12-15T09:00:00Z',
  updated_at: '2026-12-16T11:00:00Z',
  closed_at: null,
  user: { login: 'alice' },
  labels: [],
  assignees: [],
  html_url: `https://github.com/o/r/issues/${number}`,
  ...extra,
});
const comment = (n, body, at = '2026-12-16T11:00:00Z', login = 'alice') => ({ id: Math.random(), issue_url: `${R}/${n}`, body, user: { login }, created_at: at, updated_at: at, html_url: `https://github.com/o/r/issues/${n}#c` });

const data = {
  issues: [
    issue(1, '📡 Agent Bus', { labels: [{ name: 'agent-update' }] }),
    issue(12, 'P1.1 diff.js', { labels: [{ name: 'status:in-progress' }, { name: 'phase:1' }], assignees: [{ login: 'bob' }] }),
    issue(13, 'P1.2 fingerprint.js', { labels: [{ name: 'status:blocked' }, { name: 'needs:owner' }] }),
    issue(30, 'P1.1 diff.js impl', { pull_request: { merged_at: '2026-12-16T12:00:00Z' }, closed_at: '2026-12-16T12:00:00Z' }),
    issue(31, 'new bug', { created_at: '2026-12-16T10:30:00Z', labels: [{ name: 'type:bug' }] }),
  ],
  comments: [
    comment(12, formatPost('bob-cursor', '🔒 Claimed by bob-cursor', { type: 'claim', issue: 12 }), '2026-12-16T10:10:00Z', 'bob'),
    comment(1, formatPost('bob-cursor', '📣 engine API frozen', { type: 'broadcast', bus: true }), '2026-12-16T10:20:00Z', 'bob'),
    comment(1, formatPost('bob-cursor', '✉ → @agent:me-claude: please review #30', { type: 'msg', bus: true, to: 'me-claude' }), '2026-12-16T10:21:00Z', 'bob'),
    comment(12, formatPost('me-claude', 'my own update', { type: 'update', issue: 12 }), '2026-12-16T10:22:00Z', 'me'),
    comment(1, `${ACTIVITY_LOG_MARKER}\n- log line`, '2026-12-16T10:23:00Z', 'github-actions[bot]'),
    comment(13, 'old comment edited', '2026-12-15T10:00:00Z'),
    comment(13, 'Owner here: @me can you look?', '2026-12-16T10:40:00Z', 'Umx554'),
  ],
  runs: { workflow_runs: [{ name: 'CI', head_branch: 'main', head_sha: 'abcdef1234', conclusion: 'failure', created_at: '2026-12-16T11:30:00Z', html_url: 'https://x/run/1' }, { name: 'CI', conclusion: 'success', created_at: '2026-12-16T11:31:00Z' }] },
  needsOwner: [issue(13, 'P1.2 fingerprint.js')],
  board: [issue(12, 'P1.1 diff.js', { labels: [{ name: 'status:in-progress' }], assignees: [{ login: 'bob' }] })],
};

test('buildEvents classifies, filters own posts / activity log / old edits', () => {
  const r = buildEvents(data, { me: 'me-claude', ghUser: 'me', since: SINCE });
  assert.equal(r.busNumber, 1);
  const comments = r.events.filter((e) => e.kind === 'comment');
  assert.equal(comments.length, 4, 'claim, broadcast, msg, owner mention');
  assert.ok(!comments.some((e) => e.agent === 'me-claude'), 'own post skipped');
  const dm = comments.find((e) => e.msgType === 'msg');
  assert.equal(dm.forMe, true);
  assert.equal(dm.bus, true);
  assert.equal(comments.find((e) => e.actor === 'Umx554').forMe, true, '@ghuser mention');
  assert.equal(comments.find((e) => e.msgType === 'claim').title, 'P1.1 diff.js');
  const items = r.events.filter((e) => e.kind === 'pr' || e.kind === 'issue');
  assert.deepEqual(items.map((e) => [e.issue, e.action]).sort(), [[30, 'merged'], [31, 'opened']], 'commented issues not repeated, bus excluded');
  assert.equal(r.events.filter((e) => e.kind === 'ci').length, 1);
  assert.deepEqual(r.needsOwner.map((x) => x.issue), [13]);
  assert.deepEqual(r.board[0].assignees, ['bob']);
  assert.ok(!isEmpty(r));
});

test('formatDigest is compact and highlights messages for me', () => {
  const r = buildEvents(data, { me: 'me-claude', ghUser: 'me', since: SINCE });
  const s = formatDigest(r, { me: 'me-claude', repo: 'o/r', since: SINCE, showBoard: true });
  const lines = s.split('\n');
  assert.ok(lines.length <= 40);
  assert.match(lines[0], /agent:me-claude · o\/r · since 12-16 10:00Z/);
  assert.equal(lines[1], '‼ For you:');
  assert.match(s, /please review #30/);
  assert.match(s, /Agent Bus:\n {2}12-16 10:20Z \[agent:bob-cursor\] broadcast: 📣 engine API frozen/);
  assert.match(s, /✔ merged PR #30/);
  assert.match(s, /✖ CI on main \(abcdef1\)/);
  assert.match(s, /Needs owner \(1\): #13/);
  assert.match(s, /In progress \(1\):\n {2}#12 P1\.1 diff\.js @bob/);
});

test('formatDigest caps at 40 lines', () => {
  const many = { comments: Array.from({ length: 200 }, (_, i) => comment(100 + i, `note ${i}`, '2026-12-16T11:00:00Z', 'x')), issues: Array.from({ length: 200 }, (_, i) => issue(500 + i, `T${i}`, { created_at: '2026-12-16T11:00:00Z' })) };
  const r = buildEvents(many, { me: 'm', since: SINCE });
  const s = formatDigest(r, { me: 'm', repo: 'o/r', since: SINCE });
  assert.ok(s.split('\n').length <= 40);
  assert.equal(formatDigest(r, { all: true }).split('\n').length > 300, true);
});

test('empty inbox', () => {
  const r = buildEvents({ issues: [], comments: [] }, { me: 'm', since: SINCE });
  assert.ok(isEmpty(r));
  assert.match(formatDigest(r, { me: 'm', repo: 'o/r', since: SINCE }), /nothing new/);
});
