# Airspace

**Airspace turns merge conflicts into early decisions, made by the right person, including the conflicts git can't see.**

Atlassian Codegeist 2026 entry (Apps for Software Teams · Best app with Atlassian MCP). Built on Forge for Jira, with an optional Bitbucket merge check.

> Git sees your code after you're done. Airspace sees it while you work.

**Judges:** the cold setup guide is [docs/JUDGES.md](docs/JUDGES.md). The short version is [Try it in 2 minutes](#try-it-in-2-minutes).

## The problem

Teams now run several AI coding agents (Claude Code, Cursor, Codex, Copilot, Rovo Dev) next to their developers. Each one works in its own branch or worktree, and none of them can see what the others are changing until merge time. By then:

1. **It's late.** The conflict shows up at merge, after hours of work on both sides.
2. **The wrong person resolves it.** Whoever merges second settles it, often an agent, not the owner of that code.
3. **Some conflicts are invisible.** Git merges two branches "cleanly", but one renamed or changed something the other relies on, and the behaviour breaks.
4. **It's noisy.** Lockfile and formatting conflicts take attention away from the real ones.

Research behind the problem, from our [PRD](docs/PRD.md#2-problem): 27.67% of 107K+ AI-agent pull requests had textual merge conflicts in merge simulation [1], and letting agents see each other's activity in a shared Git workspace cut destructive concurrent edits by ~47% on SWE-Bench Pro [2].

[1] D. Ogenrwot and J. Businge, "AgenticFlict: A Large-Scale Dataset of Merge Conflicts in AI Coding Agent Pull Requests on GitHub," [arXiv:2604.03551](https://arxiv.org/abs/2604.03551), 2026.  
[2] H. Özaytürk and F. Buzluca, "Coordinating Agents on a Shared Git Workspace: An Empirical Study of Action-Space Observation for Agentic Software Engineering," ESEM 2026, LIPIcs vol. 394, [doi:10.4230/LIPIcs.ESEM.2026.18](https://doi.org/10.4230/LIPIcs.ESEM.2026.18).

A conflict is a signal that two changes affect the same behaviour and someone has to decide. Airspace moves that decision to the moment the overlap starts, and gives it to the right person.

## What Airspace does

```
radar  →  decision issue in Jira, routed to the right person  →  merge order  →  merge check follows the decision
```

1. **Radar.** Each agent or person reports which line ranges their branch changes, compared with the merge base. This comes from the CLI and its git and Claude Code hooks, or from an agent calling the MCP tools. Airspace's engine sorts every overlap into a level:
   - **HIGH:** the same lines.
   - **MED:** within 10 lines.
   - **POSSIBLE:** a shared changed identifier in another region or file. This is how Airspace catches silent conflicts that git can't see.
   - **LOW:** the same file, far apart.

   Lockfiles, generated files and whitespace-only changes are ignored. Agents get one or two lines of warning before they edit contested lines. They get nothing otherwise.
2. **Decision.** Two sessions changing the same lines with different intents become a **decision**. The decision is a Jira issue (Task, label `airspace-decision`) with both intents side by side, linked to both work issues. It is assigned to the right owner: CODEOWNERS first, then the component lead, then the reporter of the work issue. The owner picks one of these options in Jira:
   - merge A first
   - merge B first
   - keep A's change
   - keep B's change
   - keep both

   The decision is pinned to the code it is about. If the code moves or widens afterwards, the decision goes **stale** and is asked again. If it goes stale twice within an hour, it is escalated to the project lead.
3. **Merge order.** Airspace works out a merge plan across the active branches: decided order first, then smaller changes first. It writes the plan back to Jira as **Blocks** links between the work issues. If the plan has a cycle, the cycle becomes a decision too.
4. **Clearance.** At merge time Airspace checks the exact head commit of a branch and returns one verdict:
   - **CLEARED**
   - **BLOCKED**, with the reasons: re-sync needed, an undecided decision, or another branch must merge first
   - **UNKNOWN**: nobody reported this branch

   The optional Bitbucket merge check shows this verdict on the pull request. When a pull request merges, the next branch in the plan is cleared.

Airspace never locks a file and never blocks anyone's work. Rules make the decisions, not an LLM. No model reads your code.

### Why not let an AI just resolve the conflict?

An AI can merge the text of a conflict in seconds. It can't know whose intent should win. In the demo, one agent adds retry jitter and another caps the backoff: blending the code is easy, but "cap first, jitter on top" is a product decision, and today the agent that happens to merge second makes it silently. Some conflicts never even reach git: a setting changed in two different files merges cleanly and still breaks behaviour, so there is nothing for an AI to resolve. Airspace sends the decision to the owner in Jira while the work is still in progress, before either agent spends its run on a change that will be thrown away, and the merge order and the Bitbucket check then follow what the owner decided.

## Try it in 2 minutes

No CLI, no tokens, no repository needed.

1. Install Airspace on your Jira Cloud site: [**Install Airspace**](https://developer.atlassian.com/console/install/322bfdcd-0c4e-4284-99b9-858c0a6e8b80?signature=AYABeGtdSODKkSaov0iKMmrlpS0AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBCiuu2cuIG2HMpoReO6JPhAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDMcpW8WvHJcvLxwtCAIBEIA7%2FUsFZ272hgwAkk%2BUQNyyFsupBtyorPB9MYmd0hyg7cEJfwCyZ36khYhq3n5jTGavb8XDtuG44H4JjZ0AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHaUcQs%2FaBN790WxkSSnqsGAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMW3mh5ggA51dA0dyCAgEQgDv2u%2F7R4te0C%2FmtoH4THp7vwLk372Hk5csYO%2BG%2BysKZBJiK4H7ZJBJM3KhD%2BFsqnbgHu0OlsdgPaeotyQAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEASzT9OE4sETC5EYzz%2FEcw38AAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAyxBYUSoQLy6BvLHewCARCAO%2BSXtpRx%2BkcCgzwNYHcVC2UFsmlrBmtp%2Brd8uDCcmG%2Bupcf31vMtpJwpj3NunuxNmiJ83l%2BH3q5Qq4G2AgAAAAAMAAAQAAAAAAAAAAAAAAAAALm74KlUz1BZrxs5%2Bbr0jE3%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKSUbe6iOY%2FAR2EL5pCWhhs2%2FJcl21WEe3bktzTu6FxTD9taVeFL8MyKgIr8yyAGX6un1Vaj54PHnOz2xO%2F6JUNR2M%3D&product=jira)
2. Open any Jira project and select the **Airspace** tab, next to Summary, List and Board. On some layouts it is under the project's **More** menu or in the sidebar's apps section. The very first load on a new site can take up to 30 seconds while the app sets itself up.
3. Click **Load demo scenario**. It loads four simulated sessions into a separate demo repo, `demo/airspace-demo`, and the real engine analyses them:
   - two agents on the same lines of `src/http/retry.js` (HIGH, with an open decision)
   - a human working nearby in `src/http/client.js` (MED)
   - a shared identifier, `MAX_BACKOFF`, changed in different files (POSSIBLE, a silent conflict) (the page shows it as a shared name: identifiers leave the machine only as salted hashes)
   - one agent far away

   ![The Airspace tab in a Jira project, freshly installed, with the Load demo scenario button](docs/img/install-airspace-tab.jpg)

4. Under **Decisions**, read both intents and pick an option. The merge plan updates to follow your choice.

   ![A decision in Jira: both intents side by side, and the options to pick from](docs/img/install-decision.jpg)

5. **Reset demo** removes everything again. The demo never creates Jira issues or links.

The full walkthrough, including the issue panel, the admin page and MCP, is in [docs/JUDGES.md](docs/JUDGES.md).

## Use it with your AI agent via Atlassian MCP

Airspace exposes five tools through Forge's `rovo:mcp` module on Atlassian's MCP server. An agent needs no CLI and no token to use them.

| Tool | When the agent calls it |
|---|---|
| `airspace-declare` | Start of a task: branch, Jira issue, one-line intent. Returns a session id and a first briefing. |
| `airspace-check` | Before editing: overlaps and other people's line ranges in the paths it plans to touch. |
| `airspace-brief` | A ranked briefing of at most 300 tokens: who is nearby, open decisions, merge position. |
| `airspace-report` | After edits: its changed line ranges as `path:start-len;…` (metadata only, never code). |
| `airspace-clearance` | Before opening a PR or merging: CLEARED / BLOCKED (with reasons) / UNKNOWN. |

**Setup:**

1. **A Jira admin turns the tools on first.** Go to [Atlassian Administration](https://admin.atlassian.com) → Apps → Sites → your site → **Connected apps**, open the Airspace app, and under **View app details → Tools**, switch on the five `airspace-*` tools (the "Expose tools to MCP-compatible apps" setting). Do this **before** anyone authenticates. A connection authorised before the tools were exposed does not see them, and has to be re-authenticated.
2. **Add the server to Claude Code:**
   ```sh
   claude mcp add --transport http airspace https://mcp.atlassian.com/forge/322bfdcd-0c4e-4284-99b9-858c0a6e8b80
   ```
   Add `--scope user` to have it available in every project.
3. In Claude Code, run **`/mcp`**, select `airspace`, choose **Authenticate**, pick your site and approve.
4. Give the agent [`skill/SKILL.md`](skill/SKILL.md), for example by copying it to `.claude/skills/airspace/SKILL.md` in your repo. It tells the agent when to call which tool, how to compute the hunk string with `git diff -U0`, and how to act on each signal. For example: never decide a decision itself, and never merge past a BLOCKED verdict.

Any other MCP client that supports remote HTTP servers with OAuth can use the same URL.

## Ask in Rovo Chat: Airspace Clerk

On a site with Rovo, the app adds a read-only Rovo agent, **Airspace Clerk**. Open Rovo Chat, switch the agent to *Airspace Clerk* and ask, for example, *"Who is working near src/http/retry.js?"* or *"Which merge decisions are open?"*. It answers from `airspace-brief` and `airspace-check` only: it never changes sessions, decisions or the merge order, and never picks a decision option for the owner. After **Load demo scenario** it answers about the demo repo. On a site without Rovo, Clerk is simply absent.

## Optional: the `airspace` CLI

[`packages/cli`](packages/cli/README.md) is the local client for teams that want awareness without asking the agent to report:

- **git hooks.** They sync after commits and checkouts. On push they sync the exact pushed commit, so clearance can check it.
- **Claude Code hooks.** A `PreToolUse` hook adds at most two lines of context before a Read or Edit, and only when someone else is working on those lines. It reads a local cache only, with no network call.
- **Commands:** `airspace intent`, `airspace status` and `airspace clearance`.

It also computes salted identifier hashes, which power the POSSIBLE (silent conflict) signal. Client tokens are issued on the admin page. The CLI runs from this repository and is not published to npm.

## Optional: Bitbucket merge check

[`apps/bitbucket-check`](apps/bitbucket-check/README.md) is a second Forge app. One Forge app cannot span Jira and Bitbucket, so the merge check is separate. It adds the custom merge check **Airspace clearance** to pull requests:

- ✅ when the branch is cleared.
- ❌ with the reasons when it isn't. The reasons name the decision's Jira key, the branch that must merge first, or "run `airspace sync`".

It also reports merged pull requests back to Airspace, so the next branch in the plan clears on its own.

**Caveat:** a **Required** check, one that disables the Merge button, needs **Bitbucket Premium**. On Free and Standard the check is *recommended*: the result shows on the pull request and in the Merge dialog, but merging is still possible.

By default the check fails open when Airspace can't be reached, because Airspace is a coordination aid, not a security control. `ERROR_POLICY=block` makes it a hard gate. Setup and variables are in [its README](apps/bitbucket-check/README.md).

## Architecture

```mermaid
flowchart LR
  subgraph Dev["Developer machine (any language, any agent)"]
    CLI["airspace CLI<br/>git diff -U0 vs merge base<br/>fingerprints + salted id hashes"]
    Hooks["git hooks +<br/>Claude Code PreToolUse"]
    Agent["AI agent<br/>(Claude Code, ...)"]
    Hooks --> CLI
  end

  subgraph App1["App 1: Airspace for Jira (Forge)"]
    WT["Web trigger API<br/>/ingest /radar /clear /merged"]
    MCP["rovo:mcp tools<br/>declare · brief · check · report · clearance"]
    Engine["Engine (pure JS)<br/>overlaps · decisions · merge plan · clearance"]
    SQL[("Forge SQL<br/>sessions, hunks, overlaps,<br/>decisions, clearances")]
    KVS[("Forge KVS<br/>client tokens, settings")]
    Sched["Scheduled trigger (5 min)<br/>expiry · 7-day purge · re-evaluate"]
    UI["UI Kit: project page,<br/>issue panel, admin page"]
    WT --> Engine
    MCP --> Engine
    Sched --> Engine
    UI --> Engine
    Engine --> SQL
    WT --> KVS
  end

  Jira["Jira: decision issues,<br/>Relates + Blocks links"]
  App2["App 2: Bitbucket merge check (Forge)<br/>on-code-pushed · on-merge · PR merged"]

  CLI -- "metadata only (bearer token)" --> WT
  Agent -- "Atlassian MCP (OAuth)" --> MCP
  Engine --> Jira
  App2 -- "/clear, /merged (shared secret)" --> WT
```

The engine (`packages/engine`) is a pure library with no I/O. The CLI and the Jira app both use it, so the local nudges and the server's verdicts always agree. Details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Privacy

**Source code never leaves the machine.** Airspace receives only metadata:

- file paths and changed line ranges
- context fingerprints, which are hashes of the surrounding lines
- **salted** hashes of the changed identifiers
- branch names, commit SHAs, the Jira issue key and a one-line intent written for humans

Decision issues in Jira contain the intents, branches, paths and line ranges, never source lines. Client tokens are stored only as SHA-256 hashes. The Bitbucket check sends the repository name, branch names and the head SHA, and no diff.

## How it's built

- **Forge** platform, Node.js 24 runtime, and two apps: App 1 for Jira and App 2 for Bitbucket.
- **Forge SQL** stores sessions, hunks, overlaps, decisions, clearances and repos. It keeps metadata only.
- **Forge KVS** stores client-token lookups, keyed by hash, and the admin settings: noise globs, session timeout and the unknown-branch policy.
- A **web trigger** with per-client bearer tokens serves the CLI. App 2 calls it with a shared secret.
- A **scheduled trigger**, every 5 minutes, expires idle sessions (30 minutes by default), purges ended sessions after 7 days, and re-evaluates every repo.
- **`rovo:mcp`** exposes five `action` tools to external agents through Atlassian's MCP server. Identity comes from the caller's Atlassian account. Writes go through `asApp()`.
- **`rovo:agent`** "Airspace Clerk" answers questions in Rovo Chat from two of the same actions (`airspace-brief`, `airspace-check`), read-only.
- **UI Kit** (`@forge/react`) renders three modules:
  - **jira:projectPage** "Airspace": radar, overlaps, decisions, merge plan and unknown activity
  - **jira:issuePanel**: this issue's sessions, overlaps and decisions
  - **jira:adminPage** "Airspace settings": client tokens and settings
- **Jira REST** creates the decision issues and their Relates links, assigns owners, adds comments and labels when a decision goes stale or is escalated, creates and removes **Blocks** links for the merge plan, and moves decision issues to Done when both sides merge.
- **Bitbucket** custom merge check (`bitbucket:mergeCheck`) and a pull-request-merged trigger.

## Tests

- **517 tests** with `node --test` on Node 24: 516 pass, and one, a known race between two simultaneous decisions, is marked todo. They cover the engine, CLI, Jira app, Bitbucket check, coordination scripts and the skill. CI runs them on every PR.
- **Engine coverage: 99.77% of lines.** CI fails the build below 90%. Jira app coverage is 97.83% of lines, also enforced at 90% or more.
- **Scenario tests:**
  - A real temporary git repo with overlapping branches through the whole decision lifecycle (Gate 1).
  - Two real clones with the real CLI hooks against a mock server (Gate 2).
  - A test that `skill/SKILL.md` only names tools, inputs and commands that exist, and that its `git diff` one-liner gives the engine's ranges.
- **Live gates, on deployed apps:**
  - real CLI → App 1 → decision issue and Blocks links in Jira (Gate 3)
  - MCP only, from Claude Code against production (Gate 4)
  - Bitbucket pull requests failing and passing with the merge check (Gate 6)

  Results are in [docs/DECISIONS.md](docs/DECISIONS.md#phase-gate-results).

```sh
mise install && npm install
mise exec node@24 -- npm test
mise exec node@24 -- npm run test:engine:coverage
```

## Limits (honest)

- **Airspace only sees participants.** It sees work reported through the CLI or MCP. Other branches appear as "unknown activity" only after a clearance check (usually the merge check) has seen them. There is no push feed yet.
- **Silent conflict detection is a heuristic.** POSSIBLE means "these changes share a changed identifier", not proof of a bug. It needs identifier hashes, which the CLI sends. MCP reports carry them only if the agent supplies them.
- **Overlapping lines are not always a semantic conflict.** Thresholds are tuned to keep noise low. A decision is pinned to the base-side region: if someone re-edits the same lines with different content, the decision does not go stale, but widening or moving the edit does.
- **Hunks reported over MCP have no context fingerprints.** For MCP-only sessions, matching across different merge bases is weaker than with the CLI.
- **A decided merge order holds only while the sessions are alive.** If every session on a branch goes idle past the session timeout (30 minutes by default, set on the admin page) before it merges, the merge check no longer knows the branch: it reports it as unknown activity, which is allowed by default (an admin can set unknown branches to block).
- **Without the Bitbucket merge check, clearance is advisory.** With it, enforcement needs Bitbucket Premium. The check fails open by default.
- **`rovo:mcp` is a Forge Preview feature.** A site admin must expose the tools in Connected apps before users authenticate.
- **The CLI is not published to npm,** and it needs the app's web-trigger URL. That URL is not shown in the Jira UI yet. The demo scenario and MCP need neither.

## Team

- **Umer Nazir** ([@Umx554](https://github.com/Umx554))
- **Muhammad Abdullah** ([@L0adn9](https://github.com/L0adn9))
- **Muhammad Noorullah Baig** ([@noorullahbaig](https://github.com/noorullahbaig))

## License

[MIT](LICENSE)

## Docs

- [Judges' setup guide](docs/JUDGES.md): cold install, demo, MCP setup, troubleshooting
- [PRD](docs/PRD.md): problem, users, scope (core / stretch / out), requirements
- [Architecture](docs/ARCHITECTURE.md): system, engine, data model, interfaces, tokens/cache/storage
- [Plan](docs/PLAN.md): phases, sub-phases, tests, gates, schedule
- [Decisions](docs/DECISIONS.md): idea history, design decisions, cut features, gate results
- [Risks](docs/RISKS.md): holes, platform and delivery risks
- [Testing](docs/TESTING.md): test strategy and gates
- [Collaboration](docs/COLLABORATION.md): how humans and their AI agents join, claim work and talk (GitHub Issues + `scripts/agent`)
- [Agent skill](skill/SKILL.md), [CLI](packages/cli/README.md), [Bitbucket merge check](apps/bitbucket-check/README.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md); security reports go through [SECURITY.md](SECURITY.md). AI agents: follow [AGENTS.md](AGENTS.md). Humans: start with [docs/COLLABORATION.md](docs/COLLABORATION.md). Work items are GitHub issues, one per PLAN.md sub-phase. Run `scripts/agent next` to see what's open.
