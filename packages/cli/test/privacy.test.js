// P7.3 privacy payload audit (D5, TESTING.md rule 5): run the real CLI (bin.js subprocesses and
// the git hooks `init` installs, driven by real `git commit` / `git push`) against the mock
// server, in a repo whose source is full of secret-looking strings and distinctive identifiers.
// Every request the server receives (method, route, query, headers, body) is captured and
// checked two ways:
//   1. no source token (from any version of any file) appears anywhere in it;
//   2. every string value is one of the allowed kinds: a path, a SHA, a salted 16-hex hash,
//      a hex fingerprint, a session id, an enum, or the session's own branch/label/intent/issue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { METADATA_FIELDS } from '@airspace/engine';
import { HAS_GIT, makeOrigin, tmpDir, startMock, sh, write, read, editLines, cleanEnv } from './helpers.js';

const skip = !HAS_GIT && 'git not installed';
const BIN = path.join(import.meta.dirname, '..', 'src', 'bin.js');
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };

const BRANCH = 'feat/AIR-9-refunds';
const LABEL = 'priv-claude';
const INTENT = 'tidy the refunds flow';

// Distinctive, secret-looking content: none of it may ever reach the server.
const SECRETS = [
  'sk_fake_4eC39HqLyjWDarjtT1zdp7dc',
  'wJalrFAKEFAKE/K7MDENG/bPxRfiCYNOTAKEY',
  'correct-horse-battery-staple-42',
  'FAKEKEYIDIOSFODNN7EX',
  'computeRefundLedgerQuux',
  'reconcileShadowBalance',
  'PROJECT_NIGHTJAR',
  'customerAccountNumber',
  'retry_budget_with_jitter_zx9',
  'line_10_secret_',
  'TOP_SECRET_REMOVED_LINE',
];

const PAYMENTS_TS = `// Internal: rotate before launch. Ask ops about PROJECT_NIGHTJAR.
export const STRIPE_LIVE_KEY = "sk_fake_4eC39HqLyjWDarjtT1zdp7dc";
const AWS_ACCESS_KEY_ID = "FAKEKEYIDIOSFODNN7EX";
export function computeRefundLedgerQuux(customerAccountNumber) {
  const awsSecretAccessKey = "wJalrFAKEFAKE/K7MDENG/bPxRfiCYNOTAKEY";
  return reconcileShadowBalance(customerAccountNumber, awsSecretAccessKey, AWS_ACCESS_KEY_ID);
}
`;
const ENV_FILE = 'DATABASE_PASSWORD=correct-horse-battery-staple-42\nSESSION_SIGNING_SALT=zebra_quartz_lantern_77\n';

/** The real CLI binary in a subprocess (never blocks this process, where the mock lives). */
function bin(args, { cwd, env, input = '' }) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 30_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, out: stdout, err: stderr }),
    );
    child.stdin.end(input);
  });
}

const gitAsync = (cwd, args, env) =>
  new Promise((resolve, reject) =>
    execFile('git', args, { cwd, env, encoding: 'utf8' }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve({ stdout, stderr }))),
  );

/** Wait until the mock saw no new request for `quietMs` (detached background syncs). */
async function settle(m, quietMs = 1500, maxMs = 20_000) {
  const t0 = Date.now();
  let n = -1;
  let since = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (m.requests.length !== n) {
      n = m.requests.length;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Word-like tokens of a text (identifiers, literals, words ≥ 6 chars). */
const tokensOf = (text) => text.match(/[A-Za-z_][A-Za-z0-9_]{5,}/g) ?? [];

/** Every git-tracked or working-tree text a request could have leaked, base and head versions. */
function allSourceTexts(repo, baseSha) {
  const texts = [];
  for (const f of sh(repo, ['ls-tree', '-r', '--name-only', baseSha]).split('\n').filter(Boolean)) texts.push(sh(repo, ['show', `${baseSha}:${f}`]));
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === '.airspace.json') continue; // tooling, not source
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else texts.push(fs.readFileSync(p, 'latin1'));
    }
  };
  walk(repo);
  return texts;
}

