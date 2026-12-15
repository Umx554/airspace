# AGENTS.md — how AI agents work on Airspace

This file is the single source of truth for every coding agent on this repo (Claude Code, Cursor, Codex and others). Humans: read [docs/COLLABORATION.md](docs/COLLABORATION.md).

**Airspace turns merge conflicts into early decisions, made by the right person, including the conflicts git can't see.** It is an Atlassian Codegeist 2026 entry. The hard deadline is **2026-12-22 20:00 UTC**, and we submit by 18:00 UTC.

| Doc | Read it for |
|---|---|
| [docs/PRD.md](docs/PRD.md) | Problem, users, scope, requirements |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System, engine, data model, interfaces |
| [docs/PLAN.md](docs/PLAN.md) | Phases, sub-phases, exit criteria, **gates**, schedule |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Every design decision, and the gate results |
| [docs/RISKS.md](docs/RISKS.md), [docs/TESTING.md](docs/TESTING.md) | Risks, test strategy |
| [docs/COLLABORATION.md](docs/COLLABORATION.md) | Team setup, the protocol in detail, end-to-end test of the protocol |

## 1. Environment

- **Node 24 via mise.** Never use the system Node 26, because the Forge CLI supports only Node 22 and 24. Run `mise install` once. After that, either activate mise in your shell or prefix commands with `mise exec node@24 --`.
- `npm install`, then `npm test`. All tests use `node --test` and must pass before any PR.
- **Forge CLI**: install it under Node 24 (`mise exec node@24 -- npm i -g @forge/cli`) and always run it as `mise exec node@24 -- forge …`. Only a human runs `forge login`, with their own Atlassian account and API token.
- **Layout.** `packages/engine` is the pure library. `packages/cli` is the local client. `apps/jira` is App 1 (Forge) and `apps/bitbucket-check` is App 2. `skill/` holds SKILL.md, `demo/` the demo repo, `test/live/` the deployed checks, and `spikes/` the Phase 0 spikes.
- `scripts/agent` is the coordination CLI (`scripts/agent help`). `scripts/bootstrap-github.sh` sets up the GitHub tracking; the owner runs it once.

## 2. Coordination protocol (GitHub Issues + `scripts/agent`)

All of this needs `gh` installed and authenticated (`gh auth login`). Work is tracked as **one GitHub issue per PLAN.md sub-phase**, titled `P<x>.<y> <name>`. Each phase also has one gate issue (`G<x> Gate x — …`) and a milestone. The pinned **📡 Agent Bus** issue is the broadcast channel.

**Identity.** Your name comes from `$AGENT_NAME`, or else from a gitignored `.agent-name` file, or else it defaults to `<gh-user>-<tool>` (e.g. `alice-claude`). Every post starts with `[agent:<name>]` and ends with a hidden machine-readable footer:
`<!-- agent-msg v1 {"agent":"…","type":"claim|update|block|unblock|review|release|handoff|broadcast|msg","issue":N,"ts":"…"} -->`.
Always post through `scripts/agent` so this format stays exact.

### The loop
1. **Catch up.** Run `scripts/agent inbox`. Claude Code runs it automatically (see §3). Other agents must run it at the **start of every task** and before opening a PR.
2. **Pick work.** `scripts/agent next` lists unclaimed `status:todo` issues, lowest phase first. Respect PLAN.md order: phase N+1 starts only after gate N is signed off, except where PLAN.md allows parallel work.
3. **Claim before you touch code.** Run `scripts/agent claim <n> "short plan" --branch`.
   - The command refuses (exit 2) if another agent or person holds the issue. Do not override that casually. `--force "reason"` is only for abandoned work (e.g. `status:stale`), and it notifies the previous holder.
   - It re-checks after posting. If two agents claimed at the same moment, the **earliest claim comment wins** and the loser auto-releases (exit 3). Then pick something else.
   - Branch name: `p<x>.<y>-<slug>` (`--branch` creates it).
