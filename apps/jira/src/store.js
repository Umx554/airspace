// store.js — data access over Forge SQL (ARCHITECTURE §8). Metadata only (D5): paths, ranges,
// fingerprints and salted identifier hashes; never source lines.
//
// Writes are batched into multi-row statements (D23); upserts use ON DUPLICATE KEY UPDATE.

import { createHash } from 'node:crypto';

const BATCH = 200; // rows per multi-row statement (well under the 1 MiB query limit)

const json = (v) => (v == null ? null : JSON.stringify(v));
const parse = (s, fallback = null) => {
  if (s == null || s === '') return fallback;
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
};
const num = (v) => (v == null ? null : Number(v));
const bool = (v) => v === true || v === 1 || v === '1';
const chunks = (arr, n = BATCH) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};
const placeholders = (cols) => `(${cols.map(() => '?').join(', ')})`;
const updates = (cols) => cols.map((c) => `${c} = VALUES(${c})`).join(', ');

export const overlapId = (o) =>
  createHash('sha256').update(`${o.a}\0${o.b}\0${o.path}\0${o.pathB ?? ''}`).digest('hex').slice(0, 32);

const SESSION_COLS = [
  'id', 'repo_id', 'actor_type', 'actor_label', 'account_id', 'client_hash', 'issue_key', 'branch', 'base_branch',
  'base_sha', 'head_sha', 'last_sync_sha', 'dirty', 'intent', 'status', 'seq', 'lead_account', 'started_at',
  'merged_at', 'last_sync', 'heartbeat', 'created_at', 'expired_at',
];
const HUNK_COLS = [
  'session_id', 'path', 'old_start', 'old_path', 'old_len', 'new_start', 'new_len', 'fp', 'ids', 'ws', 'is_binary',
  'is_rename',
];
const DECISION_COLS = [
  'id', 'repo_id', 'a_session', 'b_session', 'path', 'reason', 'a_fp', 'b_fp', 'status', 'owner_account', 'jira_key',
  'choice', 'reask_count', 'escalated', 'data', 'updated',
];
const OVERLAP_COLS = ['id', 'repo_id', 'a_session', 'b_session', 'path', 'path_b', 'severity', 'action', 'a_fp', 'b_fp', 'updated'];

/** Row → session object in the wire/engine vocabulary. */
export function sessionFromRow(r) {
  return {
    id: r.id,
    repoId: r.repo_id,
    kind: r.actor_type ?? 'agent',
    label: r.actor_label ?? null,
    accountId: r.account_id ?? null,
    clientHash: r.client_hash ?? null,
    issueKey: r.issue_key ?? null,
    branch: r.branch ?? null,
    baseBranch: r.base_branch ?? null,
    baseSha: r.base_sha ?? null,
    headSha: r.head_sha ?? null,
    lastSyncSha: r.last_sync_sha ?? null,
    dirty: bool(r.dirty),
    intent: r.intent ?? '',
    status: r.status ?? 'active',
    seq: num(r.seq) ?? 0,
    lead: r.lead_account ?? null,
    startedAt: num(r.started_at),
    mergedAt: num(r.merged_at),
    lastSync: num(r.last_sync),
    heartbeat: num(r.heartbeat),
    createdAt: num(r.created_at),
    expiredAt: num(r.expired_at),
  };
}

function sessionToRow(s) {
  return [
    s.id, s.repoId, s.kind ?? 'agent', s.label ?? null, s.accountId ?? null, s.clientHash ?? null, s.issueKey ?? null,
    s.branch ?? null, s.baseBranch ?? null, s.baseSha ?? null, s.headSha ?? null, s.lastSyncSha ?? null, !!s.dirty,
    s.intent ?? '', s.status ?? 'active', s.seq ?? 0, s.lead ?? null, s.startedAt ?? null, s.mergedAt ?? null,
    s.lastSync ?? null, s.heartbeat ?? null, s.createdAt ?? null, s.expiredAt ?? null,
  ];
}