const HEX16 = /^[0-9a-f]{16}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SESSION_FIELDS = ['id', 'kind', 'label', 'issueKey', 'intent', 'branch', 'remoteBranch', 'baseBranch', 'baseSha', 'headSha', 'dirty', 'startedAt'];

/** Assert every value in one request body is metadata of an allowed kind. */
function assertMetadataOnly(route, body, { paths, repoId, sessionIds }) {
  const where = (k) => `${route} ${k}`;
  const isPath = (v) => typeof v === 'string' && paths.has(v);
  const isBranch = (v) => v === BRANCH || v === 'main';
  const isSha = (v) => v === null || SHA40.test(v);
  if (route === '/ingest') {
    assert.deepEqual(Object.keys(body).sort(), ['full', 'hunks', 'prevSeq', 'repoId', 'seq', 'session'], where('keys'));
    assert.equal(body.repoId, repoId);
    assert.ok(Number.isInteger(body.seq) && Number.isInteger(body.prevSeq) && typeof body.full === 'boolean');
    const s = body.session;
    for (const k of Object.keys(s)) assert.ok(SESSION_FIELDS.includes(k), where(`session.${k}`));
    assert.match(s.id, UUID);
    sessionIds.add(s.id);
    assert.ok(['agent', 'human'].includes(s.kind));
    assert.equal(s.label, LABEL);
    assert.ok(s.intent === '' || s.intent === INTENT, where(`intent ${s.intent}`));
    assert.ok(s.issueKey === null || s.issueKey === 'AIR-9');
    assert.ok(isBranch(s.branch) && isBranch(s.baseBranch) && (s.remoteBranch === undefined || isBranch(s.remoteBranch)));
    assert.ok(isSha(s.baseSha) && isSha(s.headSha), where('session SHAs'));
    assert.equal(typeof s.dirty, 'boolean');
    assert.ok(Number.isFinite(s.startedAt));
    assert.deepEqual(Object.keys(body.hunks).sort(), ['remove', 'upsert']);
    for (const h of body.hunks.upsert) {
      for (const k of Object.keys(h)) assert.ok(METADATA_FIELDS.includes(k), where(`hunk field ${k}`));
      assert.ok(isPath(h.path), where(`path ${h.path}`));
      if (h.oldPath !== undefined) assert.ok(isPath(h.oldPath), where(`oldPath ${h.oldPath}`));
      for (const k of ['oldStart', 'oldLen', 'newStart', 'newLen']) assert.ok(Number.isInteger(h[k]) && h[k] >= 0, where(k));
      if (h.fp !== undefined && h.fp !== null) assert.match(h.fp, /^[0-9a-f]{1,64}$/, where('fp'));
      for (const id of h.ids ?? []) assert.match(id, HEX16, where('ids'));
      for (const k of ['ws', 'binary', 'rename']) if (h[k] !== undefined) assert.equal(typeof h[k], 'boolean', where(k));
    }
    for (const r of body.hunks.remove) {
      assert.deepEqual(Object.keys(r).sort(), ['oldStart', 'path'], where('remove keys'));
      assert.ok(isPath(r.path) && Number.isInteger(r.oldStart));
    }
  } else if (route === '/heartbeat') {
    assert.deepEqual(Object.keys(body).sort(), ['repoId', 'sessionId'], where('keys'));
    assert.equal(body.repoId, repoId);
    assert.match(body.sessionId, UUID);
  } else if (route === '/clear') {
    for (const k of Object.keys(body)) assert.ok(['repoId', 'branch', 'headSha'].includes(k), where(`key ${k}`));
    assert.equal(body.repoId, repoId);
    assert.ok(isBranch(body.branch));
    assert.match(body.headSha, SHA40);
  } else {
    assert.fail(`unexpected body on ${route}`);
  }
}

