// schema.js — Forge SQL schema (ARCHITECTURE §8). TiDB/MySQL dialect, no FKs, no AUTO_INCREMENT.
//
// Every DDL is idempotent (IF NOT EXISTS) on top of the @forge/sql migration ledger, because
// the runner has no lock: two cold containers may both run a pending migration (spike 0.2).
// Never edit a shipped migration; append a new one.

export const MIGRATIONS = Object.freeze([
  [
    'v001_repos',
    `CREATE TABLE IF NOT EXISTS repos (
      id VARCHAR(255) NOT NULL PRIMARY KEY,
      name VARCHAR(255),
      salt VARCHAR(64) NOT NULL,
      codeowners TEXT,
      project_key VARCHAR(32),
      created_at BIGINT
    )`,
  ],
  [
    'v002_clients',
    `CREATE TABLE IF NOT EXISTS clients (
      token_hash VARCHAR(64) NOT NULL PRIMARY KEY,
      account_id VARCHAR(128),
      repo_id VARCHAR(255),
      label VARCHAR(128),
      created_at BIGINT
    )`,
  ],
  [
    'v003_sessions',
    `CREATE TABLE IF NOT EXISTS sessions (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      repo_id VARCHAR(255) NOT NULL,
      actor_type VARCHAR(8),
      actor_label VARCHAR(128),
      account_id VARCHAR(128),
      client_hash VARCHAR(64),
      issue_key VARCHAR(32),
      branch VARCHAR(255),
      base_branch VARCHAR(255),
      base_sha VARCHAR(64),
      head_sha VARCHAR(64),
      last_sync_sha VARCHAR(64),
      dirty BOOLEAN,
      intent TEXT,
      status VARCHAR(12),
      seq INT,
      lead_account VARCHAR(128),
      started_at BIGINT,
      merged_at BIGINT,
      last_sync BIGINT,
      heartbeat BIGINT,
      created_at BIGINT,
      expired_at BIGINT
    )`,
  ],
  ['v004_sessions_repo_idx', 'CREATE INDEX IF NOT EXISTS idx_sessions_repo ON sessions (repo_id)'],
  [
    'v005_hunks',
    `CREATE TABLE IF NOT EXISTS hunks (
      session_id VARCHAR(64) NOT NULL,
      path VARCHAR(512) NOT NULL,
      old_start INT NOT NULL,
      old_path VARCHAR(512),
      old_len INT,
      new_start INT,
      new_len INT,
      fp VARCHAR(64),
      ids TEXT,
      ws BOOLEAN,
      is_binary BOOLEAN,
      is_rename BOOLEAN,
      PRIMARY KEY (session_id, path, old_start)
    )`,
  ],
  [
    'v006_overlaps',
    `CREATE TABLE IF NOT EXISTS overlaps (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      repo_id VARCHAR(255) NOT NULL,
      a_session VARCHAR(64),
      b_session VARCHAR(64),
      path VARCHAR(512),
      path_b VARCHAR(512),
      severity VARCHAR(8),
      action VARCHAR(10),
      a_fp TEXT,
      b_fp TEXT,
      updated BIGINT
    )`,
  ],
  ['v007_overlaps_repo_idx', 'CREATE INDEX IF NOT EXISTS idx_overlaps_repo ON overlaps (repo_id)'],
  [
    'v008_decisions',
    `CREATE TABLE IF NOT EXISTS decisions (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      repo_id VARCHAR(255) NOT NULL,
      a_session VARCHAR(64),
      b_session VARCHAR(64),
      path VARCHAR(512),
      reason VARCHAR(8),
      a_fp TEXT,
      b_fp TEXT,
      status VARCHAR(8),
      owner_account VARCHAR(128),
      jira_key VARCHAR(32),
      choice VARCHAR(16),
      reask_count INT,
      escalated BOOLEAN,
      data TEXT,
      updated BIGINT
    )`,
  ],
  ['v009_decisions_repo_idx', 'CREATE INDEX IF NOT EXISTS idx_decisions_repo ON decisions (repo_id)'],
  [
    'v010_clearances',
    `CREATE TABLE IF NOT EXISTS clearances (
      repo_id VARCHAR(255) NOT NULL,
      branch VARCHAR(255) NOT NULL,
      head_sha VARCHAR(64) NOT NULL,
      verdict VARCHAR(10),
      reasons TEXT,
      at BIGINT,
      PRIMARY KEY (repo_id, branch, head_sha)
    )`,
  ],
  [
    'v011_radar_ver',
    `CREATE TABLE IF NOT EXISTS radar_ver (
      repo_id VARCHAR(255) NOT NULL PRIMARY KEY,
      version BIGINT NOT NULL,
      plan TEXT,
      analysed_at BIGINT
    )`,
  ],
  [
    'v012_jira_links',
    `CREATE TABLE IF NOT EXISTS jira_links (
      repo_id VARCHAR(255) NOT NULL PRIMARY KEY,
      links TEXT,
      plan_hash VARCHAR(64),
      updated BIGINT
    )`,
  ],
]);

export const TABLES = Object.freeze([
  'repos', 'clients', 'sessions', 'hunks', 'overlaps', 'decisions', 'clearances', 'radar_ver', 'jira_links',
]);
