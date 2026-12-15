# Spike 0.2 — Forge SQL — RESULT: PASS (live, 2026-12-16)

App `airspace-spike-sql` (id 26175a4d-2a09-448b-a637-bfa86521defd), Developer Space "airspace". Deployed to `development` and
installed on one-atlas-gefz.atlassian.net (Jira). Results come from curling the `sql-spike` web trigger: HTTP 200, 6.4 s on a cold start, 1.8 s warm.
(The trigger URL is not recorded here. Get it with `forge webtrigger list`.)

| Criterion | Status | Evidence |
|---|---|---|
| (a) migrations run, re-run idempotent | **PASS** | First `run()` → `["v001_create_spike_rows","v002_create_spike_hunks","v003_add_note_column","v004_index_hunks_fp"]`. Immediate 2nd `run()` → `[]`. 2nd request's `run()` → `[]`. v003 is a non-idempotent `ALTER TABLE ADD COLUMN`, so the `__migrations` ledger is what prevents it re-running. |
| (b) INSERT + SELECT round trip | **PASS** | INSERT → `rows.affectedRows: 1`. SELECT → `[{id, label:"first", hits:1, updated:1797351375138, note:null}]` (BIGINT comes back as a JS number). |
| (c1) duplicate PK INSERT → catchable error | **PASS** | See error shape below: `ForgeSQLAPIError`, `code: "SQL_EXECUTION_ERROR"`, `context.debug.errno: 1062`, `context.debug.code: "ER_DUP_ENTRY"`, HTTP status 400. |
| (c2) `INSERT ... ON DUPLICATE KEY UPDATE` | **PASS** | Existing key → `affectedRows: 2`, row became `label:"upserted", hits:2` (`hits = hits + 1` and `VALUES(col)` both work). New key → `affectedRows: 1`, inserted. |
| extra: composite PK multi-row upsert (`hunks` shape) | **PASS** | 2-row insert → affectedRows 2. Then 1 update + 1 insert → affectedRows 3 (2+1). Final 3 rows are correct. |
| extra: `INSERT IGNORE` on duplicate | **PASS** | No throw, `affectedRows: 0`, `warningStatus: 1`. |
| `forge lint` | PASS | "No issues found." |

## Duplicate-key error (exact, live)
```json
{
  "class": "ForgeSQLAPIError",
  "code": "SQL_EXECUTION_ERROR",
  "message": "Unknown SQL execution error",
  "suggestion": "There was an error while executing the given command. Find more information about the SQL execution error in \"debug\" field",
  "context": {
    "debug": {
      "message": "ERROR 1062 (23000): Duplicate entry '?' for key 'spike_rows.PRIMARY'",
      "code": "ER_DUP_ENTRY", "errno": 1062, "sqlState": "23000",
      "sql": "INSERT INTO spike_rows (id, label, hits, updated) VALUES (?, ?, ?, ?)",
      "sqlMessage": "Duplicate entry '?' for key 'spike_rows.PRIMARY'"
    },
    "queryType": "insert"
  },
  "responseDetails.status": 400
}
```
Recommended check:
```js
const isDupKey = (e) => e?.code === errorCodes.SQL_EXECUTION_ERROR && e?.context?.debug?.errno === 1062;
```

## Live gotchas
- **`debug` is at `err.context.debug`**, not `err.debug` (the docs show it at top level, but the SDK merges it into `context`). The top-level `message` is the generic "Unknown SQL execution error", and the debug message redacts the key value (`'?'`).
- **`__migrations.id` values aren't sequential** (1, 2, 3, then 30001 for v003; this is TiDB's AUTO_INCREMENT id caching), and `list()` returns rows ordered by id, not in run order. Don't infer run order from `list()`. Use names, and `migratedAt` if needed.
- `BOOLEAN` is TINYINT(1): it reads back as `0`/`1`, not `true`/`false`. Binding JS `true`/`false` works.
- `rows` for writes is an object `{affectedRows, changedRows, fieldCount, info, insertId, serverStatus, warningStatus}`. It also has `changedRows`, which the .d.ts doesn't declare. `changedRows` was always 0, even for updates, so don't rely on it. Use `affectedRows` (1 = inserted, 2 = updated, 0 = unchanged/ignored, as in MySQL).
- `metadata` includes `dbExecutionTime` (3–7 ms per query here) and `fields`. A SELECT of all columns returns verbose field metadata.
- Cold start: the first request (4 migrations + ~14 queries) took 6.4 s. Warm, with migrations skipped in-container plus one forced `run()`, took 1.8 s. Each query's round trip is far above its ~5 ms DB time, so **batch writes into multi-row INSERTs**.
- Module-level state survives between invocations in a warm container. The in-memory `migrated` flag skipped `run()` on the 2nd request, so lazily migrating once per container works.
- `forge install` warns "installing a development app to a production site" (expected for a dev site; harmless).
- Deploy note: "version 2.0.0 not eligible for Runs on Atlassian" (not investigated; irrelevant for the spike, worth a `forge eligibility` check before the real app).

## Unblocking history
1. First, `forge register` needed a Developer Space; the user created "airspace" (f1046ddc-9a53-4784-b85f-2bb713464977).
2. Next it needed the Developer Terms and billing terms accepted; the user registered interactively.

