import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { brief, estimateTokens, BRIEF_MAX_TOKENS, analyse } from '../src/index.js';

const h = (path, oldStart, oldLen = 1, extra = {}) => ({ path, oldStart, oldLen, newStart: oldStart, newLen: oldLen, fp: '0123456789abcdef', ids: [], ws: false, ...extra });
const s = (id, extra = {}) => ({
  id,
  kind: 'agent',
  label: `${id}-claude`,
  issueKey: `AIR-${id.length}`,
  intent: `work of ${id}`,
  branch: `feat/${id}`,
  baseSha: 'b'.repeat(40),
  headSha: null,
  status: 'active',
  hunks: [],
  ...extra,
});

/** A small radar: alice vs bob HIGH with an open decision, alice next to carol (human). */
function radar() {
  return {
    version: 7,
    repo: { id: 'r', salt: 'x' },
    sessions: [
      s('alice', { issueKey: 'AIR-7', branch: 'feat/AIR-7-retry', intent: 'Add jitter to retry backoff', hunks: [h('src/retry.c', 10, 5), h('src/net.c', 30, 2)] }),
      s('bob', { label: 'bob-codex', issueKey: 'AIR-9', branch: 'feat/AIR-9-caps', intent: 'Cap retries at 5', hunks: [h('src/retry.c', 12, 3)] }),
      s('carol', { kind: 'human', label: 'carol', issueKey: 'AIR-3', branch: 'feat/AIR-3-timeouts', intent: 'Timeout config', hunks: [h('src/net.c', 36, 4)] }),
      s('dan', { label: 'dan-cursor', issueKey: 'AIR-11', branch: 'feat/AIR-11-log', hunks: [h('src/log.c', 5, 5)] }),
      s('old', { status: 'merged', hunks: [h('src/retry.c', 10, 1)] }),
    ],
    overlaps: [
      { a: 'alice', b: 'bob', path: 'src/retry.c', severity: 'HIGH', action: 'decision' },
      { a: 'alice', b: 'carol', path: 'src/net.c', severity: 'MED', action: 'nudge' },
      { a: 'alice', b: 'old', path: 'src/retry.c', severity: 'HIGH', action: 'nudge' },
    ],
    decisions: [{ id: 'd1', a: 'alice', b: 'bob', path: 'src/retry.c', reason: 'overlap', state: 'OPEN', owner: 'acc-1', jiraKey: 'AIR-14' }],
    plan: { order: ['bob', 'alice', 'carol', 'dan'] },
    unknown: [{ branch: 'hotfix/quick' }],
  };
}

describe('estimateTokens', () => {
  test('over-counts rather than under-counts', () => {
    assert.equal(estimateTokens(''), 0);
    // A real tokenizer gives ~ 1 token per short English word; we never go below chars/3.5.
    const t = 'The quick brown fox jumps over the lazy dog.';
    assert.ok(estimateTokens(t) >= 10 && estimateTokens(t) <= 20, String(estimateTokens(t)));
    assert.ok(estimateTokens('src/a/b/c.js lines 10-14') >= 12, 'symbols count one each');
    assert.ok(estimateTokens('3608d8d9e1') >= Math.ceil(10 / 3.5));
  });
});

