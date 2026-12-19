# Airspace — Architecture

**Status:** Draft v1, awaiting approval · **Date:** 2026-12-15

## 1. System overview

```
 Developer machine (any language, any agent)              Atlassian Cloud
┌──────────────────────────────────────┐        ┌───────────────────────────────────────────┐
│ airspace CLI  (Node, npm package)    │        │ APP 1: Airspace for Jira (Forge)          │
│  ├ diff  : git diff --unified=0 -M   │ HTTPS  │  ├ web trigger  /ingest  /radar  /clear   │
│  ├ hunks : fingerprints + id hashes  │──────► │  ├ engine (shared pure library)           │
│  ├ sync  : debounced delta upload    │◄────── │  ├ Forge SQL (sessions, hunks, decisions) │
│  ├ cache : .git/airspace/radar.json  │ radar  │  ├ Jira REST: decision issues, links      │
│  └ hooks : git post-commit/checkout, │        │  ├ rovo:mcp tools  (+ skill.md)           │
│            Claude Code PreToolUse    │        │  ├ jira:projectPage "Airspace" (UI Kit)   │
└──────────────────────────────────────┘        │  ├ jira:issuePanel                        │
  Claude Code · Cursor · Codex · humans         │  ├ scheduledTrigger: expiry/cleanup       │
                                                │  └ [S1] rovo:agent "Clerk"                │
         MCP (OAuth) ─────────────────────────► │                                           │
  Agents call tools directly                    └───────────────▲───────────────────────────┘
                                                                │ clearance (HTTPS, shared secret)
                                                ┌───────────────┴───────────────────────────┐
                                                │ APP 2: Airspace Merge Check (Forge)       │
                                                │  bitbucket:mergeCheck  trigger: on-merge  │
                                                └───────────────────────────────────────────┘
```

**Why two apps:** one Forge app cannot span Jira and Bitbucket (multi-product is Jira+Confluence only; Bitbucket route is EAP). App 2 is tiny and only asks App 1 for clearance.

## 2. Repository layout (monorepo)
```
airspace/
├ docs/                    PRD, ARCHITECTURE, PLAN, DECISIONS, RISKS, TESTING
├ packages/
│  ├ engine/               pure JS library — no Forge, no I/O. 100% unit tested.
│  │   diff.js  fingerprint.js  noise.js  identifiers.js
│  │   overlap.js  decisions.js  mergeplan.js  clearance.js
│  └ cli/                  `airspace` npm package (uses engine)
│      src/ index (commands)  sync  hunks  radar  session  status  hook (pre-edit)
│           install (git + Claude Code hooks)  config  client  git
│      dev/mock-server.js  — local fake of App 1's web trigger (D33), real engine
├ apps/
│  ├ jira/                 Forge app 1 (manifest.yml, src/, frontend/)
│  └ bitbucket-check/      Forge app 2
├ skill/SKILL.md           open-source agent instructions (MCP bonus)
├ demo/                    demo repo + scenario seed + two-agent script
└ test/                    integration tests
```
The **engine** is shared by CLI (local radar + pre-edit decisions) and the Jira app (authoritative evaluation), so local and server logic never diverge.

## 3. Core concepts

| Concept | Definition |
|---|---|
| **Session** | One actor working on one branch for one Jira issue. Agent or human. Has intent text, base SHA, heartbeat. |
| **Hunk** | A changed region: `path`, `oldStart/oldLen` (vs merge-base), `newStart/newLen`, `fp` (fingerprint), `ids` (identifier hashes), `ws` (whitespace-only). |
| **Fingerprint** | Hash of normalised base-side context lines (3 above + changed old lines + 3 below). Lets us match "same code region" across branches even when line numbers drift. |
| **Identifier hash** | Salted SHA-256 (truncated) of identifiers (`[A-Za-z_][A-Za-z0-9_]{2,}`) appearing in changed lines minus a stop-list. Language-agnostic; privacy-preserving. |
| **Overlap** | Pair of hunks from different sessions with a severity. |
| **Decision** | Human choice required for a HIGH overlap with differing intents. Pinned to both fingerprints. States: OPEN → DECIDED → (STALE → OPEN) / CLOSED. |
| **Clearance** | Verdict for (repo, branch, head SHA): CLEARED / BLOCKED(reasons) / UNKNOWN. |

## 4. Overlap engine (deterministic)

