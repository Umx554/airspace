# Airspace — Decision Log

Every significant decision, including ideas we dropped and features we cut, with the reason. Newest last.

## Idea history

| # | Date | Idea | Outcome | Why |
|---|---|---|---|---|
| I1 | 2026-12-12 | **"Why"** — decision memory for teams + agents (Rovo agent extracts decisions; MCP `why()` tool) | Parked | Solid but less urgent pain than agent collisions; recorded as possible future feature. |
| I2 | 2026-12-13 | **"Lanes"** — Jira as coordination layer; agents claim issues + declare files via MCP | Superseded | Ticket/file claims overlap with competitor ReadyBrief; file locking creates friction. |
| I3 | 2026-12-15 | **"Recreate git" / new VCS for the agent era** | Rejected as core | Crowded (Anthropic Scion, GitLab next-gen SCM, Entire, GitButler, Zed DeltaDB); Forge can't host a VCS; not submittable; not buildable in 7 days. Kept the spirit: a new *layer* of version control for in-progress work. |
| I4 | 2026-12-15 | **"Warrant"** — no change without a warrant; intent ledger + scope guard + review receipts | Superseded | Relied on locks/scopes (user: annoyance; shared engine files need many editors). |
| I5 | 2026-12-15 | Warrant with **policies** (shared/exclusive/contract/regenerate/sequence) + **function-level** claims | Rejected | Not all languages have functions; one large function may need many people; any locking = friction. |
| I6 | 2026-12-15 | **"Proof report"** — verify agent did the ticket's acceptance criteria | Rejected as core | Atlassian's own Code Reviewer already reviews PRs (Bitbucket + GitHub); judges are Atlassian-selected → low Innovation. |
| I7 | 2026-12-15 | **Airspace v1** — live awareness of in-progress work (radar, briefing, baton) | Evolved | User: "not enough" + token/format concerns → added local client, hunk metadata, zero-token nudges. |
| I8 | 2026-12-15 | Airspace "**zero conflicts**" framing | Rejected | User: conflicts are signals for people in charge. → Reframed: conflicts become **early decisions routed to the right person**, incl. silent ones. |
| I9 | 2026-12-15 | **Realtime staleness** (changes seconds before merge) | Solved by design | Three layers: live radar (approximate) → decisions pinned to snapshots (auto-stale) → exact clearance at merge on head SHA. |
| I10 | 2026-12-15 | **Airspace (current)** | ✅ Chosen, pending approval | See PRD.md. |

## Design decisions

| # | Decision | Alternatives | Reason |
|---|---|---|---|
| D1 | No locking of any kind | file/function/line locks, policies | Friction; language-agnostic impossible for functions; big shared regions need many editors. |
| D2 | Operate on git diff hunks (line ranges) | AST/function parsing | Works for every language/format; no parsers. |
| D3 | Fingerprints of base context to match regions across branches | raw line numbers | Line numbers drift between branches. |
| D4 | Identifier hashes for silent-conflict hints | LLM semantic analysis, per-language analysis | Language-agnostic, private, zero tokens; honest "possible" label. |
| D5 | Local client does diffing; only metadata sent | agents send diffs via LLM | Zero tokens, privacy, speed. |
| D6 | Deterministic rule engine decides; AI only explains | LLM decides | Predictable, testable, no token cost, judge-trustworthy. |
| D7 | Three-layer timing model (radar / pinned decisions / exact clearance) | realtime only | Realtime can be seconds stale; merge needs exactness. |
| D8 | Decision re-ask throttle (≤1/h, then escalate) | always re-ask | Prevents infinite stale loops / alert fatigue. |
| D9 | Owner routing: CODEOWNERS → component lead → reporter | Teamwork Graph | Teamwork Graph write is EAP / unreliable on judges' sites. |
| D10 | Bitbucket for exact merge clearance (App 2) | GitHub only | Native Forge merge checks, no token pasting, Atlassian-native for judges. One app can't span Jira+Bitbucket → separate small app. |
| D11 | Target bonus: Best app with Atlassian MCP | Rovo / Teamwork Graph / Marketplace | Rules: max one bonus per submission; MCP is central to the design (+ skill.md explicitly encouraged). |
| D12 | Engine as shared pure library | logic duplicated in CLI/app | One source of truth, fully unit-testable. |
| D13 | Category: Apps for Software Teams | — | Category text explicitly mentions smarter code reviews / deployment awareness. |
| D14 | Pin Node 24 for the project | Node 26 (system) | Forge CLI supports Node 22/24 only. |
| D15 | Writes via `asApp()` | `asUser()` | Known issue: asUser fails from external MCP clients without consent entry. |
| D16 | Web trigger with per-client bearer tokens | MCP-only ingest | CLI needs a simple non-OAuth path; MCP `report` tool remains for agents without CLI. |
| D17 | "Load demo scenario" in-app | rely on judges installing CLI | Judges must be able to test without setup (Technical criterion says "when tested"). |
| D18 | Team/agent coordination via GitHub Issues (one per sub-phase) + `scripts/agent` (claim/update/handoff/inbox, Agent Bus issue, machine-readable comment footers, offline outbox) + Claude Code SessionStart/UserPromptSubmit hooks | Jira for our own tracking, Slack/Discord, shared lock files in the repo | GitHub-native, works for every agent tool via `gh`, no extra accounts or servers; hooks give Claude Code automatic awareness; see docs/COLLABORATION.md. |