## Environment gotcha: Node 24 + forge (since fixed: forge is now installed under node@24)
`mise exec node@24 -- forge` fails: `forge is not provided by the active node@24 ... provided by: node@26.14.0`.
Workaround (runs the same CLI 16.1.0 under Node 24):
```sh
F=~/.local/share/mise/installs/node/26.14.0/lib/node_modules/@forge/cli/out/bin/cli.js
mise exec node@24 -- node $F <command>
```
(or `npm i -g @forge/cli` under node@24).

## What is prepared (in this folder)
- `manifest.yml` — `sql` module + `webtrigger` (key `sql-spike`) + function, runtime `nodejs24.x`, app id set by `forge register`.
- `package.json` (ESM) + `@forge/sql@4.0.12` installed.
- `src/index.js` — handler: runs migrations twice, then insert, select, duplicate insert, upsert on an existing key and on a new key, composite-PK multi-row upsert (same shape as the real `hunks` table), `INSERT IGNORE`, and cleanup. Returns all results as JSON.

Manifest:
```yaml
modules:
  sql:
    - key: main
      engine: mysql
  webtrigger:
    - key: sql-spike
      function: spike
  function:
    - key: spike
      handler: index.handler
app:
  runtime:
    name: nodejs24.x
  id: ari:cloud:ecosystem::app/placeholder
```
Core query code:
```js
import { sql, migrationRunner, errorCodes } from '@forge/sql';
migrationRunner.enqueue('v001_create_spike_rows', 'CREATE TABLE IF NOT EXISTS spike_rows (...)');
await migrationRunner.run();                       // -> string[] of names that ran this time
await sql.prepare('INSERT INTO t (id, label) VALUES (?, ?)').bindParams(id, 'x').execute(); // rows = UpdateQueryResponse
const { rows } = await sql.prepare('SELECT * FROM t WHERE id = ?').bindParams(id).execute(); // rows = array
await sql.prepare(`INSERT INTO t (id, hits) VALUES (?, ?)
                   ON DUPLICATE KEY UPDATE hits = hits + 1`).bindParams(id, 1).execute();
```

## Findings from SDK source (@forge/sql 4.0.12) and docs — no deployment needed for these
- **How migrations are made idempotent:** `run()` does `CREATE TABLE IF NOT EXISTS __migrations (id BIGINT PRIMARY KEY AUTO_INCREMENT, name, migratedAt)`,
  lists the names already recorded, runs only the enqueued names that are missing, then INSERTs each name after its DDL succeeds.
  So a re-run is a no-op even for non-idempotent DDL like `ALTER TABLE ADD COLUMN`. The spike includes one of those (v003) on purpose.
  - `enqueue()` silently ignores a duplicate name (the runner is a module singleton, so enqueuing at module top level is safe).
  - There is **no lock**. Two invocations running at the same time can both see a migration as pending. The second one then fails on non-idempotent DDL (`MigrationExecutionError`),
    or records the name twice. So: keep every DDL idempotent anyway (`IF NOT EXISTS`), and catch or retry migration errors.
  - If the DDL succeeds but the checkpoint INSERT fails, you get `MigrationCheckPointError`. The next run re-executes that DDL, which is another reason to keep it idempotent.
  - The runner itself uses AUTO_INCREMENT on its own `__migrations` table. That's harmless, but don't create a table with that name yourself.
- **Errors:** API failures throw `ForgeSQLAPIError` with `.code` (`errorCodes.SQL_EXECUTION_ERROR | INVALID_SQL_QUERY | QUERY_TIMED_OUT | APP_NOT_ENABLED | UNKNOWN_ERROR`; the docs also list `SQL_POLICY_VIOLATION`), `.message`, `.suggestion`,
  and `.context`. The docs' `debug` object (`{code:'ER_PARSE_ERROR', errno:1064, sqlMessage, sqlState}`) ends up merged into **`.context.debug`** (the SDK spreads extra body fields into `context`).
  Expected for a duplicate PK, now **verified live** (see top): `code === 'SQL_EXECUTION_ERROR'`, `context.debug.errno === 1062` / `ER_DUP_ENTRY`. The docs don't document duplicate-key errors at all.
- **Result shape:** for SELECT, `rows` is an array. For INSERT/UPDATE/DELETE/DDL, `rows` is an object `{affectedRows, insertId, ...}`, not an array.
  With MySQL semantics, an ON DUPLICATE KEY UPDATE that updates a row should report `affectedRows` 2 (1 for an insert). Verified live: 2 / 1.
- **Docs:** `ON DUPLICATE KEY UPDATE` and transactions are not mentioned anywhere. The query policy page (`sql-query-policy`) might restrict some syntax; live run confirms ON DUPLICATE KEY UPDATE and INSERT IGNORE are allowed.
  One query per statement. Per query: 1 MiB request, 4 MiB response, 16 MiB memory; timeouts are 5 s for SELECT, 10 s for DML, 20 s for DDL (the error page says ">2 s" for QUERY_TIMED_OUT, which is inconsistent).
  Per install: 128 MiB in dev, 1 GiB in prod; 200 tables; 150 DML RPS; **25 DDL per minute**.
- **Where to run migrations (docs):** recommended is an `avi:forge:installed:app` trigger feeding an async queue consumer (900 s timeout). Alternatively, an hourly scheduled trigger.
  `avi:forge:upgraded:app` fires only on MAJOR upgrades. Adding the `sql` module is itself a major version upgrade (needs admin consent on existing installs).
  For Airspace, running them lazily (the first request in each container calls `run()`) costs 2 SQL calls per cold start; that's acceptable, but pair it with the scheduled trigger.
- Dates come back as strings → keep timestamps as BIGINT epoch ms (as ARCHITECTURE §8 already does).