test('privacy audit: everything the real CLI sends is metadata, no source ever leaves', { skip, timeout: 120_000 }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const o = makeOrigin();
  const base = o.clone('seed2');
  // Base version also carries secrets that the branch deletes (removed lines must not leak either).
  write(base, 'src/ledger.js', `export const legacy = 1;\nconst TOP_SECRET_REMOVED_LINE = "pw_9f8e7d6c5b4a";\nexport const keep = 2;\n`);
  sh(base, ['add', '-A']);
  sh(base, ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-qm', 'ledger']);
  sh(base, ['push', '-q', 'origin', 'HEAD:main']);

  const repo = o.clone('priv', BRANCH);
  const configDir = tmpDir('airspace-priv-');
  const env = {
    ...cleanEnv(),
    ...GIT_ENV,
    AIRSPACE_CONFIG_DIR: configDir,
    AIRSPACE_KIND: 'agent',
    AIRSPACE_LABEL: LABEL,
    AIRSPACE_SYNC_INTERVAL_MS: '0',
  };
  // init with the real git hooks (post-commit/post-checkout/pre-push), token on stdin.
  const init = await bin(['init', '--server', url, '--token-stdin', '--no-claude', '--repo-id', 'local/origin'], { cwd: repo, env, input: 'tok-alpha-123456' });
  assert.equal(init.code, 0, init.err);
  const baseSha = sh(repo, ['rev-parse', 'HEAD']);

  // Work: a new file full of secrets, a .env file, edits to existing code, a rename, a deletion,
  // a removed secret line, a binary file.
  write(repo, 'src/payments.ts', PAYMENTS_TS);
  write(repo, '.env.production', ENV_FILE);
  editLines(repo, 'src/engine.c', 10, 12, ['int computeRefundLedgerQuux_c = reconcileShadowBalance(3);']);
  write(repo, 'src/util.py', read(repo, 'src/util.py').replace('retry_budget', 'retry_budget_with_jitter_zx9'));
  write(repo, 'src/ledger.js', 'export const legacy = 1;\nexport const keep = 2;\n');
  fs.mkdirSync(path.join(repo, 'conf'), { recursive: true });
  sh(repo, ['mv', 'config.yaml', 'conf/settings.yaml']);
  fs.writeFileSync(path.join(repo, 'assets.bin'), Buffer.concat([Buffer.from([0, 0, 1]), Buffer.from('sk_fake_4eC39HqLyjWDarjtT1zdp7dc')]));

  // Every command and hook that talks to the server.
  let r = await bin(['intent', INTENT, '--issue', 'AIR-9'], { cwd: repo, env });
  assert.equal(r.code, 0, r.err);
  r = await bin(['sync', '--force'], { cwd: repo, env });
  assert.equal(r.code, 0, r.err);
  assert.equal((await bin(['status'], { cwd: repo, env })).code, 0);
  assert.equal((await bin(['radar', '--force'], { cwd: repo, env })).code, 0);
  assert.equal((await bin(['heartbeat'], { cwd: repo, env })).code, 0);
  await bin(['clearance'], { cwd: repo, env });
  // Claude Code hooks: their stdin carries source (old_string/new_string); it must stay local.
  const toolInput = JSON.stringify({
    tool_name: 'Edit',
    cwd: repo,
    tool_input: { file_path: path.join(repo, 'src/payments.ts'), old_string: 'const AWS_ACCESS_KEY_ID = "FAKEKEYIDIOSFODNN7EX";', new_string: 'const AWS_ACCESS_KEY_ID = process.env.PROJECT_NIGHTJAR;' },
  });
  assert.equal((await bin(['hook-pre-edit'], { cwd: repo, env, input: toolInput })).code, 0);
  assert.equal((await bin(['hook-post-edit'], { cwd: repo, env, input: toolInput })).code, 0);
  // Real git: commit (post-commit hook → background sync) and push (pre-push hook → forced sync).
  await gitAsync(repo, ['add', '-A'], env);
  await gitAsync(repo, ['commit', '-qm', 'refunds: wire up computeRefundLedgerQuux'], env);
  await settle(m);
  await gitAsync(repo, ['push', '-q', 'origin', 'HEAD'], env);
  await settle(m);
  r = await bin(['sync', '--force'], { cwd: repo, env }); // clean, after the push: delta/heartbeat
  assert.equal(r.code, 0, r.err);
  await settle(m, 500);

  const byRoute = (route) => m.requests.filter((x) => x.route === route);
  assert.ok(byRoute('/ingest').length >= 2, 'ingests seen');
  assert.ok(byRoute('/radar').length >= 1, 'radar seen');
  assert.ok(byRoute('/heartbeat').length >= 1, 'heartbeat seen');
  assert.ok(byRoute('/clear').length >= 1, 'clear seen');
  for (const x of m.requests) assert.ok(['/ingest', '/radar', '/heartbeat', '/clear'].includes(x.route), `unexpected route ${x.route}`);

  // The hunks did carry the changed work (else this audit proves nothing).
  const ingests = byRoute('/ingest').map((x) => JSON.parse(x.body));
  const sentPaths = new Set(ingests.flatMap((b) => b.hunks.upsert.map((h) => h.path)));
  for (const p of ['src/payments.ts', '.env.production', 'src/engine.c', 'src/util.py', 'src/ledger.js', 'conf/settings.yaml', 'assets.bin']) {
    assert.ok(sentPaths.has(p), `hunk for ${p} sent`);
  }
  assert.ok(ingests.some((b) => b.hunks.upsert.some((h) => h.ids?.length)), 'identifier hashes were sent');

  // 1. No source token anywhere in any request (method, route, query, headers, body).
  const paths = new Set([...sentPaths, 'config.yaml', 'src/engine.c', 'src/util.py', 'src/ledger.js', 'package-lock.json']);
  const allowedWords = new Set(
    [...paths, ...SESSION_FIELDS, ...METADATA_FIELDS, 'repoId', 'sessionId', 'prevSeq', 'upsert', 'remove', BRANCH, LABEL, INTENT, 'local/origin', 'AIR-9', 'airspace-cli/0.1', 'application/json', 'Bearer', 'tok-alpha-123456']
      .flatMap((s) => tokensOf(s)),
  );
  const needles = new Set(allSourceTexts(repo, baseSha).flatMap(tokensOf).filter((w) => !allowedWords.has(w)));
  for (const s of SECRETS) for (const w of allowedWords) assert.ok(!w.includes(s), `secret ${s} is not an allowed word`);
  assert.ok(needles.size > 80, `${needles.size} needles`);
  for (const x of m.requests) {
    const wire = JSON.stringify({ method: x.method, route: x.route, query: x.query, headers: x.requestHeaders, body: x.body });
    for (const s of SECRETS) assert.ok(!wire.includes(s), `${x.route} leaked secret "${s}"`);
    for (const w of needles) assert.ok(!wire.includes(w), `${x.route} leaked source token "${w}"`);
  }

  // 2. Every value is an allowed kind of metadata.
  const sessionIds = new Set();
  for (const x of m.requests) {
    for (const k of Object.keys(x.requestHeaders)) {
      assert.ok(['host', 'connection', 'authorization', 'accept', 'user-agent', 'content-type', 'content-length', 'accept-encoding', 'accept-language', 'sec-fetch-mode'].includes(k), `header ${k}`);
    }
    assert.equal(x.requestHeaders.authorization, 'Bearer tok-alpha-123456');
    if (x.route === '/radar') {
      assert.equal(x.method, 'GET');
      assert.equal(x.body, '');
      const q = new URLSearchParams(x.query);
      for (const k of q.keys()) assert.ok(['repo', 'since'].includes(k), `query ${k}`);
      assert.equal(q.get('repo'), 'local/origin');
      continue;
    }
    assert.equal(x.method, 'POST');
    assert.equal(x.query, '');
    assertMetadataOnly(x.route, JSON.parse(x.body), { paths, repoId: 'local/origin', sessionIds });
  }
  assert.equal(sessionIds.size, 1, 'one session for one branch');
});

test('privacy: the mock server (App 1 contract) refuses a hunk that carries source lines', { skip }, async (t) => {
  const { m, url } = await startMock();
  t.after(() => m.close());
  const res = await fetch(`${url}/ingest`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-alpha-123456', 'content-type': 'application/json' },
    body: JSON.stringify({
      repoId: 'local/x',
      session: { id: 's1', kind: 'agent', label: 'l', intent: '', branch: 'f', baseBranch: 'main', baseSha: null, headSha: null, dirty: false, startedAt: 1 },
      seq: 1,
      prevSeq: 0,
      full: true,
      hunks: { upsert: [{ path: 'a.js', oldStart: 1, oldLen: 1, newStart: 1, newLen: 1, added: ['const key = "sk_fake_x";'] }], remove: [] },
    }),
  });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /hunk\.added not allowed/);
});
