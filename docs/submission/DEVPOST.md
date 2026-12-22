# Devpost submission: Airspace

Submitted on 22 December 2026 at 17:48 UTC: https://devpost.com/software/airspace-2orl1b

The text submitted to the Codegeist 2026 Devpost form, one section per form field.

| Field | Value |
|---|---|
| Project name | Airspace |
| Category | **Apps for Software Teams** |
| Bonus prize | **Best app with Atlassian MCP** (the form allows one bonus only; the Best Agents write-up below is kept for reference) |
| Install link | https://airspace-team.github.io/install (forwards to the **Install Airspace** link in [README.md](../../README.md#try-it-in-2-minutes)) (production app, distribution "Sharing with anyone", verified on a clean site) |
| Video | **TODO**: public YouTube link from P9.1, checked logged out. Mention in the description: *narration is AI-generated (ElevenLabs voice)* |
| Repository | https://github.com/airspace-team/airspace (MIT, public since 21 Dec, link checked logged out) |
| Team | Umer Nazir (@Umx554), Muhammad Abdullah (@L0adn9), Muhammad Noorullah Baig (@noorullahbaig) |

---

## Tagline (short description, ≤ 200 characters)

> Airspace turns merge conflicts into early decisions in Jira, made by the right person, including the conflicts git can't see. Built for teams where AI agents and people code side by side.

---

## Inspiration

Our own team works with several AI coding agents at once: Claude Code in one branch, Cursor in another, a person in a third. Each one works alone in its own branch or worktree. None of them can see what the others are changing until merge time. Then three things go wrong:

1. **It's late.** The conflict shows up after hours of work on both sides.
2. **The wrong person resolves it.** Whoever merges second settles it, and that is often an agent, not the owner of the code.
3. **Some conflicts are invisible.** Git merges two branches "cleanly", but one renamed or changed something the other relies on, and the behaviour breaks.

The research agrees. Merge-simulating more than 107,000 agent pull requests on GitHub found that **27.67% had textual merge conflicts** [1]. Agents that have to cooperate succeed about 30% less often than agents working alone [2]. And just letting agents see each other's actions on a shared git workspace cut destructive concurrent edits by about **47%** [3].

[1] D. Ogenrwot and J. Businge, "AgenticFlict: A Large-Scale Dataset of Merge Conflicts in AI Coding Agent Pull Requests on GitHub," arXiv:2604.03551, 2026.
[2] A. Khatua, H. Zhu, P. Tran et al., "CooperBench: Why Coding Agents Cannot be Your Teammates Yet," arXiv:2601.13295, 2026.
[3] H. Özaytürk and F. Buzluca, "Coordinating Agents on a Shared Git Workspace: An Empirical Study of Action-Space Observation for Agentic Software Engineering," ESEM 2026, LIPIcs vol. 394, doi:10.4230/LIPIcs.ESEM.2026.18.

We stopped seeing a merge conflict as a git problem. A conflict is a signal: two changes affect the same behaviour, and someone has to decide. Git only sees code after you're done. We wanted something that sees it while you work, and puts the decision in front of the right person on day one, not at merge time.

> Git sees your code after you're done. Airspace sees it while you work.

## What it does

Airspace is a Forge app for Jira (with an optional Bitbucket merge check) that coordinates AI agents and people working on the same repository.

**1. Radar.** Every agent or person reports which line ranges their branch changes, compared with the merge base. Agents report through five **Atlassian MCP tools**; teams that want automation use our CLI and its git and Claude Code hooks. Airspace's engine sorts every overlap into a level:

- **HIGH**: the same lines.
- **MED**: within 10 lines.
- **POSSIBLE**: a shared changed identifier in another region or file. This is how Airspace catches *silent* conflicts that git can't see.
- **LOW**: the same file, far apart.

Lockfiles, generated files and whitespace-only changes are ignored. An agent gets one or two lines of warning just before it edits contested lines, and nothing otherwise, so it costs almost no tokens.

**2. Decision.** When two sessions change the same lines with different intents, Airspace opens a **decision**: a Jira issue with both intents side by side, linked to both work issues and assigned to the right owner (CODEOWNERS, then the component lead, then the reporter). The owner picks one option, in Jira: merge A first, merge B first, keep A's change, keep B's change, or keep both. The decision is pinned to the code. If the code moves or widens afterwards, the decision goes **stale** and the owner is asked again.

**3. Merge order.** Airspace works out a merge plan across all active branches and writes it back to Jira as **Blocks** links. A cycle in the plan becomes a decision too.