describe('brief', () => {
  test('one session: open decision first, then the human next door, merge position, ranked', () => {
    const r = brief(radar(), { sessionId: 'alice' });
    const lines = r.text.split('\n');
    assert.equal(lines[0], 'Airspace brief for alice-claude [AIR-7 feat/AIR-7-retry]: 2 overlaps, 1 open decision');
    assert.equal(
      lines[1],
      '- HIGH src/retry.c: same lines as bob-codex [AIR-9 feat/AIR-9-caps] lines 12-14 "Cap retries at 5" · decision AIR-14 OPEN, owner asked: leave those lines until it is decided',
    );
    assert.equal(lines[2], '- MED src/net.c: next to carol (human) [AIR-3 feat/AIR-3-timeouts] lines 36-39 "Timeout config"; a human is editing: coordinate first');
    assert.equal(lines[3], '- Merge plan: 2 of 4; after feat/AIR-9-caps');
    assert.match(lines[4], /^- Pushed without Airspace \(unknown changes\): hotfix\/quick$/);
    assert.equal(lines.length, 5);
    assert.deepEqual([r.truncated, r.omitted, r.subject, r.overlaps, r.openDecisions], [false, 0, ['alice'], 2, 1]);
    assert.ok(!r.text.includes('old'), 'merged sessions are not reported');
    assert.equal(r.tokens, estimateTokens(r.text));
  });

  test('branch and issue key find the same subject; refs/heads/ and case are normalised', () => {
    const a = brief(radar(), { sessionId: 'alice' }).text;
    assert.equal(brief(radar(), { branch: 'refs/heads/feat/AIR-7-retry' }).text, a);
    assert.equal(brief(radar(), { issueKey: 'air-7' }).text, a);
  });

  test('the other side of a decided decision gets its instruction', () => {
    const rd = radar();
    rd.decisions[0] = { ...rd.decisions[0], state: 'DECIDED', choice: 'A_FIRST' };
    assert.match(brief(rd, { sessionId: 'bob' }).text, /decision AIR-14 DECIDED: merge after feat\/AIR-7-retry/);
    assert.match(brief(rd, { sessionId: 'alice' }).text, /DECIDED: merge first, before feat\/AIR-9-caps/);
    rd.decisions[0].choice = 'DROP_B';
    assert.match(brief(rd, { sessionId: 'bob' }).text, /DECIDED: drop your change there/);
    rd.decisions[0].choice = 'BOTH';
    assert.match(brief(rd, { sessionId: 'bob' }).text, /keep both/);
    // Open decisions still rank first; decided ones go after HIGH overlaps without one.
    assert.match(brief(rd, { sessionId: 'bob' }).text.split('\n')[0], /0 open decisions/);
  });

  test('cycle decisions and decisions whose overlap went away still show', () => {
    const rd = radar();
    rd.overlaps = [];
    rd.decisions.push({ id: 'd2', a: 'alice', b: 'dan', reason: 'cycle', state: 'OPEN', owner: null, jiraKey: 'AIR-15', members: ['alice', 'dan', 'carol'] });
    const t = brief(rd, { sessionId: 'alice' }).text;
    assert.match(t, /- decision AIR-14, src\/retry\.c with feat\/AIR-9-caps: OPEN: wait for the owner/);
    assert.match(t, /- decision AIR-15, merge-order cycle with feat\/AIR-11-log, feat\/AIR-3-timeouts: OPEN/);
    assert.match(t, /Merge plan: 2 of 4; nothing that overlaps you merges before you/);
  });

  test('paths without a session: who works there, with base line ranges', () => {
    const t = brief(radar(), { paths: 'src/net.c, src/log.c' }).text;
    assert.match(t.split('\n')[0], /^Airspace: who works in src\/net\.c, src\/log\.c: 1 overlap, 0 open decisions$/);
    assert.match(t, /- MED src\/net\.c: alice-claude \[AIR-7 feat\/AIR-7-retry\] lines 30-31 and carol \(human\) \[AIR-3 feat\/AIR-3-timeouts\] lines 36-39, within 10 lines$/m);
    assert.equal(t.match(/carol/g).length, 1, 'named once');
    assert.match(t, /- Also here: dan-cursor \[AIR-11 feat\/AIR-11-log\] "work of dan": src\/log\.c lines 5-9/);
    assert.ok(!t.includes('retry.c'), 'other paths are left out');
    // A directory matches the files under it.
    assert.match(brief(radar(), { paths: ['src/'] }).text, /src\/retry\.c/);
  });

  test('a session plus paths: only those paths, and others there without an overlap', () => {
    const t = brief(radar(), { sessionId: 'alice', paths: 'src/log.c' }).text;
    assert.match(t, /0 overlaps/);
    assert.match(t, /Also here: dan-cursor/);
  });

  test('unknown subject says so; empty radar is quiet; repo overview lists what needs attention', () => {
    assert.match(brief(radar(), { branch: 'feat/nope' }).text, /^Airspace: no live session for branch feat\/nope; declare one first/);
    assert.equal(brief({ sessions: [] }).text, 'Airspace: 0 live sessions, 0 overlaps, 0 open decisions\n- Nothing to report.');
    assert.equal(brief(null).text.split('\n').length, 2);
    const quiet = brief(radar(), { sessionId: 'dan' }).text;
    assert.match(quiet, /0 overlaps/);
    const all = brief(radar()).text;
    assert.match(all, /^Airspace: 4 live sessions, 2 overlaps, 1 open decision/);
    assert.match(all, /Merge plan: feat\/AIR-9-caps → feat\/AIR-7-retry → feat\/AIR-3-timeouts → feat\/AIR-11-log/);
    assert.match(all, /- Live: /);
    assert.match(all, /- HIGH src\/retry\.c: alice-claude .* lines 10-14 and bob-codex .* lines 12-14, same lines · decision AIR-14 OPEN$/m);
    assert.ok(!all.includes('coordinate first'), 'no second-person advice in an overview');
    const issue = brief({ ...radar(), sessions: radar().sessions.map((x) => (x.id === 'carol' ? { ...x, issueKey: 'AIR-7' } : x)) }, { issueKey: 'AIR-7' }).text;
    assert.match(issue, /^Airspace brief for AIR-7 \(2 sessions\)/);
    assert.match(issue, /alice-claude .* and bob-codex/);
  });

  test('renamed files name both paths; long intents are cut', () => {
    const rd = radar();
    rd.overlaps = [{ a: 'bob', b: 'alice', path: 'src/old.c', pathB: 'src/retry.c', severity: 'HIGH', action: 'nudge' }];
    rd.decisions = [];
    rd.sessions[1].intent = 'x'.repeat(200);
    const t = brief(rd, { sessionId: 'alice' }).text;
    assert.match(t, /- HIGH src\/retry\.c \(theirs: src\/old\.c\): same lines as bob-codex/);
    assert.match(t, /"x{59}…"/);
  });

  test('large radar: never over the token budget, most important lines kept, rest counted', () => {
    const n = 200;
    const rd = { sessions: [s('me', { hunks: [h('src/hot.c', 1, 400)] })], overlaps: [], decisions: [], plan: { order: [] }, unknown: [] };
    for (let i = 0; i < n; i++) {
      const id = `peer${String(i).padStart(3, '0')}`;
      rd.sessions.push(s(id, { label: `${id}-agent-with-a-long-label`, intent: `A rather long intent for session ${i}, describing what it changes in detail`, hunks: [h(`src/dir${i % 7}/file${i}.c`, i + 1, 3), h('src/hot.c', i * 2 + 1, 2)] }));
      rd.overlaps.push({ a: 'me', b: id, path: 'src/hot.c', severity: ['HIGH', 'MED', 'POSSIBLE', 'LOW'][i % 4], action: 'nudge' });
      if (i % 10 === 0) rd.decisions.push({ id: `d${i}`, a: 'me', b: id, path: 'src/hot.c', reason: 'overlap', state: 'OPEN', owner: null, jiraKey: `AIR-${100 + i}` });
      rd.unknown.push({ branch: `ghost/${i}` });
    }
    rd.plan.order = rd.sessions.map((x) => x.id).reverse();
    for (const opts of [{ sessionId: 'me' }, { paths: 'src' }, {}, { sessionId: 'me', maxTokens: 120 }, { sessionId: 'me', maxTokens: 1000 }]) {
      const r = brief(rd, opts);
      const max = opts.maxTokens ?? BRIEF_MAX_TOKENS;
      assert.ok(r.tokens <= max, `${JSON.stringify(opts)}: ${r.tokens} > ${max}`);
      assert.ok(r.truncated && r.omitted > 0);
      assert.match(r.text.split('\n').at(-1), new RegExp(`^\\+${r.omitted} more: airspace status`));
      // A conservative check against an independent measure (~4 chars per token).
      assert.ok(r.text.length / 4 <= max);
    }
    const lines = brief(rd, { sessionId: 'me' }).text.split('\n');
    // Ranked: the open decisions come first.
    assert.match(lines[1], /decision AIR-100 OPEN/);
    assert.ok(lines.slice(1, -1).every((l) => /decision AIR-\d+ OPEN/.test(l)), 'budget spent on the most important lines');
  });

  test('works on the radar the pipeline itself produces (no source lines in the text)', () => {
    const base = { baseSha: 'b', branch: 'x', startedAt: 1, linesChanged: 1, intent: 'i' };
    const hunk = (start) => ({ ...h('a.c', start, 2), added: ['SECRET_SOURCE_LINE'], removed: [] });
    const sessions = [
      { ...base, id: 'A', kind: 'agent', label: 'a', issueKey: 'K-1', branch: 'feat/a', intent: 'one', hunks: [hunk(10)] },
      { ...base, id: 'B', kind: 'agent', label: 'b', issueKey: 'K-2', branch: 'feat/b', intent: 'two', hunks: [hunk(11)] },
    ];
    const an = analyse({ sessions, decisions: [], now: 1 });
    const radarLike = {
      sessions: sessions.map(({ hunks, ...x }) => ({ ...x, status: 'active', hunks: hunks.map(({ added, removed, ...m }) => m) })),
      overlaps: an.overlaps.map((o) => ({ a: o.a, b: o.b, path: o.path, severity: o.severity, action: o.route?.action })),
      decisions: an.decisions.map((d) => ({ ...d, jiraKey: null })),
      plan: { order: an.plan.order },
    };
    const t = brief(radarLike, { sessionId: 'A' }).text;
    assert.match(t, /HIGH a\.c: same lines as b \[K-2 feat\/b\] lines 11-12 "two"/);
    assert.ok(!t.includes('SECRET'));
  });
  test('long caller input or labels never push the text over the budget', () => {
    const L = (n, c) => c.repeat(n);
    const s = (id) => ({ id, kind: 'agent', label: L(128, 'l'), branch: `feat/${L(250, 'b')}`, issueKey: 'AIR-1', intent: L(280, 'i'), status: 'active', hunks: [h(`src/${L(500, 'p')}`, 1, 3)] });
    const rd = { sessions: [s('aaaaaaaa1'), s('bbbbbbbb2')], overlaps: [{ a: 'aaaaaaaa1', b: 'bbbbbbbb2', path: `src/${L(500, 'p')}`, severity: 'HIGH' }], decisions: [], plan: { order: [] }, unknown: [] };
    const many = Array.from({ length: 60 }, (_, i) => `src/dir${i}/file${i}.c`).join(',');
    for (const max of [80, 120, 300]) {
      for (const o of [{ sessionId: 'aaaaaaaa1' }, { branch: L(2000, 'x'), paths: many }, { issueKey: L(1000, 'K') }, { paths: [L(600, 'p')] }, {}]) {
        const r = brief(rd, { ...o, maxTokens: max });
        assert.ok(r.tokens <= max, `${JSON.stringify(Object.keys(o))} @ ${max}: ${r.tokens} tokens`);
      }
    }
  });
});

