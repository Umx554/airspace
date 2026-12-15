# Next session — start here

**Date of handoff:** 2026-12-15 · **Deadline:** Tue 22 Dec 2026 20:00 UTC (submit by 18:00 UTC)

## Where we are
- Phase 0 (spikes) ✅ **all passed** — details in `spikes/*/RESULT.md`, summary in `docs/DECISIONS.md` (Gate 0 + D18–D23). **Owner sign-off on Gate 0 still needed.**
- Next: **Phase 1 — Engine** (`packages/engine`, pure library), sub-phases 1.1–1.8 in `docs/PLAN.md`.
- Collaboration system (AGENTS.md, scripts/agent, .github/, hooks) was being built by an agent at handoff — check whether its files are complete; then run `scripts/bootstrap-github.sh` to create labels/issues/milestones and pin "📡 Agent Bus". Then do the two-clone E2E test described in `docs/COLLABORATION.md`.

## Environment facts
- Node 24 via mise (`mise.toml`); always `mise exec node@24 -- …` in non-interactive shells. Forge CLI 16.1.0 installed under node 24.
- Forge: logged in as owner; Developer Space `airspace` id `f1046ddc-9a53-4784-b85f-2bb713464977`. New apps: `forge register <name> -s <id>` — **owner must accept terms interactively**.
- Dev site: https://one-atlas-gefz.atlassian.net — Jira space **AIR** ("Airspace Demo"), issue AIR-1.
- Spike apps installed: airspace-spike-sql (dev), -webtrigger (dev), -mcp (dev+prod, tools exposed on prod), -bbcheck (Bitbucket workspace `airspace-demo`, dev).
- Claude Code MCP server `airspace-spike` added (local scope for ~/Projects/airspace), authenticated.
- Bitbucket: workspace/repo `airspace-demo`; branches main, feature-blocked, feature-ok; PR #1 (BLOCKED), PR #2 (CLEARED); check "Airspace clearance" on main, **not Required** (needs Premium).
- Secrets: `spikes/webtrigger/LIVE.local.json` (gitignored, chmod 600) — never commit.

## Rules
Follow `AGENTS.md` (if present) / `docs/`. No AI attribution in commits/PRs. Owner signs off each gate. Never accept terms or enter credentials for the owner.

## Pending at handoff
- GitHub repo `Umx554/airspace` (private) created, but first push was rejected: gh token lacks `workflow` scope. Fix: `gh auth refresh -h github.com -s workflow`, then `git push -u origin master` (consider renaming branch to `main` first: `git branch -m main && git push -u origin main`).
- Then: `scripts/bootstrap-github.sh` (labels, issues, milestones, Agent Bus), add collaborators, E2E test of scripts/agent with two clones.
- Owner sign-off on Gate 0, then start Phase 1 (engine).