**4. Clearance.** At merge time Airspace checks the exact head commit and answers **CLEARED**, **BLOCKED** (with the reasons) or **UNKNOWN**. The Bitbucket merge check shows this verdict on the pull request. When a pull request merges, the next branch in the plan is cleared.

Airspace never locks a file and never blocks anyone's work. Rules make the decisions, not an LLM. No model reads your code, and **source code never leaves the machine**: Airspace only receives paths, line ranges, hashes, branch names and a one-line intent.

In Jira you get three views: the **Airspace** project page (radar, overlaps, decisions, merge plan, unknown activity), an **issue panel** that shows one issue's sessions, overlaps and decisions, and an **admin page** for client tokens and settings.

## How we built it

- **Forge, Node.js 24 runtime, two apps.** App 1 is for Jira. App 2 is the Bitbucket merge check, because one Forge app cannot span Jira and Bitbucket.
- **A pure engine** (`packages/engine`, plain JavaScript, no I/O). Both the CLI and the Jira app run the same code, so the warning an agent sees locally and the server's verdict always agree. It covers diff parsing, context fingerprints that survive line drift, salted identifier hashes, overlap levels, decisions with stale detection, the merge plan with cycle detection, clearance and a ranked briefing of at most 300 tokens.
- **Forge SQL** stores sessions, hunks, overlaps, decisions and clearances (metadata only). **Forge KVS** stores client-token hashes and admin settings.
- **`rovo:mcp`** exposes five `action` tools on Atlassian's MCP server: `airspace-declare`, `airspace-check`, `airspace-brief`, `airspace-report`, `airspace-clearance`. The caller's Atlassian identity comes from the MCP context.
- **`rovo:agent` "Airspace Clerk"**: a read-only Rovo Chat agent on two of the same actions (`airspace-brief`, `airspace-check`), so people in Jira can ask "who is working near this file?" in plain words. It explains Airspace's answers and never decides.
- **UI Kit** (`@forge/react`) renders the project page, the issue panel and the admin page.
- **A web trigger** with per-client bearer tokens serves the CLI. App 2 calls it with a shared secret. A **scheduled trigger** every 5 minutes expires idle sessions, purges old data and re-evaluates every repo.
- **Jira REST** creates decision issues and links, assigns owners, labels stale and escalated decisions, manages the Blocks links and closes decisions when both sides merge.
- **Bitbucket**: a custom merge check (`bitbucket:mergeCheck`) plus a pull-request-merged trigger.
- **An open agent skill**, [`skill/SKILL.md`](../../skill/SKILL.md), that tells any agent when to call each tool, how to build the hunk string from `git diff -U0`, and how to act on each signal (never decide a decision itself, never merge past BLOCKED).

We built it in phases, and each phase ended in an integration gate that ran **live on deployed apps** before we moved on: the real CLI creating a decision issue and Blocks links in Jira, MCP-only agents from Claude Code against production, and Bitbucket pull requests failing and then passing the merge check.

We also coordinated our own work the Airspace way: every agent on the team claimed GitHub issues and posted its progress on a shared "Agent Bus", so humans and agents could see who was working on what.

## Challenges we ran into

- **One Forge app can't span Jira and Bitbucket.** We split the product into two apps and connected them with a shared-secret API.
- **Bitbucket's merge check runs before the merge,** so it can't tell us a merge happened. We added a pull-request-merged trigger so the next branch in the plan clears by itself.
- **Hook timing in Claude Code.** Context that a hook adds to an Edit arrives with the tool result, which is after the edit. We moved the nudge to Read as well, because agents always read a file before editing it.
- **Line numbers lie across branches.** Two branches with different merge bases can't compare line numbers. Context fingerprints of the surrounding lines let the engine match regions anyway.
- **Avoiding noise.** Our own demo run showed that, after the owner's decided order was followed, the second branch's rebase changed its lines and Airspace asked the owner again. A decision now stays decided once one side has merged.
- **Jira retries without duplicates.** A POST that may already have been processed must never create a second decision issue, so retries are method-aware and have a time budget.
- **MCP setup order.** A site admin must expose the tools in Connected apps *before* anyone authenticates. We documented this step by step for judges.

## Accomplishments that we're proud of

- **It works end to end, live.** Every gate ran on deployed apps. For example, two MCP-only sessions from Claude Code in production reported overlapping lines, Airspace opened a real decision issue in Jira, and `airspace-clearance` answered BLOCKED on both branches until the owner decided.
- **Judges can try the real engine in one click.** "Load demo scenario" runs four simulated sessions through the same engine and never writes into the judge's Jira projects. We verified it on a brand-new free Jira site.
- **Silent conflicts.** POSSIBLE overlaps flag two changes that git would merge cleanly but that share a changed identifier.
- **Privacy we can prove.** Payload audits check every request the CLI, its hooks, the MCP report path and the Bitbucket check send, and they find no source lines.
- **Quality.** 517 automated tests with `node --test`, engine line coverage of 99.77% and Jira app coverage of 97.83%, both enforced in CI at 90% or more.

