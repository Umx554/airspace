// demo.js — "Load demo scenario" (P5.5, F10): simulated sessions with metadata-only hunks in
// repo `demo/airspace-demo`, analysed by the REAL engine. Jira is never touched for `demo/`
// repos (service.analyse skips the Jira sync), and issue keys use the made-up DEMO project.

export const DEMO_REPO = 'demo/airspace-demo';

const MIN = 60_000;
const BASE = 'd3m0ba5e'.padEnd(40, '0');
const head = (c) => c.repeat(40).slice(0, 40);
// Salted identifier hashes (16 hex) as the CLI would send them: MAX_BACKOFF shared across files.
const ID_MAX_BACKOFF = '9f2c4e1a7b3d5068';
const ID_RETRY_DELAY = '41d7a0c3e95b2f86';

const h = (path, oldStart, oldLen, fp, ids = []) => ({ path, oldStart, oldLen, newStart: oldStart, newLen: oldLen, fp, ids });

/** The scenario: two agents on the same lines (HIGH → decision), a human nearby (MED), one far away. */
export function demoSessions(now) {
  return [
    {
      id: 'demo-alice-claude',
      kind: 'agent',
      label: 'alice-claude',
      issueKey: 'DEMO-12',
      branch: 'feat/DEMO-12-retry-jitter',
      intent: 'Add random jitter to the HTTP retry delay so clients stop retrying in lockstep',
      headSha: head('a1'),
      startedAt: now - 42 * MIN,
      lastSync: now - 2 * MIN,
      hunks: [h('src/http/retry.js', 18, 7, 'a11ce0000000a018', [ID_RETRY_DELAY]), h('src/http/client.js', 40, 3, 'a11ce0000000c040')],
    },
    {
      id: 'demo-bob-codex',
      kind: 'agent',
      label: 'bob-codex',
      issueKey: 'DEMO-14',
      branch: 'feat/DEMO-14-cap-backoff',
      intent: 'Cap exponential backoff at 30 s and make the cap configurable',
      headSha: head('b2'),
      startedAt: now - 30 * MIN,
      lastSync: now - 1 * MIN,
      hunks: [
        h('src/http/retry.js', 22, 2, 'b0b000000000r022', [ID_RETRY_DELAY, ID_MAX_BACKOFF]),
        h('config/defaults.js', 5, 1, 'b0b000000000d005', [ID_MAX_BACKOFF]),
      ],
    },
    {
      id: 'demo-carol',
      kind: 'human',
      label: 'carol',
      issueKey: 'DEMO-15',
      branch: 'fix/DEMO-15-timeout-default',
      intent: 'Raise the default request timeout from 5 s to 10 s',
      headSha: head('c3'),
      startedAt: now - 90 * MIN,
      lastSync: now - 6 * MIN,
      hunks: [h('src/http/client.js', 48, 2, 'ca7010000000c048', [ID_MAX_BACKOFF])],
    },
    {
      id: 'demo-dave-cursor',
      kind: 'agent',
      label: 'dave-cursor',
      issueKey: 'DEMO-20',
      branch: 'feat/DEMO-20-dark-theme',
      intent: 'Dark theme for the settings screen',
      headSha: head('d4'),
      startedAt: now - 15 * MIN,
      lastSync: now - 3 * MIN,
      hunks: [h('src/ui/theme.css', 10, 4, 'da7e00000000t010'), h('docs/README.md', 100, 5, 'da7e00000000r100')],
    },
  ].map((s) => ({ ...s, hunks: s.hunks.map((x) => ({ ...x, fp: x.fp.replace(/[^0-9a-f]/g, '0') })) }));
}

/**
 * Seed the scenario (replacing any earlier one) and run the real engine.
 * @returns {Promise<{repoId:string, decisions:number}>} decisions = OPEN decisions created
 */
export async function loadDemo({ store, service, clock = () => Date.now() }) {
  await store.deleteRepoData(DEMO_REPO);
  const now = clock();
  await store.ensureRepo(DEMO_REPO, { salt: 'demo'.padEnd(32, '0'), now, name: 'Airspace demo' });
  for (const d of demoSessions(now)) {
    const { hunks, lastSync, ...rest } = d;
    await store.upsertSession({
      ...rest,
      repoId: DEMO_REPO,
      accountId: null,
      clientHash: null,
      baseBranch: 'main',
      baseSha: BASE,
      lastSyncSha: rest.headSha,
      dirty: false,
      status: 'active',
      seq: 1,
      lead: null,
      mergedAt: null,
      lastSync,
      heartbeat: lastSync,
      createdAt: rest.startedAt,
      expiredAt: null,
    });
    await store.replaceHunks(d.id, hunks);
  }
  // Unknown activity (FR11): a branch the merge check saw without any Airspace session.
  await store.saveClearance(DEMO_REPO, 'hotfix/manual-patch', head('e5'), { verdict: 'UNKNOWN', reasons: [] }, now - 20 * MIN);
  const r = await service.analyse(DEMO_REPO);
  return { repoId: DEMO_REPO, decisions: r.decisions.filter((x) => x.state === 'OPEN').length };
}

export async function resetDemo({ store }) {
  await store.deleteRepoData(DEMO_REPO);
}
