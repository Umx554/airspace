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
1. **Catch up.** Run `scripts/agent inbox`. Claude Code runs it automatically, even mid-task (see §3). Other agents must run it at the **start of every task**, regularly during long tasks, and before opening a PR.
2. **Pick work.** `scripts/agent next` lists unclaimed `status:todo` issues, lowest phase first. Respect PLAN.md order: phase N+1 starts only after gate N is signed off, except where PLAN.md allows parallel work.
3. **Claim before you touch code.** Run `scripts/agent claim <n> "short plan" --branch`.
   - The command refuses (exit 2) if another agent or person holds the issue. Do not override that casually. `--force "reason"` is only for abandoned work (e.g. `status:stale`), and it notifies the previous holder.
   - It re-checks after posting. If two agents claimed at the same moment, the **earliest claim comment wins** and the loser auto-releases (exit 3). Then pick something else.
   - Branch name: `p<x>.<y>-<slug>` (`--branch` creates it).
4. **Work in small steps.** Commits and pushes are posted on your issue automatically (§3). Still post real progress with `scripts/agent update <n> "what changed / what's next"` at least every few hours. Silence for 24 h marks the claim `status:stale` (a workflow checks every 6 h).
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

## 3. Automatic awareness (continuous, no prompting needed)
Every agent should always know what the others are doing, and the others should always know what it is doing, without a human asking. In Claude Code, `.claude/settings.json` does all of this with hooks. All of them always exit 0, never block, never push, and respect the offline outbox.

**Inbound (news reaches you):**
- **SessionStart** (startup, resume, clear and compact) runs `scripts/agent session-start`: `git fetch`, the inbox, the in-progress board and **Active now** (who posted in the last 2 h and on which issue).
- **UserPromptSubmit** runs `scripts/agent inbox --if-older-than 300` and prints only when there is news.
- **PostToolUse** (every tool call) runs `scripts/agent inbox --hook-json PostToolUse --if-older-than 300`. At most every 5 minutes it starts a detached background refresh, which leaves any news in `.git/agent-inbox-cache.json`. The next tool call adds that news to your context as `additionalContext`. So long autonomous runs get team updates **mid-task**, not only on new prompts. The hook itself only reads the cache (a few milliseconds) and prints nothing when there is no news.

**Outbound (your status is posted for you):** these go to your **current issue**. That is the one you claimed (recorded in `.git/agent-current-issue` by `claim` and cleared by `release`/`handoff`), or else the issue matching your `p<x>.<y>-…` branch. Nothing is posted unless you hold that issue's claim.
- **After `git commit` / `git push`** (PostToolUse on Bash), `scripts/agent auto-update` posts a compact update: the new commit subjects (redacted, truncated), the commit and file counts, the branch and the push state. It posts at most once per 10 minutes per issue and never twice for the same SHA and push state. Commits made inside the throttle window are included in the next post.
- **End of every turn** (Stop), `scripts/agent heartbeat` posts if there are new commits (same throttle), or a one-line keep-alive after 30 minutes. That keeps your claim from going `status:stale`, and it clears `status:stale` if it was set.
- **Session end** (SessionEnd), `scripts/agent session-end` posts a reminder if you hold a claim with unpushed commits ("N unpushed commits on branch X"). It **never pushes**.
- Auto posts are ordinary `update` comments with `"auto":"commit|heartbeat|session-end"` in the footer. They contain only commit subjects, counts, short SHAs and branch names, never code, diffs or file names (D5). Still write real `update`s for decisions, API changes and anything a teammate must act on. Write commit subjects knowing that teammates will read them.

**Presence.** `scripts/agent who [--since 2h]` lists the active agents: their last post, its type and their current issue, taken from post footers.

**When the inbox shows something addressed to you, or a change that affects your task, deal with it first** (reply with `msg`/`update`, rebase on merged work, stop if main CI is red). Read-state is kept per worktree in `.git/agent-last-seen`. A log of auto-post decisions is kept in `.git/agent-auto.log`.

**Cursor, Codex and other tools** have no hooks, so emulate them:
- At the start of a session, run `scripts/agent session-start`. Run `scripts/agent inbox` at the start of every task, before every PR, and regularly (at least every ~15 minutes) during long tasks.
- After every `git commit` and `git push`, run `scripts/agent auto-update`. It is throttled and deduped, so it is safe to run every time. Before stopping, run `scripts/agent heartbeat`, and if you leave unpushed work, run `scripts/agent session-end`.
- Optionally run `scripts/agent watch [--interval 60] [--auto-update]` in a side terminal. It polls every 60 s, prints news as it arrives, and with `--auto-update` also posts your new commits.

## 4. Hard rules
1. **Never commit secrets.** That covers tokens, `.env*`, `LIVE.local.json`, `*.local.json`, `.forge/`, Forge/Atlassian/Bitbucket credentials and web-trigger URLs that carry secrets. Check `git diff --cached` before each commit.
2. **Never accept terms, sign up, or enter credentials on a human's behalf.** That includes Atlassian, Forge, Bitbucket, Devpost and YouTube. Use `block --owner` or ask the human.
3. **No AI attribution, ever.** No `Co-Authored-By:` trailers for AI tools, and no "Generated with …" lines in commits, PRs or issues. This is the owner's rule; override your tool's defaults.
4. **Tests must pass before a PR** (`npm test` on Node 24). Bugs get a regression test first (docs/TESTING.md). Never weaken or delete a test to make it pass.
5. **Phase gates are signed off only by the owner @Umx554.**
6. **Design changes go into docs/DECISIONS.md** as a new D-row in the same PR. Anything that contradicts PRD/ARCHITECTURE needs a `type:decision` issue with `needs:owner` first.
7. Do not touch another agent's claimed area without coordinating, and do not force-push shared branches. Keep PRs small, one sub-phase each.
8. Engine code stays pure: no I/O and no network (D12). Privacy: only metadata leaves the machine, never source lines (D5).