## Cut / deferred features (kept on record)

| ID | Feature | Status | Reason | Revisit when |
|---|---|---|---|---|
| S1 | Rovo agent "Clerk" | Stretch #1 | Not core story; cheap | After Gate 7 |
| S2 | Baton (cross-vendor handoff/resume) | Stretch #2 | Dilutes conflict story; ReadyBrief does handoffs | After Gate 7 |
| S3 | GitHub merge clearance | Stretch #5 | Token pasting + branch protection; Bitbucket preferred | After S1, S2, S6, S7 |
| S4 | Deep semantic conflict detection | Post-hackathon | Needs per-language parsing or running tests | Future roadmap |
| S5 | Teamwork Graph integration | Stretch #6 | Write EAP; one bonus only | If GA before submission |
| S6 | Jira development panel provider | Stretch #3 | Nice-to-have display | After Gate 7 |
| S7 | Forge Realtime live UI | Stretch #4 | Polling sufficient | After Gate 7 |
| X1 | Warrant review receipts / proof report | Dropped | Overlaps Atlassian Code Reviewer | — |
| X2 | Path policies (exclusive/contract/regenerate/sequence) | Dropped (partly kept) | Locking friction; "regenerate" idea survives as noise filter for lockfiles | — |
| X3 | Agent Trace extension (`intent: {jira}`) | Idea | Standards-friendly provenance hook | Post-hackathon |
| X4 | "Why" decision memory | Parked | See I1 | Post-hackathon |

## Phase gate results
_(filled in as we go)_

| Gate | Date | Result | Notes |
|---|---|---|---|
| 0 | 2026-12-15 | ✅ PASS (all 6 spikes) | 0.1 tooling · 0.2 SQL live (upserts, errno 1062 at err.context.debug) · 0.3 webtrigger bearer auth live (~0.56 s RTT, URL stable) · 0.4 rovo:mcp from Claude Code (echo + Jira comment on AIR-1; accountId at context.principal.accountId, cloudId at payload.context.cloudId; admin must enable 'Expose tools' BEFORE OAuth) · 0.5 Bitbucket merge check runs on-code-pushed, BLOCKED/CLEARED by mock, full SHA · 0.6 hook additionalContext reaches model |
| 1 | 2026-12-16 | ⏳ awaiting owner sign-off | `npm test`: 274/274 pass (engine 207, incl. 3 Gate 1 scenario + 9 pipeline tests). Engine coverage (`npm run test:engine:coverage`, CI-enforced ≥ 90%): **99.93% lines**, 98.92% branches, 100% functions. Scenario (`packages/engine/test/gate1.scenario.test.js`, real temp git repo, `git diff --unified=0 -M <merge-base>...<branch>`): HIGH `src/billing.js` (same function line), MED `src/cart.js` (gap 6), POSSIBLE `config.yaml`↔`src/billing.js` (shared `taxRate`), lockfile + whitespace-only hunks dropped; exactly one decision (owner lead-1, only the agent nudged); plan feat-b→feat-a by heuristic; both BLOCKED (DECISION) → decide A_FIRST → feat-a CLEARED at its synced head SHA, feat-b BLOCKED (ORDER) → feat-a merged → feat-b CLEARED → both merged → CLOSED; pinned region changed → STALE → re-ask; 2nd change within the hour → STALE + escalated |
| 2 | 2026-12-19 | ⏳ awaiting owner sign-off | `npm test`: 315/315 pass (CLI 41). Scenario `packages/cli/test/gate2.scenario.test.js`: bare origin + two clones (agents alice-claude AIR-1 "Add jitter to retry backoff", bob-codex AIR-2 "Cap retry backoff at 5 s") + mock server (`packages/cli/dev/mock-server.js`, real engine on metadata-only hunks); real `init` (installs git + Claude Code hooks), `intent`, `radar`, `status`; the PreToolUse command run exactly as written to `.claude/settings.local.json`. Overlapping edits in `src/engine.c` (A 20–24, B 22–23) → both nudged about the other in ≤ 2 lines ("… is editing src/engine.c lines 22–23 — same lines as yours." + "Decision … is OPEN …"); nearby (gap 6) → "next to yours"; far edit (line 55), other files, new files → silent; Read of B's file → file-level heads-up; server: 1 HIGH overlap → 1 OPEN decision; after the (simulated) owner decision the nudge drops the decision line. Pre-edit hook: core median < 50 ms on a 40-session radar (test), whole process ~100 ms incl. Node startup (D20 budget 150 ms). Manual smoke run with real `git commit`/`git push`: post-commit background sync, debounced trailing sync, pre-push sync of the pushed SHA (clean) → `airspace clearance` CLEARED. CLI line coverage 94% |
| 3 | | | |
| 4 | | | |
| 5 | | | |
| 6 | | | |
| 7 | | | |

