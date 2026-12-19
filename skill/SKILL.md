---
name: airspace
description: Coordinate with other agents and people editing the same repo through Airspace. Use at the start of any coding task in a repo that has .airspace.json (or when the Airspace MCP tools are connected), when an "Airspace:" note appears before an edit, and before opening a pull request or merging. Tells you who else is changing the same lines, which decisions are pending, and whether your branch is cleared to merge.
---

# Airspace

Airspace tracks who is changing which lines on which branch, before git sees a conflict. Overlapping work with a different intent becomes a **decision** for a human owner in Jira. A merge is **cleared** only when your exact pushed commit has been synced and nothing blocks it.

Only metadata leaves your machine: paths, line numbers, hashes, your one-line intent. Never paste source code into Airspace tools.

## Which path you are on

- **CLI path:** the repo has `.airspace.json` and `airspace` runs (`airspace status` works). Hooks sync your work and add `Airspace:` notes before edits. You only run the commands below.
- **MCP path:** no CLI, but the `airspace-*` tools are connected. You declare and report yourself.
- Neither: skip this skill.

## CLI path

1. **Start of task, once per branch.** You must be on a work branch, not `main`. Name it after the Jira issue (`feat/AIR-12-retry-jitter`). Then run:
   `airspace intent "<what you change and why, one line>" --issue AIR-12`
2. **Look before you plan:** `airspace brief` gives what matters to your branch in ≤ 300 tokens: overlaps, open decisions, your place in the merge plan (`--paths a,b` for the files you plan to touch). A new Claude Code session gets it automatically when something is nearby. `airspace status` shows the whole radar.
3. **While editing,** a hook may add one or two lines starting with `Airspace:` before a Read or Edit. Act on them (see "Acting on signals").
4. **Before opening a PR or merging,** push first (the pre-push hook syncs the exact pushed commit), then run `airspace clearance`.

Do not run `airspace init`; a human sets it up with their token. If a command prints `not configured`, tell the user and carry on with your task.

## MCP path

`repo` is the origin URL, lower case and without scheme, user or `.git`: `git@bitbucket.org:Acme/Shop.git` → `bitbucket.org/acme/shop`. You may leave it out when the Jira site tracks only one repo. Every tool takes `branch` in place of `sessionId`. A reply of `{"error": …}` means the call failed: fix the input it names, don't retry it unchanged.

1. **Start:** call `airspace-declare` with `repo`, `branch`, `issueKey` and `intent` (one line). Keep the returned `sessionId` for every later call. The reply includes your first briefing.
2. **Before editing files:** call `airspace-check` with `repo`, `sessionId` and `paths` (comma-separated files or directories you plan to touch). It returns JSON: `overlaps` with you (the other side's base lines), `others` working in those paths, and `decisions`. Call `airspace-brief` with `repo` and `sessionId` for the whole picture as ≤ 300 tokens of text.
3. **After each meaningful batch of edits** (and at least every 20 minutes, which keeps the session alive), call `airspace-report` with `repo`, `sessionId`, `headSha` and `hunks`. `hunks` lists **every** change of your branch against the merge base, as `path:start-len;path:start-len`, where start and length are the **old-side** numbers from `git diff -U0`. Get them with:
   `git diff -U0 --no-color $(git merge-base HEAD origin/main) | grep -E '^(--- |\+\+\+ |@@)'`
   (Use `origin/<base>` if you merge into another branch than `main`.) The path is the one after `--- a/`. For a new file (`--- /dev/null`), take the one after `+++ b/`. So `@@ -40,3 +40,5 @@` under `--- a/src/net.c` gives `src/net.c:40-3`, `@@ -12,0 +13,4 @@` (a pure insertion) gives `src/net.c:12-0`, and `@@ -7 +7 @@` (no length means 1) gives `src/net.c:7-1`. Report the full list each time: it replaces the previous one. A report with `headSha` counts as exactly that commit, so send `headSha` only when everything is committed (`git status --porcelain` is empty). While you have uncommitted edits, report without it (or with `dirty: true`). Pass `intent` too if your plan changed. After committing, report again with the new `headSha` so clearance can check it.
4. **Before opening a PR or merging:** commit everything, push, report with the pushed `headSha`, then call `airspace-clearance` with `repo` and `branch`.

## Acting on signals

Overlaps, from the `Airspace:` notes, `status`, `brief` and `check`:
- **same lines (HIGH):** someone else is changing these exact lines. Don't rewrite them. Look for an approach that leaves them alone. If you can't, keep your change minimal and tell the user. When the intents differ, Airspace opens a decision for the owner.
- **next to (MED, within 10 lines):** keep your edit tight and don't reformat or move the surrounding code.
- **possible interaction:** they changed an identifier that your file uses. Check the call sites before you change the signature or behaviour.
- **a human is working here:** their change takes priority. Avoid those lines and tell the user.
- **Pushed without Airspace:** another branch changed code and nobody knows where. Expect merge conflicts.

Decisions:
- **OPEN or STALE:** don't decide it yourself, and don't edit the contested lines meanwhile. Tell the user that decision `AIR-NN` is waiting for its owner in Jira, and continue with other parts of the task.
- **DECIDED:** follow it exactly. "merge after X" means wait for X to merge, then rebase. "drop your change there" means revert your edits in that file region. "keep both" means reconcile both changes when you merge.

Clearance (`airspace clearance` / `airspace-clearance`):
- **CLEARED:** you may open the PR or merge.
- **BLOCKED** shows one line per reason:
  - **Re-sync needed:** push again (CLI), or report with the pushed `headSha` (MCP).
  - **Decision … must be decided:** wait. Tell the user the decision key and stop before merging.
  - **Merge plan: X must merge first:** wait for X. Don't merge out of order.
- **UNKNOWN (no session):** declare (MCP) or run `airspace intent` (CLI), then push and check again.

Never bypass a BLOCKED verdict, never fake a sync, and never report hunks you did not change.

## Etiquette

- Write the intent for humans: "Cap retries at 5 to stop thundering herd", not "update retry.c".
- When you finish or abandon the work, say so in the PR. Merged branches drop off the radar on their own.
