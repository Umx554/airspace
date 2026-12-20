// Mock resolver responses matching the Phase 5 UI contract exactly. Used by the frontend
// helper tests and handy for local previews. Plain JS, no I/O.

export const NOW = 1766325600000; // a fixed epoch so tests are deterministic

const min = 60 * 1000;

export const refA = { id: 's-a', label: 'claude-checkout', branch: 'feat/checkout-tax', issueKey: 'DEMO-1', kind: 'agent', intent: 'Add VAT to the checkout total' };
export const refB = { id: 's-b', label: 'alice', branch: 'fix/rounding', issueKey: 'DEMO-2', kind: 'human', intent: 'Round prices to 2 decimals before summing' };
export const refC = { id: 's-c', label: 'cursor-auth', branch: 'feat/session-ttl', issueKey: 'DEMO-3', kind: 'agent', intent: 'Shorten login session TTL' };

export const mockRepos = {
  ok: true,
  repos: [
    { repoId: 'demo/airspace-demo', sessions: 3, openDecisions: 1 },
    { repoId: 'acme/shop', sessions: 0, openDecisions: 0 },
  ],
  demo: true,
};

export const mockReposEmpty = { ok: true, repos: [], demo: false };

export const openDecision = {
  id: 'd-1',
  state: 'OPEN',
  path: 'src/checkout/total.js',
  lines: '18-24',
  a: refA,
  b: refB,
  jiraKey: null,
  owner: { accountId: 'acc-1', displayName: 'Alice Example' },
  choice: null,
  note: null,
  staleReason: null,
  escalated: false,
  createdAt: NOW - 12 * min,
  decidedAt: null,
  options: [
    { choice: 'A_FIRST', label: 'claude-checkout (feat/checkout-tax) merges first' },
    { choice: 'B_FIRST', label: 'alice (fix/rounding) merges first' },
    { choice: 'BOTH', label: 'Keep both, coordinate' },
  ],
};

export const staleDecision = {
  ...openDecision,
  id: 'd-2',
  state: 'STALE',
  path: 'src/auth/session.js',
  lines: '40-40',
  a: refC,
  b: refB,
  jiraKey: 'DEMO-9',
  owner: null,
  choice: 'A_FIRST',
  note: 'auth first',
  staleReason: 'The lines changed after the decision was made',
  escalated: true,
  createdAt: NOW - 3 * 60 * min,
  decidedAt: NOW - 2 * 60 * min,
  options: [
    { choice: 'A_FIRST', label: 'cursor-auth (feat/session-ttl) merges first' },
    { choice: 'B_FIRST', label: 'alice (fix/rounding) merges first' },
  ],
};

export const decidedDecision = {
  ...openDecision,
  id: 'd-3',
  state: 'DECIDED',
  choice: 'BOTH',
  note: 'pairing on it',
  decidedAt: NOW - 5 * min,
};

export const mockOverview = {
  ok: true,
  repoId: 'demo/airspace-demo',
  generatedAt: NOW - 20 * 1000,
  sessions: [
    { ...refA, status: 'active', lastSeen: NOW - 30 * 1000, headSha: 'a1b2c3d4e5f6', synced: true, files: 3 },
    { ...refB, status: 'active', lastSeen: NOW - 4 * min, headSha: 'f6e5d4c3b2a1', synced: false, files: 1 },
    { ...refC, status: 'expired', lastSeen: NOW - 3 * 60 * min, headSha: null, synced: true, files: 2 },
  ],
  overlaps: [
    { id: 'o-2', severity: 'POSSIBLE', path: 'src/checkout/total.js', pathB: 'src/cart/price.js', a: refA, b: refB, linesA: '18-24', linesB: '5-9', decisionId: null },
    { id: 'o-1', severity: 'HIGH', path: 'src/checkout/total.js', pathB: null, a: refA, b: refB, linesA: '18-24', linesB: '22-23', decisionId: 'd-1' },
    { id: 'o-3', severity: 'LOW', path: 'README.md', pathB: null, a: refA, b: refC, linesA: '1-3', linesB: '80-90', decisionId: null },
  ],
  decisions: [openDecision],
  plan: {
    steps: [
      { position: 1, session: refA, blockedBy: [], reason: 'none' },
      { position: 2, session: refB, blockedBy: [refA], reason: 'heuristic' },
    ],
  },
  unknown: [{ branch: 'hotfix/prices', lastPushAt: NOW - 10 * min, note: 'Pushed without an Airspace session' }],
};

export const mockOverviewEmpty = {
  ok: true,
  repoId: 'acme/shop',
  generatedAt: NOW,
  sessions: [],
  overlaps: [],
  decisions: [],
  plan: { steps: [] },
  unknown: [],
};

export const mockIssue = {
  ...mockOverview,
  issueKey: 'DEMO-1',
  sessions: mockOverview.sessions.filter((s) => s.issueKey === 'DEMO-1'),
  overlaps: mockOverview.overlaps.filter((o) => o.a.issueKey === 'DEMO-1' || o.b.issueKey === 'DEMO-1'),
};

export const mockIssueEmpty = { ...mockOverviewEmpty, issueKey: 'DEMO-77' };

export const mockDecideResult = { ok: true, decision: { ...openDecision, state: 'DECIDED', choice: 'A_FIRST', decidedAt: NOW } };

export const mockTokens = {
  ok: true,
  clients: [
    { hash: 'h1', label: 'Alice laptop', repoId: 'acme/shop', createdAt: NOW - 2 * 24 * 60 * min, lastUsedAt: NOW - 5 * min, revoked: false },
    { hash: 'h2', label: 'old CI', repoId: 'acme/shop', createdAt: NOW - 9 * 24 * 60 * min, lastUsedAt: null, revoked: true },
  ],
};

export const mockIssueToken = {
  ok: true,
  token: 'as_example_not_a_real_token',
  client: { hash: 'h3', label: 'Bob desktop', repoId: 'acme/shop', createdAt: NOW, lastUsedAt: null, revoked: false },
};

export const mockSettings = {
  ok: true,
  settings: { noiseGlobs: ['package-lock.json', '**/*.snap'], sessionTimeoutMin: 30, staleAfterMin: 60, unknownPolicy: 'ALLOW' },
};

export const mockAdminOnly = { ok: false, error: 'admin only' };

export const mockLoadDemo = { ok: true, repoId: 'demo/airspace-demo', decisions: 1 };
export const mockResetDemo = { ok: true };