## Decisions from Gate 0 (2026-12-15)
| # | Decision | Reason |
|---|---|---|
| D19 | Nudge also on **Read** (PreToolUse/PostToolUse on Read) not only Edit | Hook additionalContext arrives with the tool result, i.e. after the edit; agents always Read before Edit |
| D20 | Pre-edit hook latency target relaxed to <150 ms | Node startup alone ~77 ms on this machine |
| D21 | Bitbucket "Required" (blocking) checks need **Premium**; free plan shows pass/fail only | Verified live in repo settings. Demo: show ✅/❌ on PR; state enforcement needs Premium (or use a Premium trial if user chooses) |
| D22 | Retry `forge install` once on "unexpected error" | Seen once live |
| D23 | Batch SQL writes (multi-row upserts) | Each query round-trip is slow vs 3–7 ms DB time |
| D24 | Run Forge CLI under Node 24 (`mise exec node@24 -- forge`) | Installed under both; Node 26 unsupported |
| D25 | **Continuous, automatic agent awareness** (extends D18): a PostToolUse hook delivers team news mid-task (≤ every 5 min; reads a cache in `.git/` that a detached refresher fills, so the hook costs milliseconds); after `git commit`/`git push` (PostToolUse on Bash) `scripts/agent auto-update` posts commit subjects, counts, branch and push state on the claimed issue (≤ 1 per 10 min per issue, deduped by SHA); the Stop hook posts a heartbeat on new commits or after 30 min; SessionEnd reminds about unpushed commits (never pushes); `who` and an "Active now" section show presence from post footers; `watch` gives tools without hooks the same feed | Long autonomous runs never see a new prompt, so prompt hooks alone leave agents blind for hours; GitHub stays the only channel (no new infra, works offline via the outbox); posts carry only metadata, never code (D5); throttles keep issue threads readable. Rejected: manual `update` only, a chat server/websocket, posting diffs |