describe('brief: review follow-ups', () => {
  test('a top line longer than the budget is shortened, not dropped into "+1 more"', () => {
    const deep = `services/payments/internal/${'very-long-directory-name/'.repeat(6)}retry/backoff_policy.c`;
    const rd = {
      sessions: [s('me', { hunks: [h(deep, 10, 5)] }), s('bob', { label: 'bob-codex', hunks: [h(deep, 12, 2)] })],
      overlaps: [
        { a: 'me', b: 'bob', path: deep, severity: 'HIGH' },
        { a: 'me', b: 'bob', path: 'b.c', severity: 'LOW' },
      ],
      decisions: [{ id: 'd', a: 'me', b: 'bob', path: deep, reason: 'overlap', state: 'OPEN', owner: null, jiraKey: 'AIR-14' }],
      plan: { order: [] },
    };
    for (const maxTokens of [80, 100, 150]) {
      const r = brief(rd, { sessionId: 'me', maxTokens });
      const lines = r.text.split('\n');
      assert.ok(r.tokens <= maxTokens, `${r.tokens} > ${maxTokens}`);
      assert.match(lines[1], /^- HIGH services\/…\/retry\/backoff_policy\.c: same lines as bob-codex/, `budget ${maxTokens}`);
    }
    // Room for the whole line: unchanged.
    assert.ok(brief(rd, { sessionId: 'me', maxTokens: 300 }).text.includes(deep));
  });

  test('refs/remotes/<remote>/ branches are normalised like App 1 does', () => {
    assert.equal(brief(radar(), { branch: 'refs/remotes/upstream/feat/AIR-7-retry' }).subject[0], 'alice');
  });
});
