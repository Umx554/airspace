import { sql, migrationRunner, errorCodes } from '@forge/sql';

const MIGRATIONS = [
  ['v001_create_spike_rows', `CREATE TABLE IF NOT EXISTS spike_rows (
      id VARCHAR(36) PRIMARY KEY,
      label VARCHAR(255),
      hits INT NOT NULL DEFAULT 0,
      updated BIGINT
    )`],
  ['v002_create_spike_hunks', `CREATE TABLE IF NOT EXISTS spike_hunks (
      session_id VARCHAR(36) NOT NULL,
      path VARCHAR(512) NOT NULL,
      old_start INT NOT NULL,
      old_len INT,
      fp VARCHAR(32),
      ws BOOLEAN,
      PRIMARY KEY (session_id, path, old_start)
    )`],
  // Non-idempotent DDL on purpose: re-run safety must come from the runner's __migrations ledger.
  ['v003_add_note_column', 'ALTER TABLE spike_rows ADD COLUMN note TEXT'],
  ['v004_index_hunks_fp', 'CREATE INDEX idx_hunks_fp ON spike_hunks (fp)'],
];

for (const [name, ddl] of MIGRATIONS) migrationRunner.enqueue(name, ddl);

let migrated = false;
async function migrate() {
  if (migrated) return { skipped: 'already migrated in this invocation container' };
  const ran = await migrationRunner.run();
  migrated = true;
  return { ran };
}

function errInfo(e) {
  return {
    class: e?.constructor?.name,
    code: e?.code,
    message: e?.message,
    suggestion: e?.suggestion,
    context: e?.context,
    status: e?.responseDetails?.status,
    cause: e?.cause ? errInfo(e.cause) : undefined,
  };
}

async function step(results, name, fn) {
  try {
    results[name] = { ok: true, value: await fn() };
  } catch (e) {
    results[name] = { ok: false, error: errInfo(e) };
  }
}

export async function handler(req) {
  const results = {};
  const id = `row-${Date.now()}`;

  await step(results, 'migrate_1', migrate);
  // Force a second full run (resets the in-memory flag) to prove the runner is idempotent.
  migrated = false;
  await step(results, 'migrate_2_rerun', migrate);
  await step(results, 'migrations_list', () => migrationRunner.list());

  await step(results, 'insert', () =>
    sql.prepare('INSERT INTO spike_rows (id, label, hits, updated) VALUES (?, ?, ?, ?)')
      .bindParams(id, 'first', 1, Date.now()).execute());

  await step(results, 'select', () =>
    sql.prepare('SELECT id, label, hits, updated, note FROM spike_rows WHERE id = ?')
      .bindParams(id).execute());

  // Duplicate PK insert: expect a catchable error.
  await step(results, 'duplicate_insert', async () => {
    try {
      await sql.prepare('INSERT INTO spike_rows (id, label, hits, updated) VALUES (?, ?, ?, ?)')
        .bindParams(id, 'dup', 1, Date.now()).execute();
      return { threw: false };
    } catch (e) {
      return {
        threw: true,
        isSqlExecutionError: e?.code === errorCodes.SQL_EXECUTION_ERROR,
        isDuplicateKey: /Duplicate entry/i.test(e?.message ?? '') || /1062|ER_DUP_ENTRY/.test(JSON.stringify(e?.context ?? {})),
        error: errInfo(e),
      };
    }
  });

  await step(results, 'upsert_existing', () =>
    sql.prepare(`INSERT INTO spike_rows (id, label, hits, updated) VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE label = VALUES(label), hits = hits + 1, updated = VALUES(updated)`)
      .bindParams(id, 'upserted', 1, Date.now()).execute());

  await step(results, 'upsert_new', () =>
    sql.prepare(`INSERT INTO spike_rows (id, label, hits, updated) VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE label = VALUES(label), hits = hits + 1, updated = VALUES(updated)`)
      .bindParams(`${id}-b`, 'fresh', 1, Date.now()).execute());

  await step(results, 'select_after_upsert', () =>
    sql.prepare('SELECT id, label, hits FROM spike_rows WHERE id IN (?, ?) ORDER BY id')
      .bindParams(id, `${id}-b`).execute());

  // Composite PK + multi-row upsert + BOOLEAN (shape of the real `hunks` table).
  await step(results, 'hunks_multirow_upsert', () =>
    sql.prepare(`INSERT INTO spike_hunks (session_id, path, old_start, old_len, fp, ws) VALUES
                 (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE old_len = VALUES(old_len), fp = VALUES(fp), ws = VALUES(ws)`)
      .bindParams(id, 'src/a.js', 10, 3, 'fpA', false, id, 'src/a.js', 40, 1, 'fpB', true).execute());
  await step(results, 'hunks_multirow_upsert_again', () =>
    sql.prepare(`INSERT INTO spike_hunks (session_id, path, old_start, old_len, fp, ws) VALUES
                 (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE old_len = VALUES(old_len), fp = VALUES(fp), ws = VALUES(ws)`)
      .bindParams(id, 'src/a.js', 10, 5, 'fpA2', false, id, 'src/b.js', 1, 1, 'fpC', false).execute());
  await step(results, 'hunks_select', () =>
    sql.prepare('SELECT * FROM spike_hunks WHERE session_id = ? ORDER BY path, old_start')
      .bindParams(id).execute());

  await step(results, 'insert_ignore_dup', () =>
    sql.prepare('INSERT IGNORE INTO spike_rows (id, label) VALUES (?, ?)').bindParams(id, 'ignored').execute());

  await step(results, 'cleanup', async () => ({
    rows: (await sql.prepare('DELETE FROM spike_rows WHERE id IN (?, ?)').bindParams(id, `${id}-b`).execute()).rows,
    hunks: (await sql.prepare('DELETE FROM spike_hunks WHERE session_id = ?').bindParams(id).execute()).rows,
  }));

  return {
    statusCode: 200,
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(results, null, 2),
  };
}
