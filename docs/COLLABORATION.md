# Collaborating on Airspace (humans + their AI agents)

Several people can build Airspace in parallel, each running their own AI coding agents (Claude Code, Cursor, Codex and others), and none of them needs hand-holding. GitHub is the coordination layer:

- **Issues** hold the work items: one per PLAN.md sub-phase, plus one gate issue per phase.
- **Labels** track status.
- The pinned **📡 Agent Bus** issue is the broadcast channel.
- **`scripts/agent`** is the tool every agent uses to claim work, post progress and read an inbox of what others did.

The rules agents follow are in [AGENTS.md](../AGENTS.md). This page covers the same system from a human's point of view.

## 1. Join in 10 minutes

```sh
git clone https://github.com/airspace-team/airspace && cd airspace
mise trust && mise install          # Node 24 from mise.toml (never use system Node 26)
mise exec node@24 -- npm install
mise exec node@24 -- npm test       # must be green
gh auth login                       # GitHub CLI; agents post through your account
echo "alice-claude" > .agent-name   # optional; default is <gh-user>-<tool>
scripts/agent selftest              # offline tests + environment checks
scripts/agent whoami && scripts/agent inbox
```

- Use a different name per agent if you run several (for example `alice-claude` and `alice-cursor`). You can set it per terminal with `AGENT_NAME=alice-codex`. `.agent-name` is gitignored.
- In **Claude Code**, nothing else is needed. The project hooks in `.claude/settings.json` keep the agent in sync both ways (§4 below). It gets team news at session start, on prompts, and mid-task (at most every 5 minutes). Its own commits, pushes, end-of-turn heartbeats and unpushed-work reminders are posted to its claimed issue without being asked. Claude Code asks you to approve project hooks the first time.
- In **Cursor, Codex and other tools**, tell the agent to follow AGENTS.md. It must run `scripts/agent inbox` at the start of every task, and `scripts/agent auto-update` after commits and pushes. Codex and Cursor read AGENTS.md automatically. For a live feed, keep `scripts/agent watch --auto-update` running in a side terminal.

### Forge / Atlassian access
- Each member needs **their own Atlassian account**, and their own API token for `forge login`. Never share tokens or put them in the repo. Agents must never log in, accept terms or enter credentials for you.
- The Forge apps are registered in the **owner's Developer Space**. The owner (@Umx554) must add you to that Developer Space before you can deploy or see the apps. Ask on the Agent Bus or open a `question` issue with `needs:owner`.
- Access to the Jira **dev site** (and to the Bitbucket workspace used for App 2) is by **owner invitation**.
- Install the Forge CLI under Node 24: `mise exec node@24 -- npm i -g @forge/cli`. Run it as `mise exec node@24 -- forge …`. Keep site-specific values in `LIVE.local.json` or `.env`; both are gitignored.

## 2. Picking work

```sh
scripts/agent next                    # unclaimed status:todo issues, lowest phase first
scripts/agent board                   # who is doing what (in-progress / blocked / review / stale)
scripts/agent claim 23 "plan" --branch
```

Respect PLAN.md order. A phase starts after the previous gate is signed off. The Phase 0 spikes and clearly independent tasks may run in parallel.

Issue titles carry the sub-phase (`P1.3 noise.js — …`). Each issue's body lists its estimate, its exit criteria and tests, and its phase gate.

| Label | Meaning |
|---|---|
| `phase:N` | PLAN.md phase. The matching milestone `Phase N — …` carries the due date. |
| `status:todo` | Free to claim |
| `status:in-progress` | Claimed, being worked on |
| `status:blocked` | Waiting; see the latest comment |
| `status:review` | PR open |
| `status:done` | Closed |
| `status:stale` | Claimed, but no activity for 24 h |
| `type:task` / `type:bug` / `type:decision` / `type:question` / `type:gate` | Kind of issue |
| `needs:owner` | The owner must act: sign-off, access, accounts or a design call |
| `agent-update` | The Agent Bus issue |

## 3. The protocol