## Decisions from Phase 1 integration (2026-12-16)
| # | Decision | Reason |
|---|---|---|
| D26 | **Diff / fingerprint / noise contract.** Renamed files carry `oldPath` (merge-base path) and `rename: true` on every hunk, so base-side lookups use `oldPath ?? path`; pure renames and binary files yield one hunk with zero ranges. Fingerprints include `oldLen` in the hash; `locate(fp, lines, oldLen, {near})` returns the unique match, else the match closest to `near`, else null (ambiguous). `attachFingerprints`/`filterNoise` return copies; dropped hunks carry `noise: 'lockfile'\|'generated'\|'whitespace'`. Globs: `**`, `*`, `?`; no `/` → match the file name at any depth; leading `/` anchors; trailing `/` = whole directory | Deterministic, side-effect-free building blocks; renames must still match the other branch's base path |
| D27 | **Identifier / overlap contract.** Human priority nudges only the agent side (the human is never interrupted); decision owner = the human's lead. Cross-file POSSIBLE overlaps carry `pathB`. Sessions with different `baseSha` compare same-file hunks by fingerprint only (equal fp → HIGH, else POSSIBLE/LOW). One overlap per (session pair, path[, pathB]) at the top severity; `hunksA`/`hunksB` list only the hunks at that severity | Line numbers from different bases are not comparable (ARCHITECTURE §4.1); one row per file keeps the radar readable |
| D28 | **Decision / plan / clearance contract.** Decisions store `a < b`; `choiceFor(d, x, choice)` translates a choice given from x's side. `reask` returns `action: 'reask'\|'escalate'\|null`; a second re-ask within the hour keeps the decision STALE and escalates it once. `reconcile(decisions, overlaps, sessionsById, fpsBySession, now)` with `fpsBySession[id][path]`, emits `created\|stale\|closed`, never closes on a partial session map (both sessions must be known and done). Decided cycle decisions break their cycle in `buildPlan`. Clearance adds `allowed` (merge-check answer; UNKNOWN follows `policy.unknown`, default ALLOW), code `NO_SESSION`, reasons ordered RESYNC → DECISION → ORDER | Idempotent reconciliation from any stored state; stable ids regardless of argument order |
| D29 | **Integration fixes.** `findOverlaps` now adds `fpsA`/`fpsB` (sorted fingerprints of `hunksA`/`hunksB`) and `reconcile` pins to them — before, it read `.fp` from hunk *indices* and pinned `[]`, so decisions could never go stale. Metadata-only hunks (no source lines, as the server receives them) work end-to-end: `filterNoise` keeps a client-set `ws: true`, and `newLen > 0` counts as a line change (not a pure rename). `hunkMetadata()`/`METADATA_FIELDS` define what may leave the machine (D5) | Found while wiring parseDiff → … → clearance; regression tests in `pipeline.test.js` |
| D30 | **One pure pipeline API** in `packages/engine/src/pipeline.js`, re-exported from `index.js` with all modules (`decisions.close` is exported as `closeDecision`). `analyse({sessions, baseLinesFor(sessionId, path), salt, generatedGlobs, lockfiles, decisions, now, policy})` → `{sessions, overlaps, routes, decisions, events, plan}`: sessions give `diff` text or (metadata) `hunks`; fp/ids are computed only when `baseLinesFor`/`salt` are given; STALE decisions are re-asked automatically (`policy.autoReask`, default on; events `reask`/`escalate`); plan cycles create one OPEN cycle decision (owner `policy.cycleOwner`), closed if the cycle disappears while still OPEN; `routes` = one entry per nudged session. `clearanceFor(analysis, {sessionId\|branch, headSha?, policy})` wraps `clearance`. No I/O, no clock (`now` required) | CLI, Forge app and MCP tools call one function and get identical results (D12) |
| D31 | Gate 1 coverage is enforced: `npm run test:engine:coverage` (≥ 90% lines on `packages/engine/src`) runs in CI | Keeps the gate criterion true after Phase 1 |
| D32 | Known limit, kept: a fingerprint hashes the **base** region, so re-editing the same base lines with different new content does not make a decision STALE; widening/moving the edit does | Matches ARCHITECTURE §3 definition; revisit if the demo needs content-sensitive staleness (could add a hash of added lines, client-side) |