1. **Normalise to base coordinates.** All hunks expressed in merge-base line numbers (renames: the base path is `oldPath`). If two sessions have different bases, same-file hunks are compared by fingerprint: equal → HIGH, else POSSIBLE (shared identifier) or LOW (D27).
2. **Noise filter** → drop lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`, `poetry.lock`, `go.sum`…), configured generated globs, whitespace-only hunks.
3. **Severity:**
   - ranges intersect → **HIGH**
   - gap ≤ 10 lines → **MED**
   - share ≥1 identifier hash in different regions/files → **POSSIBLE** (silent-conflict candidate; cross-file overlaps carry `pathB`)
   - same file, gap > 10 → **LOW**
4. **Routing:** LOW → radar only · MED/POSSIBLE → nudge both · HIGH + intents differ → Decision · HIGH + same issue → nudge only (same task).
5. **Human priority:** if one side is human, only the agent side is nudged "human is editing here"; decision owner defaults to the human's lead.
6. **Pipeline (D30):** `analyse()` in `packages/engine/src/pipeline.js` runs parseDiff → attachFingerprints → attachIdentifiers → filterNoise → findOverlaps → reconcile (+ re-ask) → buildPlan (+ cycle decisions); `clearanceFor()` gives the §7 verdict. One overlap per session pair and file, at its top severity, with the fingerprints (`fpsA`/`fpsB`) decisions pin to.

## 5. Decisions lifecycle
```
           HIGH overlap, intents differ
                     │
                     ▼
   ┌────────► OPEN ──owner decides──► DECIDED ──both merged/abandoned──► CLOSED
   │            ▲                        │
   │            └── re-ask (≤1/h) ◄── STALE ◄── pinned fingerprint changed
   └─ cycle in merge plan also creates OPEN
```
- Stored in SQL; mirrored as a Jira issue (type Task, label `airspace-decision`) linking both work issues, with both intents + regions, assigned to owner.
- Owner choices: **A first**, **B first**, **Both, coordinate** (adds note), **Drop one**.
- Escalation: if STALE re-ask happens > 1 time in an hour → comment + assign to project lead. The engine re-asks STALE decisions automatically; a second re-ask within the hour keeps the decision STALE and marks it `escalated` (event `escalate`, D28/D30).
- Staleness compares the pinned **base-region** fingerprints: widening or moving an edit makes a decision stale; re-editing the same base lines does not (D32).

## 6. Merge plan
Directed graph: node = session, edge from X→Y if they overlap and X should merge first. Ordering heuristic: decided precedence > fewer changed lines > earlier start. Topological sort; cycles → Decision (one per cycle; deciding it breaks the cycle; it closes if the cycle disappears while OPEN). A decided "drop" removes that session's edges. Materialised as Jira "Blocks" links between work issues (created/removed idempotently).

## 7. Clearance (exact, at merge time)
Input `(repo, branch, headSha, target)`.
1. Find session for branch; if none → UNKNOWN (merge allowed, flagged; configurable).
2. Require client to have synced `headSha` (client syncs on push via pre-push hook). If last sync SHA ≠ headSha → BLOCKED "re-sync needed".
3. Any OPEN or STALE decision involving this session → BLOCKED.
4. Merge plan says another session must merge first and it hasn't → BLOCKED (overridable by owner).
5. Else CLEARED. The verdict also carries `allowed` (the merge-check answer; UNKNOWN follows the policy) and reasons in order RESYNC → DECISION → ORDER (codes `NO_SESSION`, `RESYNC`, `DECISION`, `ORDER`). Result stored keyed by headSha (any new push = new SHA = new evaluation).
After merge event → re-evaluate all sessions on target (FR10).

## 8. Data model (Forge SQL, TiDB/MySQL; no FKs; no AUTO_INCREMENT)
```sql
repos      (id VARCHAR(64) PK, name, salt VARCHAR(64), codeowners TEXT, created_at BIGINT)
clients    (token_hash VARCHAR(64) PK, account_id, repo_id, label, created_at)
sessions   (id VARCHAR(36) PK, repo_id, actor_type VARCHAR(8), actor_label, account_id,
            issue_key, branch, base_sha, head_sha, intent TEXT, status VARCHAR(12),
            last_sync BIGINT, heartbeat BIGINT, created_at BIGINT)
hunks      (session_id, path VARCHAR(512), old_start INT, old_len INT, new_start INT, new_len INT,
            fp VARCHAR(32), ids TEXT, ws BOOLEAN, PRIMARY KEY(session_id, path, old_start))
