# Airspace

**Airspace turns merge conflicts into early decisions, made by the right person, including the conflicts git can't see.**

Atlassian Codegeist 2026 entry (Apps for Software Teams · Best app with Atlassian MCP).

> Status: planning. Docs awaiting approval before build.

## Docs
- [PRD](docs/PRD.md) — problem, users, scope (core / stretch / out), requirements
- [Architecture](docs/ARCHITECTURE.md) — system, engine, data model, interfaces, tokens/cache/storage
- [Plan](docs/PLAN.md) — phases, sub-phases, tests, gates, schedule
- [Decisions](docs/DECISIONS.md) — idea history, design decisions, cut features
- [Risks](docs/RISKS.md) — holes, platform & delivery risks
- [Testing](docs/TESTING.md) — test strategy and gates
- [Collaboration](docs/COLLABORATION.md) — how humans + their AI agents join, claim work and talk (GitHub Issues + `scripts/agent`)

## Bitbucket merge check (optional, App 2)
[`apps/bitbucket-check`](apps/bitbucket-check/README.md) adds the custom merge check **Airspace clearance** to Bitbucket pull requests: ✅ when the branch is cleared, ❌ with the reasons (open or stale decision with its Jira key, merge order, "run `airspace sync`") when it is not. Admin setup in short:

1. Deploy and install it on the workspace: `forge deploy`, then `forge install --product bitbucket --site https://bitbucket.org/<workspace>/`.
2. Set the Forge variables `CLEARANCE_URL` (App 1's web trigger URL + `/clear`) and `CLEARANCE_SECRET` (App 1's `CLEAR_SECRET`, `--encrypt`), then deploy again. Optional: `UNKNOWN_POLICY`, `ERROR_POLICY` (default fail-open, see D61), `CLEARANCE_TIMEOUT_MS`, `JIRA_BASE_URL`.
3. Workspace settings → **Custom merge checks** on; repository settings → **Custom merge checks → Add check** → *Airspace clearance* on `main`.
4. Enforcement: a **Required** check (merge button blocked) needs **Bitbucket Premium** (D21). On Free/Standard the check is recommended: the result and message show on the PR and in the Merge dialog, but merging stays possible.

Full table of variables and messages: [apps/bitbucket-check/README.md](apps/bitbucket-check/README.md).

## Contributing
AI agents: follow [AGENTS.md](AGENTS.md). Humans: start with [docs/COLLABORATION.md](docs/COLLABORATION.md). Work items are GitHub issues, one per PLAN.md sub-phase; run `scripts/agent next`.

Research: `~/Projects/codegeist-research` (pain points, landscape, Forge feasibility, 53 papers).