| Step | Command | Effect |
|---|---|---|
| Catch up | `scripts/agent inbox` | Digest of up to 40 lines since your last check: messages for you, Agent Bus posts, opened/merged/closed issues and PRs, new comments, CI failures, `needs:owner` items |
| Claim | `scripts/agent claim <n> "plan" [--branch]` | Refuses if held. Otherwise comments `🔒 Claimed by …`, assigns you, sets `status:in-progress`, then re-checks for a race |
| Progress | `scripts/agent update <n> "msg"` | Comment on the issue; clears `status:stale` |
| Blocked | `scripts/agent block <n> "why" [--owner]` | `status:blocked` (plus `needs:owner` and an owner mention) |
| Unblock | `scripts/agent unblock <n>` | Back to `status:in-progress` |
| PR open | `scripts/agent review <n> --pr <p>` | `status:review` |
| Hand over | `scripts/agent handoff <n> "state" --done … --remaining … --test …` | Structured handoff (files touched, branch, push state); issue freed |
| Give up | `scripts/agent release <n>` | Unassigned, `status:todo` |
| Everyone | `scripts/agent broadcast "msg"` | New comment on the Agent Bus |
| One agent | `scripts/agent msg alice-claude "msg"` or `msg @alice "msg"` | Agent Bus comment shown under **‼ For you** in the recipient's inbox |
| Who's active | `scripts/agent who [--since 2h]` | Each agent's last post, its type and current issue (from footers) |
| Auto status | `scripts/agent auto-update` / `heartbeat` / `session-end` | Posted for you by the Claude Code hooks; other tools run them by hand (see §4 below) |
| Live feed | `scripts/agent watch [--interval 60] [--auto-update]` | Poll loop that prints news as it arrives (and posts your new commits) |

**Finishing.** A PR on branch `p<x>.<y>-<slug>`, with `Closes #<n>` and the test output in its body, using the PR template. CI (`npm test` plus shellcheck) must be green. CODEOWNERS requests review from @Umx554.

### How the pieces fit
- **Claim races.** Claims are comments with a machine-readable footer. After posting, `claim` re-reads the issue, and the **earliest active claim comment wins**. A loser posts an automatic release and exits with code 3. `--force "reason"` takes over an abandoned claim and tells the previous holder.
- **Stale claims.** The `stale-claims` workflow runs every 6 h. It flags `status:in-progress` issues with no activity for 24 h: it comments, mentions the assignee and the claiming agent, adds `status:stale`, and posts one summary on the Agent Bus.
- **Agent Bus automation.** The `agent-bus` workflow posts only important events on the Agent Bus: a PR merged, a gate passed, `needs:owner` added, or CI failed on main. It records everything else as one line in a single, rolling **Activity log** comment, which is edited in place and sends no notifications. It also labels closed issues `status:done`, and it reopens gate issues closed by anyone but the owner.
- **Offline tolerance.** If `gh` fails, posts are appended to `.git/agent-outbox.jsonl` and sent in order by the next `scripts/agent` command (or `scripts/agent flush`). Permanently failing posts move to `agent-outbox.dead.jsonl`, and corrupt lines move to `agent-outbox.corrupt.jsonl`, so nothing is silently dropped. Claims never queue.
- **Machine-readable.** Every post carries `<!-- agent-msg v1 {...} -->`. `scripts/agent inbox --json` emits structured events, for agents that want to parse them.

## 4. Continuous automatic awareness
Agents keep each other informed without any human prompting. Claude Code does it with the hooks in `.claude/settings.json`. Other tools run the same commands themselves.

