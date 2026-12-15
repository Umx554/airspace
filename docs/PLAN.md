# Airspace — Build Plan (phases, sub-phases, gates)

**Status:** Draft v1, awaiting approval · **Start:** 2026-12-15 · **Hard deadline:** 2026-12-22 20:00 UTC
**Rule:** each sub-phase ends with its tests green. Each phase ends with an **integration gate**; we do not start the next phase until the gate passes and you sign it off.

Legend: ⏱ estimate · ✅ exit criteria · 🧪 tests

---

## Phase 0 — Setup & risk spikes  (Dec 15–16)
Goal: prove every risky platform assumption before building on it.

| # | Sub-phase | ⏱ | ✅ Exit criteria / 🧪 tests |
|---|---|---|---|
| 0.1 | Repo tooling: monorepo layout, Node 24 via mise, `node --test`, lint, `.gitignore` | 1h | `npm test` runs (0 tests) |
| 0.2 | Spike: Forge SQL — migrations + insert/select from a resolver | 2h | Deployed; row round-trips; migration re-run is idempotent |
| 0.3 | Spike: web trigger + bearer token from a local `curl` | 1.5h | 401 without token, 200 with; payload echoed |
| 0.4 | Spike: `rovo:mcp` tool called from Claude Code (`asApp` write) | 2h | Claude Code `/mcp` connects; tool returns data; Jira comment created |
| 0.5 | Spike: Bitbucket free workspace + `bitbucket:mergeCheck` calling App 1 web trigger | 2.5h | Merge blocked when App 1 returns BLOCKED; allowed on CLEARED |
| 0.6 | Spike: Claude Code `PreToolUse` hook prints context line | 0.5h | Line appears in agent context; exit 0 never blocks |

**Gate 0:** all 6 pass, or a documented fallback is chosen (see RISKS.md). Results recorded in DECISIONS.md.

## Phase 1 — Engine (pure library)  (Dec 16–17)
No Forge, no network. Everything else depends on this.

| # | Sub-phase | ⏱ | 🧪 Unit tests (fixtures in `packages/engine/test/fixtures`) |
|---|---|---|---|
| 1.1 | `diff.js` — parse `git diff --unified=0 -M` → hunks (adds, deletes, renames, binary skip) | 2h | add-only, delete-only, multi-hunk, rename, binary, CRLF, no-newline-EOF |
| 1.2 | `fingerprint.js` — normalised context hash; base-coordinate mapping | 2h | same region w/ shifted lines matches; different region doesn't; whitespace-insensitive |
| 1.3 | `noise.js` — lockfiles, generated globs, whitespace-only | 1h | each lockfile type; custom glob; ws-only flagged |
| 1.4 | `identifiers.js` — extract, stop-list, salted hash | 1h | C, Python, YAML, SQL samples; stop-words excluded; same salt → same hash |
| 1.5 | `overlap.js` — severity HIGH/MED/POSSIBLE/LOW + routing | 2h | table-driven: intersect, gap 10/11, shared id, same session ignored, human priority |
| 1.6 | `decisions.js` — create / pin / stale / re-ask throttle / escalate | 2h | stale only when pinned fp changes; ≤1 re-ask/h; escalation on 2nd |
| 1.7 | `mergeplan.js` — topo order + cycle detection | 1.5h | chain, diamond, cycle → decision, decided precedence respected |
| 1.8 | `clearance.js` — verdict for (session, headSha) | 1h | unsynced SHA blocked; open/stale decision blocked; plan order blocked; clean cleared |

**Gate 1:** ≥ 90% line coverage on engine; a scripted "two branches on demo repo" scenario produces the expected overlaps, decision and order.

## Phase 2 — Local client CLI  (Dec 17–18)

| # | Sub-phase | ⏱ | 🧪 Tests (temp git repos) |
|---|---|---|---|
| 2.1 | `airspace init` — config `.airspace.json`, token storage (`~/.config/airspace`), repo id, install hooks | 1.5h | config written; hooks installed idempotently; token not in repo |
| 2.2 | `airspace intent "<text>" --issue KEY` — session create/update | 0.5h | session payload correct |
| 2.3 | `airspace sync` — diff vs merge-base, delta vs last sync, debounce ≥30 s, pre-push forced sync | 2h | delta only sends changes; debounce respected; pre-push sends head SHA |
| 2.4 | Radar cache — `.git/airspace/radar.json`, version check | 1h | no refetch when version unchanged |
| 2.5 | `airspace hook-pre-edit` — Claude Code hook; resolve lines from tool input; ≤2 lines; <50 ms | 1.5h | overlap → message; none → silent; timing test |
| 2.6 | `airspace status` — human-readable radar in terminal | 0.5h | snapshot test |

Server is mocked in Phase 2 (local fake ingest server).
**Gate 2:** two temp clones + mock server: editing overlapping lines produces nudges in both; non-overlap silent.

## Phase 3 — Forge backend (App 1)  (Dec 18)

| # | Sub-phase | ⏱ | 🧪 Tests |
|---|---|---|---|
| 3.1 | Manifest skeleton, SQL schema + migrations | 1h | `forge lint` clean; tables exist after deploy |
| 3.2 | Client token issue/revoke + web trigger auth | 1h | unit (hashing) + deployed curl |
| 3.3 | `/ingest`, `/radar`, `/heartbeat` using engine | 2h | unit with SQL mocked; deployed round-trip with real CLI |
| 3.4 | Decision → Jira issue + links; owner routing (CODEOWNERS → component lead → reporter) | 2h | issue created once (idempotent); stale updates same issue |
| 3.5 | Merge plan → Jira "Blocks" links (idempotent) | 1h | links created/removed correctly |
| 3.6 | `/clear` endpoint | 0.5h | engine verdict surfaces correctly |
| 3.7 | Scheduled trigger: expiry + 7-day purge + re-evaluation | 0.5h | expired session removed |

