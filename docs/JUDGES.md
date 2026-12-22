# Airspace: setup guide for judges

This guide starts from a fresh Jira Cloud site and needs no CLI, no repository and no tokens:

| Part | What you need | Time |
|---|---|---|
| Part 1: the Jira app and its demo | Nothing else | about 5 minutes |
| Part 2: the MCP tools from Claude Code | A site admin for one toggle | about 5 minutes more |

The Bitbucket merge check is **optional** and not needed to judge the app: it is shown in the demo video, and its setup is under [Optional parts](#optional-parts).

What Airspace is, in one line: it shows who (agents and people) is changing which lines right now, turns overlapping work into a decision for the right person in Jira, and gates the merge on that decision. More in the [README](../README.md).

## Before you start

- You need a **Jira Cloud** site where you can install apps. A free site works.
- To install the app and use the admin page, you need to be a **Jira administrator**. For Part 2, you need to be a site or org admin in Atlassian Administration.
- For Part 2 you also need [Claude Code](https://docs.claude.com/en/docs/claude-code). Any other MCP client that supports remote HTTP servers with OAuth works too.

## Part 1: the Jira app

### 1. Install

1. Open the install link: [**Install Airspace**](https://developer.atlassian.com/console/install/322bfdcd-0c4e-4284-99b9-858c0a6e8b80?signature=AYABeGtdSODKkSaov0iKMmrlpS0AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBCiuu2cuIG2HMpoReO6JPhAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDMcpW8WvHJcvLxwtCAIBEIA7%2FUsFZ272hgwAkk%2BUQNyyFsupBtyorPB9MYmd0hyg7cEJfwCyZ36khYhq3n5jTGavb8XDtuG44H4JjZ0AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHaUcQs%2FaBN790WxkSSnqsGAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMW3mh5ggA51dA0dyCAgEQgDv2u%2F7R4te0C%2FmtoH4THp7vwLk372Hk5csYO%2BG%2BysKZBJiK4H7ZJBJM3KhD%2BFsqnbgHu0OlsdgPaeotyQAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEASzT9OE4sETC5EYzz%2FEcw38AAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAyxBYUSoQLy6BvLHewCARCAO%2BSXtpRx%2BkcCgzwNYHcVC2UFsmlrBmtp%2Brd8uDCcmG%2Bupcf31vMtpJwpj3NunuxNmiJ83l%2BH3q5Qq4G2AgAAAAAMAAAQAAAAAAAAAAAAAAAAALm74KlUz1BZrxs5%2Bbr0jE3%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKSUbe6iOY%2FAR2EL5pCWhhs2%2FJcl21WEe3bktzTu6FxTD9taVeFL8MyKgIr8yyAGX6un1Vaj54PHnOz2xO%2F6JUNR2M%3D&product=jira)
2. Choose your site and approve the requested permissions:
   - read and write Jira work: decision issues and links
   - read users: owner names
   - app storage
3. Wait for the "installed" confirmation.

### 2. Find the Airspace tab

1. Open **any** Jira project. A new Scrum or Kanban project is fine.
2. Select **Airspace** in the project's navigation. It is a Forge *project page*. Depending on your Jira layout, it appears in the project sidebar under the apps section, or in the project's tabs and "more" menu.
3. On a fresh site you see "No activity reported yet" with a **Load demo scenario** button.

Airspace data belongs to the site, not to one project. Every project's Airspace tab shows the same repos.

### 3. Run the demo

1. Click **Load demo scenario**. Within a few seconds the page shows the repo `demo/airspace-demo (demo)`. It has four simulated sessions, analysed by the real engine (the same code that serves real repos):

   | Session | Kind | Jira issue | Changes |
   |---|---|---|---|
   | alice-claude | agent | DEMO-12 "retry jitter" | `src/http/retry.js` lines 18–24, `src/http/client.js` |
   | bob-codex | agent | DEMO-14 "cap backoff" | `src/http/retry.js` lines 22–23, `config/defaults.js` |
   | carol | human | DEMO-15 "timeout default" | `src/http/client.js`, close to alice's edit |
   | dave-cursor | agent | DEMO-20 "dark theme" | `src/ui/theme.css`, `docs/README.md` (far away) |

2. What to look at:
   - **Decisions:** one OPEN decision. alice and bob change the same lines of `src/http/retry.js` with different intents, and both intents are shown side by side.
   - **Radar:** who is working where, as agent or human, with branch, intent and when they were last seen.
   - **Overlaps:**
     - **HIGH**: same lines in `retry.js`.
     - **MED**: within 10 lines in `client.js`, next to the human.
     - **POSSIBLE**: a shared changed identifier (`MAX_BACKOFF`) across different files. The page shows it as a shared name, because identifiers leave the machine only as salted hashes. This is the "silent conflict" git can't see.
     - dave is not listed: his changes overlap nobody.
   - **Merge plan:** the suggested order, and who is waiting for whom.
   - **Unknown activity:** a branch that was checked for merge without ever reporting to Airspace.
3. **Resolve the decision.**
   1. Pick one option. For example, "Merge bob-codex first, then alice-claude rebases onto it" or "Keep both: whoever merges second combines the changes".
   2. Optionally add a note.
   3. The decision becomes DECIDED, records you as the decider, and the merge plan follows your choice.
4. **Reset demo** (next to Refresh) deletes everything in `demo/airspace-demo`. Then **Load demo scenario** starts again from scratch.

**The demo is isolated.** It lives in its own repo id, `demo/airspace-demo`, and uses the made-up `DEMO` issue keys. It **never creates Jira issues or links** in your projects, and its sessions don't expire, so it stays there until you reset it. For real repos, Airspace creates a decision issue: a Task with the label `airspace-decision`, linked to both work issues and assigned to the owner. It also writes Blocks links for the merge order.

### 4. The issue panel

Open any Jira issue and open the **Airspace** issue panel. Depending on your layout, you may need to add it from the issue's apps button first. It shows:

- this issue's Airspace sessions
- the overlaps with other work
- the decisions that involve it, which you can decide right there

The demo's `DEMO-*` keys are not real issues, so on your own issues the panel says "No Airspace sessions are linked to …". The panel fills in once an agent declares work on that issue (Part 2). It also fills in on a decision issue.

### 5. The admin page

Go to **Jira settings (gear) → Marketplace apps** and select **Airspace settings** in the sidebar. It has two sections:

- **Client tokens**, for the optional CLI. Issue one with a label (and optionally a repo). The token is shown **once**, and only a hash is stored. You can revoke it.
- **Settings**:
  - noise globs: generated files to ignore
  - session timeout in minutes
  - stale-after
  - the policy for branches with no Airspace session (allow or block)

Only **Jira administrators** can manage tokens and save settings. Anyone else sees "Jira administrators only", and actions answer "admin only". That message is intended, not a bug.

## Part 2: use it from an AI agent over Atlassian MCP

Airspace's five tools (`airspace-declare`, `airspace-brief`, `airspace-check`, `airspace-report`, `airspace-clearance`) run on Atlassian's MCP server. The agent signs in with your Atlassian account. No CLI and no token are needed.

### 1. An admin exposes the tools (do this first)

1. Open [Atlassian Administration](https://admin.atlassian.com) → **Apps** → **Sites** → your site → **Connected apps**.
2. Open the Airspace app. It is listed as **Airspace** (pick the entry without a "(DEVELOPMENT)" suffix). Go to **Actions → View app details → Tools** (the label may be "Tools selection").
3. Turn on "**Expose tools to MCP-compatible apps**" and the five `airspace-*` tools, then save.

**This must happen before anyone authenticates (step 3).** An OAuth connection made before the tools were exposed does not get them. If that happened, see Troubleshooting.

### 2. Add the server to Claude Code

```sh
claude mcp add --transport http airspace https://mcp.atlassian.com/forge/322bfdcd-0c4e-4284-99b9-858c0a6e8b80
```

This adds it to the current project. Add `--scope user` to use it in every project.

### 3. Authenticate

1. Start `claude` and run **`/mcp`**.
2. Select **airspace** → **Authenticate**.
3. In the browser, pick the site where you installed Airspace and approve.
4. Back in `/mcp`, the server shows as connected with 5 tools.

### 4. Give the agent the skill

Copy [`skill/SKILL.md`](../skill/SKILL.md) into the repo you work in, as `.claude/skills/airspace/SKILL.md`. It tells the agent when to call each tool:

- declare at the start of a task
- check before editing
- report after edits
- run clearance before a PR

It also covers how to build the hunk string from `git diff -U0`, and how to act on every signal.

### 5. Try it

1. Create a Jira issue in a project (e.g. `KAN-1`).
2. In any git repo on a work branch, ask Claude Code something like: *"Declare an Airspace session for KAN-1 on this branch with the intent 'Add retry jitter', then give me the Airspace brief."*
3. For a real overlap, use a second branch under another Atlassian account. Sessions belong to an account plus a branch, so you can also use a second branch of your own. Declare `KAN-2` there and report the same lines, for example `src/engine.js:18-7` on one branch and `src/engine.js:22-2` on the other. Airspace then does three things:
   - creates a **decision issue** in the work issues' project, linked to both
   - shows it on the **Airspace** tab
   - makes `airspace-clearance` answer **BLOCKED** until the decision is decided

   This is the flow we verified live in production (Gate 4 in [DECISIONS.md](DECISIONS.md#phase-gate-results)).

Tool answers are compact text or JSON. An answer of `{"error": …}` names the input to fix.

## Optional parts

- **Rovo Chat agent "Airspace Clerk"** (sites with Rovo): open Rovo Chat, switch the agent to *Airspace Clerk*, and try a starter such as *"Who is working near src/http/retry.js?"* after **Load demo scenario**. It is read-only: it explains what the radar shows and never decides for the owner.
- **CLI** ([packages/cli](../packages/cli/README.md)): git hooks and Claude Code hooks that sync automatically and warn an agent before it edits contested lines. It runs from this repository (not on npm). It needs a client token from the admin page, plus the app's web-trigger URL, which the Jira UI does not show yet. Not needed to judge the app.
- **Bitbucket merge check (optional, not needed to judge):** a second Forge app that shows ✅/❌ with the reasons on Bitbucket pull requests. It is shown working in the demo video. It is configured with App 1's web-trigger URL and shared secret, so it can't be installed by link; every configuration step (deploy both apps, set the secret, get the URL, enable the check on a repository) is in [apps/bitbucket-check/README.md](../apps/bitbucket-check/README.md). A *Required* (blocking) check needs Bitbucket Premium. On Free and Standard it is recommended only.

## Troubleshooting

> The very first time the Airspace page opens on a new site it can take up to ~30 seconds (the app warms up and creates its database tables). After that it loads in a few seconds.


| Symptom | Fix |
|---|---|
| No **Airspace** item in the project | Check that the app is installed (Jira settings → Apps → Manage apps). Reload the project. In the newer navigation, look in the sidebar's apps section or the "more" menu of the project tabs. |
| Admin page says "Jira administrators only", or actions fail with "admin only" | You are not a Jira administrator. Tokens and settings are admin-only by design. The project page, the demo and decisions work for every user. |
| `/mcp` shows **airspace** connected but with **no tools**, or the tools are missing | The tools were exposed after you authenticated, or not at all. (1) Check the Connected apps toggle and the five tools (Part 2, step 1). (2) In `/mcp`, select **airspace** → **Clear authentication**, then **Authenticate** again. |
| The site isn't offered during OAuth | The tools are not exposed on that site yet, or you picked another site. Our setup notes also say Rovo must be active on the site. Wait a few minutes after toggling, then retry. |
| A tool answers `unknown repo` | Only `airspace-declare` creates a repo. Declare first. Pass `repo` as `host/owner/name` (e.g. `bitbucket.org/acme/shop`). You can leave it out if the site has only one repo. |
| The demo didn't create Jira issues | Intended. `demo/airspace-demo` never touches Jira. Decision issues are created only for real repos (CLI or MCP). |
| I want to start the demo over | Click **Reset demo** on the Airspace tab, then **Load demo scenario**. |
| A decision went **STALE** | The pinned lines changed after the decision, so the owner is asked again. If it happens twice within an hour, it is escalated to the project lead. |

The app stores only metadata: paths, line ranges, hashes, branch names and one-line intents. Source code never leaves your machine.
