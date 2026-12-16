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
| 1 | | | |
| 2 | | | |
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
