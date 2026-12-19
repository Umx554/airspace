// sql.js — the only module that touches @forge/sql. Everything else gets an `exec(query, params)`
// function, so tests can run the same SQL on an in-memory database.
//
// exec(query, params) → array of row objects for SELECT, {affectedRows} for writes.

import { MIGRATIONS } from './schema.js';

let forgeSql = null;
async function loadForgeSql() {
  forgeSql ??= await import('@forge/sql');
  return forgeSql;
}

/** JS → bind value. BOOLEAN columns are TINYINT(1); bind 0/1 and read 0/1 back (spike 0.2). */
export function bindValue(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

export function forgeExec() {
  return async function exec(query, params = []) {
    const { sql } = await loadForgeSql();
    const stmt = sql.prepare(query);
    const res = await (params.length ? stmt.bindParams(...params.map(bindValue)) : stmt).execute();
    return res.rows;
  };
}

/** True for a duplicate-key ForgeSQLAPIError (errno 1062 lives at err.context.debug, spike 0.2). */
export const isDupKey = (e) => e?.context?.debug?.errno === 1062;

let migrated = null;

/**
 * Run pending migrations once per container (lazy, on the first request; cheap after that).
 * Concurrent cold starts may race (the runner has no lock); DDL is idempotent, so a failure
 * is retried once and then surfaced.
 */
export async function migrateForge() {
  if (migrated) return migrated;
  const { migrationRunner } = await loadForgeSql();
  for (const [name, ddl] of MIGRATIONS) migrationRunner.enqueue(name, ddl);
  try {
    migrated = await migrationRunner.run();
  } catch (e) {
    console.warn('migration failed once, retrying', e?.code ?? e?.name);
    migrated = await migrationRunner.run();
  }
  return migrated;
}

/** Test/dev helper: apply all DDL through a plain exec (no ledger needed: DDL is idempotent). */
export async function migrateWith(exec) {
  for (const [, ddl] of MIGRATIONS) await exec(ddl, []);
  return MIGRATIONS.map(([n]) => n);
}

/** Reset the per-container migration flag (tests). */
export function _resetMigrated() {
  migrated = null;
}