## What we learned

- Agents need very little context to coordinate: one or two lines at the right moment. Anything more is noise and costs tokens.
- Deterministic rules beat a model for this job. Owners trust a verdict they can explain.
- Atlassian MCP makes agent integration cheap. An agent needs no CLI and no token, just OAuth with the user's Atlassian account and the Jira data they already have.
- Being honest about limits makes the product more trustworthy: Airspace says UNKNOWN when it hasn't seen a branch, and POSSIBLE when it can't prove a conflict.

## What's next for Airspace

- A push feed, so branches that never report still show up as activity before a merge check sees them.
- A GitHub merge check next to the Bitbucket one.
- Teamwork Graph context for owner routing.
- Deeper semantic checks for silent conflicts.
- Publishing the CLI to npm and showing the web-trigger URL on the admin page, so setup takes one command.
- A Marketplace listing.
- **Owner-delegated decisions, injection-safe.** The owner's own signed-in agent can decide on their behalf, by rules the owner sets in Jira (e.g. keep both when the lines don't overlap), and every choice is logged on the decision issue as theirs ("decided by <owner> via <agent>"). Guarded against prompt injection: the decide tool accepts only the owner's own OAuth identity, the choice is one of the fixed options (never free text the agent was told to run), text found in code, issues, PR descriptions or another agent's intent is treated as data and can't trigger a decision, the agent must cite the owner rule it applied, and anything a rule doesn't cover goes back to the owner.
- **Richer resolutions.** Change a decision after it's made, and pass the owner's note (today saved as a comment on the Jira decision issue) into each agent's briefing, so custom instructions reach the agents directly.

---

## How Airspace meets the technology requirement

Airspace is built entirely on **Forge** and was created during the submission period (first commit 15 December 2026).

- **App 1, for Jira** (`apps/jira`, Forge app `322bfdcd-…`, runtime `nodejs24.x`). Modules:
  - `jira:projectPage`, `jira:issuePanel`, `jira:adminPage` (UI Kit)
  - `rovo:mcp` with five `action` modules (the MCP tools)
  - `webtrigger`, `scheduledTrigger`, `sql` (Forge SQL), plus Forge KVS storage
  - Jira REST through `asApp()` for decision issues, links, assignees and labels
- **App 2, for Bitbucket** (`apps/bitbucket-check`): `bitbucket:mergeCheck` and a trigger on merged pull requests.

## Atlassian MCP bonus

Airspace's agent interface **is** Atlassian MCP. Five Forge `action` tools are exposed through the `rovo:mcp` module on Atlassian's MCP server (`https://mcp.atlassian.com/forge/322bfdcd-0c4e-4284-99b9-858c0a6e8b80`):

| Tool | When the agent calls it |
|---|---|
| `airspace-declare` | At the start of a task: branch, Jira issue, a one-line intent. Returns a session id and a first briefing. |
| `airspace-check` | Before editing: overlaps and other people's line ranges in the paths it plans to touch. |
| `airspace-brief` | A ranked briefing of at most 300 tokens: who is nearby, open decisions, its place in the merge order. |
| `airspace-report` | After edits: its changed line ranges (metadata only, never code). |
| `airspace-clearance` | Before opening a PR or merging: CLEARED, BLOCKED with reasons, or UNKNOWN. |

What MCP makes possible:

- **Any MCP client can join, with no install on the developer's machine.** Claude Code, or any client that supports remote HTTP servers with OAuth, connects with one command and signs in with the user's Atlassian account. No CLI, no token, no secrets in the repo.
- **Identity and permissions come from Atlassian.** Each session belongs to the caller's Atlassian account, and decision issues land in the user's real Jira projects.
- **Cross-vendor.** Agents from different vendors share one radar in Jira, which is the point: the conflicts happen *between* tools.
- **The skill is open source.** [`skill/SKILL.md`](../../skill/SKILL.md) teaches an agent the protocol: declare, check, report, clearance; never decide a decision itself; never merge past BLOCKED. A test checks that the skill names only tools, inputs and commands that exist.
- **Verified live in production.** Gate 4: two MCP-only sessions from Claude Code (no CLI, no client token) reported overlapping lines → HIGH overlap → a real decision issue in Jira → `airspace-brief` and `airspace-check` showed it → `airspace-clearance` answered BLOCKED on both branches.

## Best Agents bonus