overlaps   (id PK, a_session, b_session, path, severity VARCHAR(8), a_fp, b_fp, updated BIGINT)
decisions  (id PK, repo_id, a_session, b_session, path, a_fp, b_fp, status VARCHAR(8),
            owner_account, jira_key, choice VARCHAR(16), reask_count INT, updated BIGINT)
clearances (repo_id, branch, head_sha, verdict VARCHAR(10), reasons TEXT, at BIGINT,
            PRIMARY KEY(repo_id, branch, head_sha))
radar_ver  (repo_id PK, version BIGINT)
```
Sizes: metadata only; thousands of rows per repo ≪ 1 GiB. Expired sessions purged after 7 days (scheduled trigger).

## 9. Interfaces

### 9.1 Web trigger (CLI ↔ Jira app)
Auth: per-client token issued from the Airspace page (shown once; stored as SHA-256 hash). Header `Authorization: Bearer <token>`.
| Route | Purpose |
|---|---|
| `POST /ingest` | `{session, hunks:{upsert[], remove[]}, headSha}` → `{radarVersion}` |
| `GET /radar?since=v` | 304-like `{unchanged:true}` or compact radar for the repo |
| `POST /clear` | clearance request (also used by App 2 with app-to-app secret) |
| `POST /heartbeat` | keep session alive |

Exact payloads, the `seq`/409 resync rule and the salt hand-off are in D33; "synced at headSha" only comes from clean syncs (D34). `packages/cli/dev/mock-server.js` implements the contract and is the reference for App 1.

### 9.2 MCP tools (rovo:mcp, inputs are string/number/boolean only)
| Tool | Verb | Purpose |
|---|---|---|
| `airspace-declare` | UPDATE | start/update session: issueKey, branch, intent |
| `airspace-brief` | GET | ≤300-token briefing for an issue/branch/session/paths: who's nearby, open decisions, merge position. Text from engine `brief(radar, …)` (D45) |
| `airspace-check` | GET | paths (comma-separated) → overlaps for those paths |
| `airspace-clearance` | GET | branch → verdict + reasons |
| `airspace-report` | UPDATE | agent without CLI can send hunks as compact string `path:start-len;…` |
Plus `app.rovo` metadata (required from 5 Jan 2027).

### 9.3 Claude Code hook (zero-token path)
`PreToolUse` on `Read|Edit|Write|MultiEdit|NotebookEdit` (Read too, D19) → `airspace hook-pre-edit` reads tool input (file path, old_string / offset+limit), resolves the line range locally, maps it to merge-base lines through the session's own hunks and checks `radar.json`. Returns ≤ 2 lines as `hookSpecificOutput.additionalContext` only on overlap (same lines / within 10 lines / possible interaction), else nothing; identical nudges are not repeated within 10 min; exit 0 always (never blocks). `PostToolUse` on edits → `airspace hook-post-edit` starts a debounced background sync. Rules in D38; install in D36.

## 10. Tokens / cache / storage summary
| Concern | Approach |
|---|---|
| Tokens | No LLM reads code. Nudges ≤2 lines only on overlap. Briefing ≤300 tokens, ranked. Intent = 1 line written once by agent. |
| Cache | Client: `.git/airspace/radar.json` + `version`; refetch only when server `radar_ver` changes. Pre-edit uses cache only. Staleness OK — clearance is exact. |
| Storage | Forge SQL metadata only; hunks upserted per sync (delta); 7-day purge. |
| Decisions | Deterministic rules (§4–§7). AI only in optional Clerk (S1) to explain. |

## 11. Security & privacy
- Never transmit source lines. Paths, ranges, fingerprints (hash of context), salted identifier hashes only.
- Client tokens hashed at rest; revocable from the Airspace page.
- App-to-app (Bitbucket → Jira) via shared secret set by admin in both apps.
- MCP tools rely on Atlassian OAuth; writes use `asApp()` (known asUser issue from external clients).

## 12. Forge feasibility notes (from research/03)
- rovo:mcp: Preview; ≤50 tools; 55 s; admin must enable tools under Connected apps.
- Web triggers: no built-in auth → our token scheme.
- Bitbucket merge check: admin enables Custom merge checks; mark Required.
- Free dev site has no Bitbucket → separate free Bitbucket workspace for demo/judges.
- Forge CLI supports Node 22/24 → project pins Node 24 via mise.
