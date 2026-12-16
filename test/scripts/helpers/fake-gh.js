#!/usr/bin/env node
// Minimal fake `gh` for offline end-to-end tests of scripts/agent.
// State lives in $FAKE_GH_STATE (JSON). Env knobs:
//   FAKE_GH_FAIL=1          every network command fails like a connection error
//   FAKE_GH_RACE_AGENT=x    when a claim is posted, insert an EARLIER claim by agent x (simulated race)
//   FAKE_GH_USER=login      the authenticated user
//   FAKE_GH_REALTIME=1      timestamps follow the real clock (for since/last-seen logic)
import fs from 'node:fs';

const file = process.env.FAKE_GH_STATE;
const me = process.env.FAKE_GH_USER || 'alice';
const args = process.argv.slice(2);
const load = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (s) => fs.writeFileSync(file, JSON.stringify(s, null, 2));
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = (msg, code = 1) => {
  process.stderr.write(msg + '\n');
  process.exit(code);
};

if (args[0] === '--version') process.exit(0);
if (args[0] === 'auth') process.exit(0);
if (process.env.FAKE_GH_FAIL === '1') fail('error connecting to api.github.com');

const s = load();
s.clock = s.clock || Date.parse('2026-12-16T10:00:00Z');
const tick = () => new Date((s.clock = process.env.FAKE_GH_REALTIME === '1' ? Math.max(s.clock + 1, Date.now()) : s.clock + 1000)).toISOString().replace(/\.\d{3}Z$/, 'Z');
const issueOf = (n) => s.issues.find((i) => i.number === Number(n)) || fail(`GraphQL: Could not resolve to an Issue with the number of ${n}.`);

const [cmd, sub, num] = args;
if (cmd === 'issue' && sub === 'view') {
  const i = issueOf(num);
  process.stdout.write(JSON.stringify({
    number: i.number, title: i.title, state: i.state, url: `https://github.com/o/r/issues/${i.number}`,
    assignees: i.assignees.map((login) => ({ login })), labels: i.labels.map((name) => ({ name })),
    comments: i.comments.map((c) => ({ id: c.id, author: { login: c.login }, body: c.body, createdAt: c.createdAt })),
  }));
} else if (cmd === 'issue' && sub === 'comment') {
  const i = issueOf(num);
  const body = fs.readFileSync(0, 'utf8');
  const race = process.env.FAKE_GH_RACE_AGENT;
  const at = tick();
  if (race && /"type":"claim"/.test(body)) {
    const earlier = new Date(Date.parse(at) - 500).toISOString().replace(/\.\d{3}Z$/, 'Z');
    i.comments.push({ id: `IC_${s.clock}_r`, login: 'rival', createdAt: earlier, body: `[agent:${race}] claim\n\n<!-- agent-msg v1 {"agent":"${race}","type":"claim","issue":${i.number}} -->` });
  }
  i.comments.push({ id: `IC_${s.clock}`, login: me, createdAt: at, body });
  i.updatedAt = at;
  save(s);
  process.stdout.write(`https://github.com/o/r/issues/${i.number}#issuecomment-${s.clock}\n`);
} else if (cmd === 'issue' && sub === 'edit') {
  const i = issueOf(num);
  const list = (n) => args.flatMap((a, k) => (a === n ? args[k + 1].split(',') : []));
  for (const l of list('--add-label')) {
    if (!s.labels.includes(l)) fail(`'${l}' not found`);
    if (!i.labels.includes(l)) i.labels.push(l);
  }
  for (const l of list('--remove-label')) {
    if (!s.labels.includes(l)) fail(`'${l}' not found`);
    i.labels = i.labels.filter((x) => x !== l);
  }
  for (const a of list('--add-assignee')) if (!i.assignees.includes(a === '@me' ? me : a)) i.assignees.push(a === '@me' ? me : a);
  for (const a of list('--remove-assignee')) i.assignees = i.assignees.filter((x) => x !== (a === '@me' ? me : a));
  i.updatedAt = tick();
  save(s);
} else if (cmd === 'issue' && sub === 'list') {
  const label = opt('--label');
  const xs = s.issues.filter((i) => i.state === 'OPEN' && (!label || i.labels.includes(label)));
  process.stdout.write(JSON.stringify(xs.map((i) => ({ number: i.number, title: i.title, assignees: i.assignees.map((login) => ({ login })), labels: i.labels.map((name) => ({ name })) }))));
} else if (cmd === 'api') {
  const url = new URL(`https://x/${args[1]}`);
  const since = url.searchParams.get('since') || '';
  const rest = (i) => ({
    number: i.number, title: i.title, state: i.state.toLowerCase(), created_at: i.createdAt || '2026-12-01T00:00:00Z', updated_at: i.updatedAt || '2026-12-01T00:00:00Z',
    closed_at: null, user: { login: 'owner' }, labels: i.labels.map((name) => ({ name })), assignees: i.assignees.map((login) => ({ login })),
  });
  if (/\/issues\/comments$/.test(url.pathname)) {
    const cs = s.issues.flatMap((i) => i.comments.map((c) => ({ id: c.id, issue_url: `https://api.github.com/repos/o/r/issues/${i.number}`, body: c.body, user: { login: c.login }, created_at: c.createdAt, updated_at: c.createdAt })));
    process.stdout.write(JSON.stringify(cs.filter((c) => c.updated_at >= since)));
  } else if (/\/issues$/.test(url.pathname)) {
    const label = url.searchParams.get('labels');
    process.stdout.write(JSON.stringify(s.issues.filter((i) => (!label || i.labels.includes(label)) && (!since || (i.updatedAt || '') >= since)).map(rest)));
  } else if (/\/actions\/runs$/.test(url.pathname)) {
    process.stdout.write(JSON.stringify({ workflow_runs: [] }));
  } else fail(`HTTP 404: fake gh has no route ${url.pathname}`);
} else {
  fail(`fake gh: unsupported command ${args.join(' ')}`);
}