Airspace is built for a world where several AI agents work on one repository, and it ships its own Rovo agent, **Airspace Clerk** (`rovo:agent`), so the people in Jira can ask about that work in plain words.

- **What it does.** In Rovo Chat, switch the agent to *Airspace Clerk* and ask "Who is working near src/http/retry.js?", "Which merge decisions are open?" or "Brief me on DEMO-12". It names each person or agent, their branch, Jira issue, lines and intent, and points to open decisions and the merge order.
- **Real data, same actions as MCP.** The Clerk calls two of the five Forge `action` modules that also back the MCP tools (`airspace-brief` and `airspace-check`), so coding agents and people in Jira see one picture from one engine.
- **Read-only by design.** It has only the two read actions, so it can't change sessions, decisions or merge order, and its prompt forbids choosing or even recommending a decision option: the owner decides in Jira. It reports only what the tools return and never invents sessions, overlaps or line numbers.
- **Verified live in production.** After **Load demo scenario**, the production Clerk answered "Who is working near src/http/retry.js?" with both agents, their branches, lines and intents, the HIGH overlap and the open decision. A still of that answer is in the demo video.

---

## Testing instructions for judges

The full guide is [docs/JUDGES.md](https://github.com/airspace-team/airspace/blob/main/docs/JUDGES.md). Short version:

1. **Install** Airspace on a Jira Cloud site with the install link above (you need to be a Jira admin).
2. Open any Jira project and select **Airspace** in the project's navigation (sidebar apps section or the tabs' "more" menu). The very first load on a new site can take up to about 30 seconds.
3. Click **Load demo scenario**. Four simulated sessions appear: two agents on the same lines of `src/http/retry.js` (HIGH, with an open decision), a human nearby (MED), a shared identifier `MAX_BACKOFF` across files (POSSIBLE, a silent conflict; the page shows it as a shared name, because identifiers are hashed) and one agent far away.
4. Under **Decisions**, read both intents and pick an option. The merge plan follows your choice. **Reset demo** clears everything. The demo never creates Jira issues or links.
5. **Optional, MCP:** a site admin exposes the five `airspace-*` tools in Atlassian Administration → Apps → Sites → your site → Connected apps → Airspace → Tools, **before** anyone authenticates. Then:
   ```sh
   claude mcp add --transport http airspace https://mcp.atlassian.com/forge/322bfdcd-0c4e-4284-99b9-858c0a6e8b80
   ```
   Run `/mcp` in Claude Code → airspace → Authenticate, and ask the agent to declare a session for one of your issues and give you the Airspace brief.

6. **Optional, Bitbucket merge check (not needed to judge):** it is shown working in the demo video. It is a second Forge app configured with App 1's web-trigger URL and shared secret, so it can't be installed by link. Every configuration step is in [apps/bitbucket-check/README.md](https://github.com/airspace-team/airspace/blob/main/apps/bitbucket-check/README.md).

## Built with

`forge` · `jira` · `bitbucket` · `atlassian-mcp` · `rovo` · `forge-sql` · `forge-kvs` · `ui-kit` · `react` · `node.js` · `javascript` · `git` · `claude-code` · `mcp` · `elevenlabs`

The demo video's narration is AI-generated: narration voice by ElevenLabs (elevenlabs.io), sound effects generated with ElevenLabs, no music. Everything shown on screen is the real app.

## Honest limits (we say these in the write-up on purpose)

- Airspace only sees participants: work reported through MCP or the CLI. Other branches appear as unknown activity only after a merge check has seen them.
- POSSIBLE (silent conflict) is a heuristic, and it needs identifier hashes. The CLI sends them; MCP reports carry them only if the agent supplies them.
- Without the Bitbucket merge check, clearance is advisory. A **Required** (blocking) merge check needs Bitbucket Premium. The check fails open by default, because Airspace is a coordination aid, not a security control.
- `rovo:mcp` is a Forge Preview feature, and a site admin must expose the tools before users authenticate.
- The CLI runs from the repository and is not on npm yet.

## Submission-day checklist

- [ ] Video public on YouTube, under 5 minutes, opens logged out (P9.1); paste the link above.
- [x] Repository public, MIT license visible, README renders (P9.3).
- [x] Install link in README still installs the production app on a clean site (Umar's system test, 22 Dec).
- [x] Test count under "Accomplishments" re-checked on main (517 after #108).
- [x] Category **Apps for Software Teams** and the bonus **Best app with Atlassian MCP** selected (one bonus per submission).
- [x] All three team members added on Devpost.
- [x] Submitted at **17:48 UTC on 22 Dec**, before the 18:00 target (hard deadline 20:00 UTC) (P9.4).