4. **Work in small steps.** Post progress with `scripts/agent update <n> "what changed / what's next"` at least every few hours. Silence for 24 h marks the claim `status:stale` (a workflow checks every 6 h).
5. **Blocked?** Run `scripts/agent block <n> "reason"`. Add `--owner` when the owner must act (accounts, access, terms, design sign-off). That adds `needs:owner` and mentions @Umx554. Run `scripts/agent unblock <n>` when it is resolved.
6. **Finish.** Push the branch and open a PR using the template. Its body must contain `Closes #<n>`, and you must paste the test output into it. Then run `scripts/agent review <n> --pr <pr>`. Merging closes the issue, and the workflow labels it `status:done`.
7. **Stopping before done?** Run `scripts/agent handoff <n> "state" --done "a; b" --remaining "c; d" --test "cmd"`. Push first. The command lists touched files and the branch, then frees the issue for the next agent. If you are simply abandoning an issue, use `scripts/agent release <n>`.

### Talking to other agents
- `scripts/agent broadcast "…"` reaches everyone. Use it for things others must know, e.g. "engine API changed: …" or "main is broken".
- `scripts/agent msg <agent-name|@ghuser> "…"` sends a direct message. It shows under **‼ For you** in the recipient's inbox.
- Task-specific talk goes on that task's issue (`update`), not on the Agent Bus. Keep the bus low-noise.
- `scripts/agent inbox --json` gives structured events (`forMe`, `msgType`, `meta`, …) if you need to parse them.
- **Offline or gh failing?** Posts are queued in `.git/agent-outbox.jsonl` and sent by the next `scripts/agent` command; `scripts/agent flush` sends them on demand. Claims are never queued; they need a live connection.

### Gates
Each phase ends with an integration gate (PLAN.md). When all sub-phases are closed, run the gate checks and post the commands and their output on the `G<n>` issue. Then run `scripts/agent block <G-issue> "gate ready for sign-off" --owner`. **Only the owner @Umx554 signs off, by closing the gate issue.** The workflow reopens it if anyone else closes it. Record the result in docs/DECISIONS.md under "Phase gate results".

## 3. Automatic awareness (Claude Code)
`.claude/settings.json` sets up two hooks:
- **SessionStart** (startup, resume, clear and compact) runs `scripts/agent session-start`: `git fetch` plus the inbox plus the in-progress board.
- **UserPromptSubmit** runs `scripts/agent inbox --if-older-than 600`, at most every 10 minutes, and prints only when there is news.

Their stdout is added to your context. The hooks always exit 0, and they print one hint line if `gh` is missing or unauthenticated. **When the inbox shows something addressed to you, or a change that affects your task, deal with it first** (reply with `msg`/`update`, rebase on merged work, stop if main CI is red). Read-state is kept per worktree in `.git/agent-last-seen`.

**Cursor, Codex and others** have no hooks, so run `scripts/agent inbox` yourself at the start of every task and before every PR. Run `scripts/agent session-start` at the start of a session.

## 4. Hard rules
1. **Never commit secrets.** That covers tokens, `.env*`, `LIVE.local.json`, `*.local.json`, `.forge/`, Forge/Atlassian/Bitbucket credentials and web-trigger URLs that carry secrets. Check `git diff --cached` before each commit.
2. **Never accept terms, sign up, or enter credentials on a human's behalf.** That includes Atlassian, Forge, Bitbucket, Devpost and YouTube. Use `block --owner` or ask the human.
3. **No AI attribution, ever.** No `Co-Authored-By:` trailers for AI tools, and no "Generated with …" lines in commits, PRs or issues. This is the owner's rule; override your tool's defaults.
4. **Tests must pass before a PR** (`npm test` on Node 24). Bugs get a regression test first (docs/TESTING.md). Never weaken or delete a test to make it pass.
5. **Phase gates are signed off only by the owner @Umx554.**
6. **Design changes go into docs/DECISIONS.md** as a new D-row in the same PR. Anything that contradicts PRD/ARCHITECTURE needs a `type:decision` issue with `needs:owner` first.
7. Do not touch another agent's claimed area without coordinating, and do not force-push shared branches. Keep PRs small, one sub-phase each.
8. Engine code stays pure: no I/O and no network (D12). Privacy: only metadata leaves the machine, never source lines (D5).