## Decisions from Phase 2 — local client CLI (2026-12-19)
| # | Decision | Reason |
|---|---|---|
| D33 | **Wire contract (web trigger, ARCHITECTURE §9.1).** Routes are the trigger URL's userPath. `POST /ingest {repoId, session:{id, kind, label, issueKey, intent, branch, baseBranch, baseSha, headSha, dirty, startedAt}, seq, prevSeq, full, hunks:{upsert:[METADATA_FIELDS only], remove:[{path, oldStart}]}}` → `{ok, radarVersion}`; a non-`full` ingest whose `prevSeq` ≠ the stored seq gets **409** `{error:'resync'}` and the client resends everything once. `GET /radar?repo=<id>&since=<v>` → `{unchanged:true, version}` or `{version, repo:{id, salt}, sessions:[…, hunks], overlaps:[{a,b,path,pathB?,severity,action}], decisions:[{id,a,b,path,reason,state,owner,jiraKey,members?}], plan:{order}, unknown?}`. `POST /heartbeat {repoId, sessionId}` → `{ok, radarVersion}`, or **404** for a session the server no longer knows (expired/purged), after which the client resends everything. `POST /clear {repoId, branch, headSha}` → engine verdict. One retry on 429/503 (Retry-After ≤ 5 s). The per-repo identifier **salt comes from the radar** (fetched before the first sync). `packages/cli/dev/mock-server.js` implements this contract with the real engine and is what Phase 3 must match | Fixes the CLI ↔ App 1 interface before Phase 3 builds it; seq numbers make deltas safe when the server loses state; the server never needs source lines (D5) |
| D34 | **Only clean syncs count as "synced at headSha".** `dirty` = uncommitted changes in the working tree; the server sets `lastSyncSha` from syncs with `dirty:false` only. The pre-push hook syncs `git diff <merge-base> <pushed sha>` (exactly what is pushed, `dirty:false`, untracked files excluded) in the foreground, never failing the push | Clearance (§7 step 2) must compare the exact merged code; work-in-progress syncs keep the radar live without faking clearance |
| D35 | **Where things live.** `.airspace.json` (committed): `repoId`, `baseBranch`, `generatedGlobs`, optional `lockfiles`/`syncIntervalSec`/`heartbeatSec`. Server URL **and** token: `~/.config/airspace/credentials.json` (0600, keyed by repo id; `$AIRSPACE_CONFIG_DIR`/`$XDG_CONFIG_HOME` respected; `AIRSPACE_SERVER`/`AIRSPACE_TOKEN` override). Per-worktree state in `.git/airspace/` (`session.json` by branch, `sync.json`, `radar.json`, `nudges.json`, `pending.json`, `sync.lock`). Repo id = normalised `origin` URL (`host/owner/name`), else `local/<root commit>`; `--repo-id` overrides | The trigger URL is installation-specific and paired with a token on the Airspace page, so neither belongs in the repo (hard rule 1); worktrees (one per agent) each get their own session and cache |
| D36 | **Hooks installed by `init`, idempotently.** Git: a marked block (`# >>> airspace >>>`) appended to post-commit/post-checkout/post-merge/post-rewrite (background sync, output discarded) and pre-push (foreground, `|| true`); existing hooks and `core.hooksPath` respected. Claude Code: PreToolUse `Read\|Edit\|Write\|MultiEdit\|NotebookEdit` → `hook-pre-edit`, PostToolUse `Edit\|Write\|MultiEdit\|NotebookEdit` → `hook-post-edit` (debounced background sync), written to `.claude/settings.local.json` (machine paths; added to `.git/info/exclude` if not ignored), other hooks untouched | Hooks must never slow or block git or the agent; re-running `init` must change nothing |
| D37 | **Debounce = trailing edge.** A sync within `syncIntervalSec` (30 s, FR2) of the last attempt is skipped and recorded in `pending.json`; with `--background` one delayed child (`sync --after <ms>`) is scheduled so the last edit is always sent. Nothing changed → no request (heartbeat every `heartbeatSec`, 300 s, instead). `--force` skips the debounce | Bursts of edits produce one request; the final state still reaches the server |
| D38 | **Pre-edit nudge rules (F2).** The hook maps the tool's lines (Edit: `old_string` located in the file; Read: offset/limit; Write/NotebookEdit: whole file) to merge-base coordinates through the session's own last-synced hunks, compares with other sessions' cached hunks using the engine's gap semantics: gap 0 → "same lines as yours", ≤ 10 → "next to yours", farther → silent (LOW is radar-only); server POSSIBLE overlaps add "possible interaction"; line numbers are shown in the reader's current coordinates. Line 2 in priority order: human priority, the OPEN/STALE decision on that file, "+N more sessions", advice. Identical nudges are not repeated within 10 min. `bin.js` loads only `hook.js` for this command (no engine, no git process, no network) | ≤ 2 factual lines, only when relevant (NFR2, spike 0.6 wording advice); repeated reads of the same file must not spam the agent |
| D39 | **Sessions.** One per (worktree, branch), UUID created locally; `kind` from `--kind`/`AIRSPACE_KIND`, else `agent` when `CLAUDECODE`/`CURSOR_*`/`CODEX_*` is set, else `human`; issue key from `--issue` or the branch name (`feat/AIR-12-x` → AIR-12; `release-2026` is not a key); intent is one line ≤ 280 chars. `airspace intent` saves and force-syncs | FR1 with zero ceremony; humans and agents use the same CLI |
| D40 | **What counts as work.** Untracked (not ignored) text files are new-file hunks (`-0,0 +1,n`), binary/oversize (> 2 MB) ones are skipped or binary; Airspace's own `.airspace.json` is never a hunk | Agents create files before committing them; but every session adds `.airspace.json`, which would make every pair "overlap" |