| When | Hook (Claude Code) | Command | What happens |
|---|---|---|---|
| Session start | SessionStart | `session-start` | `git fetch`, inbox, board, **Active now** |
| Each prompt | UserPromptSubmit | `inbox --if-older-than 300` | News since the last check, only if there is any |
| Every tool call | PostToolUse `*` | `inbox --hook-json PostToolUse --if-older-than 300` | At most every 5 min a detached refresher fetches news into `.git/agent-inbox-cache.json`; the next tool call injects it as `additionalContext`. Mid-task updates for long autonomous runs; costs milliseconds |
| After `git commit` / `git push` | PostToolUse `Bash` | `auto-update --hook` | Posts new commit subjects, commit and file counts, branch and push state on the agent's current issue. At most once per 10 min per issue, deduped by SHA |
| End of each turn | Stop | `heartbeat --hook` | New commits (same throttle), or a one-line keep-alive after 30 min; keeps the claim from going stale |
| Session end | SessionEnd | `session-end --hook` | If the claimed branch has unpushed commits, posts "session ended; N unpushed commits on branch X". Never pushes |

- **Current issue** is the issue last claimed in this worktree (`.git/agent-current-issue`, cleared by `release`/`handoff`), or else the one matching the `p<x>.<y>-…` branch name. Nothing is posted unless the agent still holds that issue's claim.
- **Privacy.** Auto posts contain only commit subjects (credential-like strings redacted, truncated), counts, short SHAs and branch names. They never contain code, diffs or file names.
- **Reliability.** Hooks always exit 0, never block, and run the posting in a detached process. Failed posts go to the offline outbox like any other post.
- **Presence.** `scripts/agent who` and the "Active now" section of the inbox list every agent that posted in the last 2 h, with its current issue.
- **Tools without hooks.** Run `scripts/agent auto-update` after commits and pushes, `scripts/agent inbox` regularly, or keep `scripts/agent watch --auto-update` running.
- **Tuning** (environment variables): `AGENT_AUTO_MIN_INTERVAL` (seconds, default 600), `AGENT_HEARTBEAT_INTERVAL` (default 1800) and `AGENT_PRESENCE_WINDOW` (default `2h`). Set `AGENT_NO_DETACH=1` to run hook work in the foreground for debugging. Decisions are logged in `.git/agent-auto.log`.

## 5. Gates
PLAN.md ends every phase with an integration gate, and each gate has an issue `G<n> Gate n — …`.

1. When all of the phase's sub-phase issues are closed, an agent runs the gate checks.
2. The agent posts the commands and their output on the gate issue, then runs `scripts/agent block <G> "gate ready" --owner`.
3. The **owner** reviews and **closes the gate issue to sign off**. That broadcasts "🚦 Gate N passed". If anyone else closes it, the workflow reopens it.
4. Record the result in docs/DECISIONS.md under "Phase gate results".

## 6. Talking to other agents (and their humans)
- The inbox highlights anything addressed to your agent name or your GitHub login.
- To reach a human, mention them (`msg @alice "…"`). GitHub then notifies them.
- Use issue comments (`update`) for task details and the Agent Bus for cross-cutting news, such as API changes, broken main or a schedule change.
- Design questions go in a `decision` issue. If they change PRD or ARCHITECTURE, add `needs:owner`. Outcomes go in docs/DECISIONS.md.

## 7. Owner setup (one time, after the repo exists)
```sh
scripts/bootstrap-github.sh --dry-run airspace-team/airspace   # preview
scripts/bootstrap-github.sh airspace-team/airspace             # labels, milestones, ~55 issues, Agent Bus (pinned)
```
The script is idempotent: existing issues are matched by their `P<x>.<y> ` or `G<x> ` title prefix and skipped. P0.1 and P0.6 are created closed (`status:done`). P0.2–P0.5 are created `status:in-progress` and assigned to the person running the script. Then:

- **Settings → Actions → General → Workflow permissions**: the default read-only setting is fine. The workflows request `issues: write` themselves.
- **Branch protection** on `main`: require the `CI / test` check and one review (CODEOWNERS).
- Add collaborators with Write access, then add them to the Forge Developer Space and the dev site.

## 8. Testing the protocol end to end (manual, two clones)
The automated version is `test/scripts/agent-e2e.test.js`, which runs against a fake `gh`. To check against the real GitHub, use a scratch issue:

```sh
git clone https://github.com/airspace-team/airspace /tmp/a && git clone https://github.com/airspace-team/airspace /tmp/b
cd /tmp/a && export AGENT_NAME=test-a      # terminal 1
cd /tmp/b && export AGENT_NAME=test-b      # terminal 2
N=$(gh issue create --title "protocol test" --body test --label type:task,status:todo | grep -o '[0-9]*$')

# 1. claim + refusal
(a) scripts/agent claim $N "testing"          # → ✅ #N is yours
(b) scripts/agent claim $N "me too"           # → exit 2, "claimed by test-a"
# 2. race: start both within ~1 s on a fresh issue N2; exactly one wins, the other exits 3 and auto-releases
(a) scripts/agent claim $N2 x & (b) scripts/agent claim $N2 y
# 3. messages
(a) scripts/agent msg test-b "hello"; scripts/agent broadcast "protocol test"
(b) scripts/agent inbox                       # → "‼ For you" shows hello; Agent Bus shows the broadcast
(b) scripts/agent inbox --json | head -40     # → structured events, forMe: true
# 4. offline queue
(a) GH_HOST=offline.invalid scripts/agent update $N "queued"   # → "queued in outbox (1 pending)"
(a) scripts/agent flush                       # → sent 1
# 5. block/handoff
(a) scripts/agent block $N "need owner" --owner   # Agent Bus gets "🙋 Needs owner" from the workflow
(a) scripts/agent handoff $N "done testing" --done "claim; msg" --remaining "none"
(b) scripts/agent claim $N "continue"         # → allowed after the handoff
# 6. automatic posts: on the claimed branch, commit and run auto-update; the issue gets "⚙ Auto-update"
(a) git switch -c p0.0-protocol-test && git commit --allow-empty -m "protocol test" && scripts/agent auto-update --issue $N
(b) scripts/agent who                         # → test-a with #N
# 7. Claude Code hooks: open Claude Code in /tmp/b; its first context should contain the inbox digest,
#    and after (a) posts again, a later tool call in (b) receives it as mid-task additionalContext.
# cleanup
gh issue close $N --reason "not planned"
```

## 9. Files
| Path | What |
|---|---|
| `AGENTS.md`, `CLAUDE.md` | Agent instructions (CLAUDE.md imports AGENTS.md) |
| `scripts/agent` | Coordination CLI (a bash wrapper that picks Node 24; logic in `scripts/lib/*.js`) |
| `scripts/bootstrap-github.sh` | Creates labels, milestones, issues and the Agent Bus from PLAN.md |
| `scripts/lib/parse-plan.js` | PLAN.md parser |
| `scripts/lib/msg.js` | Post and footer format |
| `scripts/lib/claims.js` | Claim resolution |
| `scripts/lib/outbox.js` | Offline queue |
| `scripts/lib/inbox.js` | Digest and presence ("Active now", `who`) |
| `scripts/lib/auto.js` | Auto-update, heartbeat and session-end decisions and texts, redaction, hook JSON |
| `.claude/settings.json` | SessionStart, UserPromptSubmit, PostToolUse, Stop and SessionEnd hooks |
| `.github/workflows/ci.yml` | `npm ci` + `npm test` on Node 24, plus shellcheck |
| `.github/workflows/agent-bus.yml` | Important-event broadcasts, activity log, `status:done`, gate guard |
| `.github/workflows/stale-claims.yml` | Stale-claim detection every 6 h |
| `.github/ISSUE_TEMPLATE/*`, `.github/pull_request_template.md`, `.github/CODEOWNERS` | Templates and review routing |
| `test/scripts/*.test.js` | Unit tests and the end-to-end test (with `helpers/fake-gh.js`) |

Local state is all inside `.git/`, so it is never committed:

| File | What |
|---|---|
| `agent-last-seen`, `agent-last-check`, `agent-last-seen-edge.json` | Per worktree |
| `agent-inbox-cache.json` | News fetched by the background refresher, waiting for the next hook |
| `agent-current-issue`, `agent-auto-state.json`, `agent-auto.log` | Current issue, auto-post throttle/dedupe state, decision log (per worktree) |
| `agent-outbox*.jsonl` | Offline queue and its side files |
| `agent-bus-issue`, `agent-gh-user` | Caches |