/** Row → metadata hunk (only fields that were set, as the client sent them). */
export function hunkFromRow(r) {
  const h = { path: r.path };
  if (r.old_path != null) h.oldPath = r.old_path;
  h.oldStart = Number(r.old_start);
  h.oldLen = num(r.old_len) ?? 0;
  h.newStart = num(r.new_start) ?? 0;
  h.newLen = num(r.new_len) ?? 0;
  if (r.fp != null) h.fp = r.fp;
  h.ids = parse(r.ids, []);
  if (bool(r.ws)) h.ws = true;
  if (bool(r.is_binary)) h.binary = true;
  if (bool(r.is_rename)) h.rename = true;
  return h;
}

function hunkToRow(sessionId, h) {
  return [
    sessionId, String(h.path), Number(h.oldStart) || 0, h.oldPath ?? null, Number(h.oldLen) || 0,
    Number(h.newStart) || 0, Number(h.newLen) || 0, h.fp ?? null, json(Array.isArray(h.ids) ? h.ids : []), !!h.ws,
    !!h.binary, !!h.rename,
  ];
}

/** Stored decision: the engine object lives in `data`; columns mirror it for queries. */
export function decisionFromRow(r) {
  const d = parse(r.data, null) ?? {
    id: r.id,
    a: r.a_session,
    b: r.b_session,
    path: r.path,
    reason: r.reason,
    state: r.status,
    pinned: { a: parse(r.a_fp, []), b: parse(r.b_fp, []) },
    reasks: [],
  };
  d.jiraKey = r.jira_key ?? null;
  return d;
}

function decisionToRow(repoId, d, now) {
  const { jiraKey, ...data } = d;
  return [
    d.id, repoId, d.a, d.b, d.path ?? '', d.reason ?? 'overlap', json(d.pinned?.a ?? []), json(d.pinned?.b ?? []),
    d.state, d.owner ?? null, jiraKey ?? null, d.choice ?? null, (d.reasks ?? []).length, !!d.escalated, json(data), now,
  ];
}

