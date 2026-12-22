# Airspace — Product Requirements Document

**Status:** Draft v1, awaiting approval · **Date:** 2026-12-15 · **Owner:** Umer Nazir
**Hackathon:** Atlassian Codegeist 2026 · Category: Apps for Software Teams · Bonus target: Best app with Atlassian MCP
**Deadline:** Tue 22 Dec 2026, 12:00 PT (20:00 UTC). No edits after.

---

## 1. One-liner
**Airspace turns merge conflicts into early decisions, made by the right person, including the conflicts git can't see.**

> Git sees your code after you're done. Airspace sees it while you work.

## 2. Problem
Teams now run many AI coding agents (Claude Code, Cursor, Codex, Copilot, Rovo Dev) alongside humans, each in its own branch/worktree. Nobody can see anyone else's in-progress work until merge.

Evidence (sources in `~/Projects/codegeist-research`):
- 27.67% of 107K+ agent PRs had textual merge conflicts in merge simulation (D. Ogenrwot and J. Businge, "AgenticFlict: A Large-Scale Dataset of Merge Conflicts in AI Coding Agent Pull Requests on GitHub," [arXiv:2604.03551](https://arxiv.org/abs/2604.03551), 2026).
- Paired agents succeed ~30% less often than solo (A. Khatua, H. Zhu, P. Tran et al., "CooperBench: Why Coding Agents Cannot be Your Teammates Yet," [arXiv:2601.13295](https://arxiv.org/abs/2601.13295), 2026).
- Making peer activity visible in a shared Git workspace cut destructive concurrent edits ~47% (H. Özaytürk and F. Buzluca, "Coordinating Agents on a Shared Git Workspace: An Empirical Study of Action-Space Observation for Agentic Software Engineering," ESEM 2026, LIPIcs vol. 394, [doi:10.4230/LIPIcs.ESEM.2026.18](https://doi.org/10.4230/LIPIcs.ESEM.2026.18)); a shared claim log cut duplicate work 78% → 0% (D. Sarkar, "Before the Pull Request: Mining Multi-Agent Coordination," [arXiv:2606.19616](https://arxiv.org/abs/2606.19616), 2026).
- No paper or product detects two "clean" merges that break each other (papers.md, cross-paper gaps).
- ~40% of GitHub PRs are agent-initiated; review is the #1 delivery bottleneck for 45% of orgs.

**Conflicts are not the enemy — they are signals** that two changes affect the same behaviour and someone in charge must decide. Today they are:
1. **Late** — found at merge, after hours of wasted work.
2. **Misrouted** — resolved by whoever merges second (often an agent), not the owner.
3. **Invisible** when git merges "cleanly" but behaviour breaks (silent conflicts).
4. **Noisy** — lockfiles/formatting conflicts waste attention.

## 3. Users
| Persona | Need |
|---|---|
| **Tech lead / code owner** | Know early when two tasks change the same behaviour; decide once, with both intents side by side. |
| **Developer (human)** | Never blocked; get told when someone (or some agent) is working in their area. |
| **AI coding agent** | Cheap, relevant context ("someone is editing lines 200–340 here") at the moment of editing. |
| **Hackathon judge** | Install, click "Load demo scenario", see the real engine work in < 5 minutes. |

## 4. Principles (non-negotiable)
1. **Never lock, never block work.** Awareness only. The only gate is the final merge clearance, and only for open/stale decisions.
2. **Language-agnostic.** Operates on git diff hunks (line ranges), never on functions/AST.
3. **Near-zero tokens.** No LLM reads code. Agents get 1–2 lines only when relevant.
4. **Private by default.** Only paths, line ranges and hashes leave the machine. Never code.
5. **Deterministic decisions.** Rules, not LLMs, decide. AI only explains.
6. **Honest about limits.** Never claim "all clear"; show unknown activity; silent conflicts are "possible".
7. **Humans outrank agents.**

## 5. Scope

### 5.1 Core (MVP — must ship)
| ID | Feature | Description |
|---|---|---|
| F1 | **Local client `airspace`** | CLI + git hooks + Claude Code hooks. Computes `git diff --unified=0` vs merge-base, fingerprints hunks, hashes changed identifiers, syncs metadata (debounced, delta). |
| F2 | **Pre-edit nudge** | Claude Code `PreToolUse` hook reads local radar cache; if the file/lines overlap someone else's work, injects ≤2 lines. Otherwise nothing. |
| F3 | **Overlap engine** | Classifies overlaps: noise / same-file-far (ignore) / nearby (nudge) / same-lines (decision candidate) / shared-identifier (possible silent conflict). Drift-tolerant via fingerprints. |
| F4 | **Early decisions** | High-severity overlaps with differing intents create a Decision in Jira: both intents side by side, routed to the owner. Pinned to code snapshots; auto-stale if those lines change. |
| F5 | **Merge plan** | Recommends merge order across active branches; writes Jira "blocks" links; cycles become decisions. |
| F6 | **Merge clearance** | Exact check at merge time: are decisions for this code decided and not stale? Anything new on target overlapping? |
| F7 | **Bitbucket merge-check app** | Second Forge app; `bitbucket:mergeCheck` on-merge asks the Jira app for clearance and blocks if not cleared. |
| F8 | **Jira UI** | "Airspace" project page (live radar, decisions, merge plan, unknown activity) + issue panel (this issue's work, overlaps, decisions). |
| F9 | **MCP tools + skill.md** | `rovo:mcp` tools: declare intent, get briefing (≤300 tokens), check area, get clearance. Open-source `skill.md` for third-party agents. **Bonus prize target.** |
| F10 | **Demo scenario** | One click seeds simulated agents/sessions/hunks so judges test the real engine with no setup. |

### 5.2 Stretch (recorded; only if ahead of plan)
| ID | Feature | Why deferred | Cost |
|---|---|---|---|
| S1 | **Rovo agent "Clerk"** | Nice for humans ("who's near payments?"), not core to the story. Cheap since it reuses actions. | ~0.5 day |
| S2 | **Baton (handoff/resume)** | Not core to the conflict story; ReadyBrief (competitor) already does handoffs. | ~0.5 day |
| S3 | **GitHub merge clearance** | Needs pasted token + branch protection; Bitbucket is native Forge and Atlassian-native for judges. | ~1 day |
| S4 | **Deep silent-conflict detection** | Needs per-language parsing or running tests; infeasible in a week and noisy if weak. MVP keeps identifier-hash matching. | weeks |
| S5 | **Teamwork Graph integration** | Write is EAP (not installable on judges' sites); only one bonus counts and we target MCP. | ~1 day, risky |
| S6 | **Jira development-panel provider** | Nice native display of sessions; not required. | ~0.5 day |
| S7 | **Forge Realtime live updates** | Polling is enough for MVP. | ~0.5 day |

### 5.3 Out of scope (and why)
- **Replacing git / new VCS core** — crowded (Anthropic Scion, GitLab, Entire, GitButler, Zed DeltaDB); not submittable as a Forge app.
- **Any locking (file, function, line)** — creates friction; functions don't exist in every language; large shared functions need many editors.
- **AI code review / "proof report"** — Atlassian's own Code Reviewer exists; low innovation score.
- **Auto-resolving conflicts** — conflicts are signals for humans; LLM merge resolution is unreliable (<60% best case, papers).

## 6. Requirements

### 6.1 Functional
- FR1 A session = (actor [agent|human], actor label, Jira issue, repo, branch, base SHA, intent text, heartbeat).
- FR2 Client syncs only on change, ≥30 s apart, sending only changed hunks (delta).
- FR3 Hunks carry: path, old/new line range, context fingerprint, identifier hashes, whitespace-only flag.
- FR4 Noise rules: lockfiles, generated paths (configurable globs), whitespace-only → ignored.
- FR5 Severity: same lines → HIGH; within 10 lines → MED; shared changed identifier hash → POSSIBLE; same file > 10 lines apart → LOW (radar only).
- FR6 Decision created only for HIGH with two different sessions whose intents differ; routed: CODEOWNERS → Jira component lead → issue reporter.
- FR7 Decision pinned to both sides' fingerprints; becomes STALE only if pinned region's fingerprint changes; re-ask max once/hour, then escalate.
- FR8 Merge plan = topological order over overlap graph (foundational/smaller first); cycles → one decision.
- FR9 Clearance(repo, branch, head SHA) → CLEARED | BLOCKED(reasons) | UNKNOWN; computed against the exact head SHA.
- FR10 After any merge, all remaining sessions on that target are re-evaluated.
- FR11 Pushed branches with no Airspace session shown as "unknown activity".
- FR12 Sessions expire after missed heartbeats (default 30 min); data purged after 7 days.

### 6.2 Non-functional
- NFR1 Pre-edit nudge < 50 ms (local cache only, no network).
- NFR2 Agent-facing text: nudge ≤ 2 lines; briefing ≤ ~300 tokens.
- NFR3 Within Forge limits: SQL 150 DML/s, 5 s SELECT, 55 s function timeout, 1 GiB/install.
- NFR4 No source code stored or transmitted; identifiers sent only as salted hashes.
- NFR5 Installable on a clean judge site via install link with written setup steps.
- NFR6 Every module has unit tests; every phase has an integration gate.

## 7. Success criteria
- **Demo:** two agents edit `engine.c` concurrently → both nudged → decision raised in Jira on overlapping retry logic → owner decides → merge plan → Bitbucket check blocks the stale one, clears after rebase → zero surprise conflicts.
- **Judge test:** clean site install + "Load demo scenario" works end-to-end without CLI.
- **Rubric:** each of the 5 criteria has a concrete answer (see `PLAN.md` §Rubric map).

## 8. Known limitations (stated openly in submission)
- Only sees work from participants; non-participants appear as "unknown activity".
- Silent-conflict detection is heuristic ("possible interaction"), not proof.
- Without Bitbucket merge check installed, clearance is advisory.
- Line-level overlap ≠ semantic conflict; thresholds tuned to minimise noise.