**Gate 3:** real CLI on two real clones → real decision issue appears in Jira on dev site.

## Phase 4 — MCP tools + skill.md  (Dec 19 AM)

| # | Sub-phase | ⏱ | 🧪 Tests |
|---|---|---|---|
| 4.1 | Actions + `rovo:mcp` (declare, brief, check, clearance, report) + `app.rovo` | 2h | each tool from Claude Code returns expected shape |
| 4.2 | Briefing ranker, ≤300 tokens | 1h | token-length test on large radar |
| 4.3 | `skill/SKILL.md` — when/how agents call tools | 0.5h | Claude Code follows it in a dry run |

**Gate 4:** an agent with **no CLI** can declare, report, get briefed and check clearance purely via MCP.

## Phase 5 — Jira UI + demo scenario  (Dec 19 PM – Dec 20 AM)

| # | Sub-phase | ⏱ | 🧪 Tests |
|---|---|---|---|
| 5.1 | Airspace project page: radar table, unknown activity, merge plan | 3h | renders with demo data; empty state |
| 5.2 | Decision UI: both intents side by side, choice buttons, stale badge | 2h | choice persists; stale shown after fp change |
| 5.3 | Issue panel: this issue's sessions/overlaps/decisions | 1.5h | renders on issue with/without data |
| 5.4 | Client tokens UI (issue/revoke) + settings (noise globs, timeouts) | 1h | token shown once; revoke works |
| 5.5 | **"Load demo scenario"** — seeds simulated sessions/hunks, runs real engine | 1.5h | one click → decision + plan appear; "Reset demo" cleans up |

**Gate 5:** a person who has never seen the app understands the radar and resolves a decision in < 2 minutes.

## Phase 6 — Bitbucket merge-check app (App 2)  (Dec 20)

| # | Sub-phase | ⏱ | 🧪 Tests |
|---|---|---|---|
| 6.1 | App 2 scaffold, `on-merge` + `on-code-pushed` triggers | 1h | lint; deploy to Bitbucket workspace |
| 6.2 | Call App 1 `/clear` with shared secret; map verdict → `{success, message}` | 1h | unit + live PR blocked/cleared |
| 6.3 | Configuration (App 1 URL + secret) + admin docs | 0.5h | fresh install following docs works |

**Gate 6:** full demo flow on Bitbucket: stale decision blocks merge; decide + rebase → cleared.

## Phase 7 — Hardening & judge readiness  (Dec 20 PM – Dec 21 AM)

| # | Sub-phase | ⏱ | ✅ |
|---|---|---|---|
| 7.1 | Production deploy; install link; install on a **second clean site** | 1.5h | works from zero following README |
| 7.2 | README + judge setup guide (MCP enable in Connected apps, CLI optional, Bitbucket optional) | 1.5h | someone follows it cold |
| 7.3 | Error handling, rate-limit backoff, privacy check (no code leaves machine — verified by inspecting payloads) | 1.5h | payload audit test |
| 7.4 | Demo repo + two-agent script (`demo/run.sh`) | 1h | reproducible run |

**Gate 7:** clean-site install + demo scenario + one real two-agent run all pass.

## Phase 8 — Stretch (only if Gate 7 passed early)
Order: S1 Clerk → S2 Baton → S6 dev panel → S7 Realtime → S3 GitHub → S5 Teamwork Graph. S4 deep semantic is post-hackathon. Each stretch item gets its own mini-gate; none may break Gate 7.

## Phase 9 — Submission  (Dec 21 PM – Dec 22, submit by 18:00 UTC = 2h buffer)

| # | Sub-phase | ✅ |
|---|---|---|
| 9.1 | Video script → record → edit (< 5 min, no copyrighted music) → YouTube public | link works logged-out |
| 9.2 | Devpost write-up: problem, who, how, tech requirement, limitations, MCP bonus write-up | reviewed |
| 9.3 | GitHub repo public (MIT), SKILL.md open-source, docs | link works |
| 9.4 | Submit: category Software Teams, bonus Best app with Atlassian MCP, install link, instructions | submitted + screenshot |

## Rubric map (how each phase scores)
| Criterion | Delivered by |
|---|---|
| Technical | Engine (P1), CLI hooks (P2), backend (P3), Bitbucket gate (P6) — real, non-hardcoded, judge-testable (P5.5) |
| Design | Jira UI (P5), decision UX, demo scenario, docs (P7) |
| Impact | Research-backed problem; honest limits (PRD §8); video (P9) |
| Innovation | Pre-merge decisions + silent-conflict hints + cross-vendor; no locking |
| Presentation | Video story: "git merges clean, prod breaks — Airspace caught it on day 1" |

## Schedule at a glance
| Date | Phases |
|---|---|
| Tue 15 Dec | P0.1–0.3 |
| Wed 16 Dec | P0.4–0.6, P1.1–1.4 |
| Thu 17 Dec | P1.5–1.8, P2.1–2.3 |
| Fri 18 Dec | P2.4–2.6, P3 |
| Sat 19 Dec | P4, P5.1–5.2 |
| Sun 20 Dec | P5.3–5.5, P6, P7.1 |
| Mon 21 Dec | P7.2–7.4, P8 (if time), P9.1–9.2 |
| Tue 22 Dec | P9.3–9.4 — submit by 18:00 UTC (deadline 20:00 UTC) |