export function createStore(exec) {
  async function insertMany(table, cols, rows, onDup) {
    for (const part of chunks(rows)) {
      if (!part.length) continue;
      const q = `INSERT INTO ${table} (${cols.join(', ')}) VALUES ${part.map(() => placeholders(cols)).join(', ')}${
        onDup ? ` ON DUPLICATE KEY UPDATE ${onDup}` : ''
      }`;
      await exec(q, part.flat());
    }
  }

  return {
    exec,

    // ---- repos ----
    async getRepo(id) {
      const rows = await exec('SELECT id, name, salt, codeowners, project_key, created_at FROM repos WHERE id = ?', [id]);
      const r = rows[0];
      return r ? { id: r.id, name: r.name, salt: r.salt, codeowners: r.codeowners, projectKey: r.project_key, createdAt: num(r.created_at) } : null;
    },
    /** Create the repo with a fresh salt unless it exists (race-safe: the first insert wins). */
    async ensureRepo(id, { salt, now, name = null }) {
      const existing = await this.getRepo(id);
      if (existing) return existing;
      await exec(
        'INSERT INTO repos (id, name, salt, created_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id',
        [id, name, salt, now],
      );
      return this.getRepo(id);
    },
    async listRepoIds() {
      const rows = await exec('SELECT id FROM repos', []);
      return rows.map((r) => r.id);
    },
    async setProjectKey(id, key) {
      await exec('UPDATE repos SET project_key = ? WHERE id = ?', [key, id]);
    },

    // ---- clients (token hashes only; the plaintext token is never stored) ----
    async insertClient({ tokenHash, accountId = null, repoId = null, label = null, now }) {
      await exec('INSERT INTO clients (token_hash, account_id, repo_id, label, created_at) VALUES (?, ?, ?, ?, ?)', [
        tokenHash, accountId, repoId, label, now,
      ]);
    },
    async deleteClient(tokenHash) {
      const r = await exec('DELETE FROM clients WHERE token_hash = ?', [tokenHash]);
      return Number(r?.affectedRows ?? 0);
    },
    async listClients(repoId) {
      const rows = repoId
        ? await exec('SELECT token_hash, account_id, repo_id, label, created_at FROM clients WHERE repo_id = ? ORDER BY created_at', [repoId])
        : await exec('SELECT token_hash, account_id, repo_id, label, created_at FROM clients ORDER BY created_at', []);
      return rows.map((r) => ({ hash: r.token_hash, accountId: r.account_id, repoId: r.repo_id, label: r.label, createdAt: num(r.created_at) }));
    },

    // ---- sessions ----
    async getSession(id) {
      const rows = await exec(`SELECT ${SESSION_COLS.join(', ')} FROM sessions WHERE id = ?`, [id]);
      return rows[0] ? sessionFromRow(rows[0]) : null;
    },
    async listSessions(repoId) {
      const rows = await exec(`SELECT ${SESSION_COLS.join(', ')} FROM sessions WHERE repo_id = ? ORDER BY id`, [repoId]);
      return rows.map(sessionFromRow);
    },
    async upsertSession(s) {
      await insertMany('sessions', SESSION_COLS, [sessionToRow(s)], updates(SESSION_COLS.filter((c) => c !== 'id')));
    },
    async touchHeartbeat(id, now) {
      await exec('UPDATE sessions SET heartbeat = ? WHERE id = ?', [now, id]);
    },
    async markMerged(id, now) {
      await exec("UPDATE sessions SET status = 'merged', merged_at = ? WHERE id = ?", [now, id]);
    },
    /** Active sessions whose last heartbeat is older than `cutoff` → expired. Returns their ids. */
    async expireSessions(cutoff, now) {
      // The simulated demo scenario (repo `demo/…`, P5.5) never expires; Reset demo removes it.
      const rows = await exec(
        "SELECT id, repo_id FROM sessions WHERE status = 'active' AND heartbeat < ? AND repo_id NOT LIKE 'demo/%'",
        [cutoff],
      );
      if (!rows.length) return [];
      for (const part of chunks(rows)) {
        await exec(`UPDATE sessions SET status = 'expired', expired_at = ? WHERE id IN (${part.map(() => '?').join(', ')})`, [
          now,
          ...part.map((r) => r.id),
        ]);
      }
      return rows.map((r) => ({ id: r.id, repoId: r.repo_id }));
    },
    /** Delete expired/merged sessions (and their hunks) that ended before `cutoff`. */
    async purgeSessions(cutoff) {
      const rows = await exec(
        "SELECT id, repo_id FROM sessions WHERE (status = 'expired' AND expired_at < ?) OR (status = 'merged' AND merged_at < ?)",
        [cutoff, cutoff],
      );
      for (const part of chunks(rows)) {
        const ph = part.map(() => '?').join(', ');
        const ids = part.map((r) => r.id);
        await exec(`DELETE FROM hunks WHERE session_id IN (${ph})`, ids);
        await exec(`DELETE FROM sessions WHERE id IN (${ph})`, ids);
      }
      return rows.map((r) => ({ id: r.id, repoId: r.repo_id }));
    },

    // ---- hunks ----
    async replaceHunks(sessionId, hunks) {
      await exec('DELETE FROM hunks WHERE session_id = ?', [sessionId]);
      await this.upsertHunks(sessionId, hunks);
    },
    async upsertHunks(sessionId, hunks) {
      // Last write wins inside one batch (the PK is session+path+oldStart).
      const byKey = new Map();
      for (const h of hunks ?? []) byKey.set(`${h.path}\0${Number(h.oldStart) || 0}`, h);
      await insertMany(
        'hunks',
        HUNK_COLS,
        [...byKey.values()].map((h) => hunkToRow(sessionId, h)),
        updates(HUNK_COLS.filter((c) => !['session_id', 'path', 'old_start'].includes(c))),
      );
    },
    async removeHunks(sessionId, keys) {
      for (const part of chunks(keys ?? [], 100)) {
        if (!part.length) continue;
        const where = part.map(() => '(path = ? AND old_start = ?)').join(' OR ');
        await exec(`DELETE FROM hunks WHERE session_id = ? AND (${where})`, [
          sessionId,
          ...part.flatMap((k) => [String(k.path), Number(k.oldStart) || 0]),
        ]);
      }
    },
    /** Hunks of the repo's active sessions, grouped by session id. */
    async hunksByActiveSession(repoId) {
      const rows = await exec(
        `SELECT h.session_id, h.path, h.old_start, h.old_path, h.old_len, h.new_start, h.new_len, h.fp, h.ids, h.ws, h.is_binary, h.is_rename
         FROM hunks h JOIN sessions s ON s.id = h.session_id
         WHERE s.repo_id = ? AND s.status = 'active'
         ORDER BY h.session_id, h.path, h.old_start`,
        [repoId],
      );
      const out = {};
      for (const r of rows) (out[r.session_id] ??= []).push(hunkFromRow(r));
      return out;
    },

    // ---- decisions ----
    async listDecisions(repoId) {
      const rows = await exec(`SELECT ${DECISION_COLS.join(', ')} FROM decisions WHERE repo_id = ? ORDER BY id`, [repoId]);
      return rows.map(decisionFromRow);
    },
    async getDecision(id) {
      const rows = await exec(`SELECT ${DECISION_COLS.join(', ')} FROM decisions WHERE id = ?`, [id]);
      return rows[0] ? { repoId: rows[0].repo_id, decision: decisionFromRow(rows[0]) } : null;
    },
    async saveDecisions(repoId, decisions, now) {
      // jira_key is owned by setJiraKeys: an analysis never overwrites a key with null.
      await insertMany(
        'decisions',
        DECISION_COLS,
        decisions.map((d) => decisionToRow(repoId, d, now)),
        updates(DECISION_COLS.filter((c) => c !== 'id' && c !== 'jira_key')) + ', jira_key = COALESCE(VALUES(jira_key), jira_key)',
      );
    },
    async setJiraKeys(keysById) {
      for (const [id, key] of Object.entries(keysById ?? {})) {
        if (key) await exec('UPDATE decisions SET jira_key = ? WHERE id = ?', [key, id]);
      }
    },
    async deleteDecisions(ids) {
      for (const part of chunks(ids ?? [])) {
        if (part.length) await exec(`DELETE FROM decisions WHERE id IN (${part.map(() => '?').join(', ')})`, part);
      }
    },
    /** CLOSED decisions closed before `cutoff` (for the 7-day purge). */
    async closedDecisionIdsBefore(cutoff) {
      const rows = await exec("SELECT id FROM decisions WHERE status = 'CLOSED' AND updated < ?", [cutoff]);
      return rows.map((r) => r.id);
    },

    // ---- overlaps ----
    async replaceOverlaps(repoId, overlaps, now) {
      await exec('DELETE FROM overlaps WHERE repo_id = ?', [repoId]);
      await insertMany(
        'overlaps',
        OVERLAP_COLS,
        overlaps.map((o) => [
          overlapId(o), repoId, o.a, o.b, o.path, o.pathB ?? null, o.severity, o.route?.action ?? o.action ?? null,
          json(o.fpsA ?? []), json(o.fpsB ?? []), now,
        ]),
        updates(OVERLAP_COLS.filter((c) => c !== 'id')),
      );
    },
    async listOverlaps(repoId) {
      const rows = await exec(`SELECT ${OVERLAP_COLS.join(', ')} FROM overlaps WHERE repo_id = ? ORDER BY id`, [repoId]);
      return rows.map((r) => ({
        a: r.a_session,
        b: r.b_session,
        path: r.path,
        ...(r.path_b ? { pathB: r.path_b } : {}),
        severity: r.severity,
        action: r.action,
      }));
    },

    // ---- radar version + plan ----
    async getRadarVer(repoId) {
      const rows = await exec('SELECT version, plan, analysed_at FROM radar_ver WHERE repo_id = ?', [repoId]);
      const r = rows[0];
      return r ? { version: Number(r.version), plan: parse(r.plan, null), analysedAt: num(r.analysed_at) } : null;
    },
    /** Atomically bump the repo's radar version (and store the plan); returns the new version. */
    async bumpRadar(repoId, plan, now) {
      await exec(
        'INSERT INTO radar_ver (repo_id, version, plan, analysed_at) VALUES (?, 1, ?, ?) ON DUPLICATE KEY UPDATE version = version + 1, plan = VALUES(plan), analysed_at = VALUES(analysed_at)',
        [repoId, json(plan), now],
      );
      return (await this.getRadarVer(repoId)).version;
    },

    // ---- clearances ----
    async saveClearance(repoId, branch, headSha, verdict, now) {
      await exec(
        'INSERT INTO clearances (repo_id, branch, head_sha, verdict, reasons, at) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE verdict = VALUES(verdict), reasons = VALUES(reasons), at = VALUES(at)',
        [repoId, branch, headSha ?? '', verdict.verdict, json(verdict.reasons ?? []), now],
      );
    },
    /** Branches recently cleared as UNKNOWN (no session): radar `unknown` (D41). */
    async unknownBranches(repoId) {
      const rows = await exec(
        "SELECT DISTINCT branch FROM clearances WHERE repo_id = ? AND verdict = 'UNKNOWN' ORDER BY branch",
        [repoId],
      );
      return rows.map((r) => r.branch);
    },
    /** Branches cleared as UNKNOWN (pushed without a session) with when they were last seen (FR11). */
    async unknownActivity(repoId) {
      const rows = await exec(
        "SELECT branch, MAX(at) AS last_at FROM clearances WHERE repo_id = ? AND verdict = 'UNKNOWN' GROUP BY branch ORDER BY branch",
        [repoId],
      );
      return rows.map((r) => ({ branch: r.branch, at: num(r.last_at) }));
    },
    async purgeClearances(cutoff) {
      await exec('DELETE FROM clearances WHERE at < ?', [cutoff]);
    },

    /** Remove every row of one repo (Reset demo). */
    async deleteRepoData(repoId) {
      const ids = (await exec('SELECT id FROM sessions WHERE repo_id = ?', [repoId])).map((r) => r.id);
      for (const part of chunks(ids)) {
        if (part.length) await exec(`DELETE FROM hunks WHERE session_id IN (${part.map(() => '?').join(', ')})`, part);
      }
      for (const t of ['sessions', 'overlaps', 'decisions', 'clearances']) await exec(`DELETE FROM ${t} WHERE repo_id = ?`, [repoId]);
      for (const t of ['radar_ver', 'jira_links']) await exec(`DELETE FROM ${t} WHERE repo_id = ?`, [repoId]);
      await exec('DELETE FROM repos WHERE id = ?', [repoId]);
    },

    // ---- Jira "Blocks" links (as last returned by syncBlocksLinks) ----
    async getLinks(repoId) {
      const rows = await exec('SELECT links, plan_hash FROM jira_links WHERE repo_id = ?', [repoId]);
      return rows[0] ? { links: parse(rows[0].links, null), planHash: rows[0].plan_hash } : { links: null, planHash: null };
    },
    async saveLinks(repoId, links, planHash, now) {
      await exec(
        'INSERT INTO jira_links (repo_id, links, plan_hash, updated) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE links = VALUES(links), plan_hash = VALUES(plan_hash), updated = VALUES(updated)',
        [repoId, json(links), planHash, now],
      );
    },
  };
}
