# Airspace demo: two agents, one retry function

`demo/run.sh` is the reproducible demo we record for the video. Two coding agents work on `tiny-http` (the small project in [`seed/`](seed/)) at the same time, in two clones of one origin:

| Agent | Issue | Change |
|---|---|---|
| 🤖 **alice-claude** | AIR "Add jitter to retry backoff" | `backoffDelay()` returns `exp + jitter` |
| 🤖 **bob-codex** | AIR "Cap retry backoff at 5 s" | `backoffDelay()` returns `Math.min(exp, maxDelayMs)` |

Both edits hit the same line of `src/http/retry.js`. Without Airspace, this turns up as a merge conflict after both pull requests are open. With Airspace, the script shows (all real git commits and the real `airspace` CLI):

1. `airspace init` in each clone (token from Jira, git + Claude Code hooks), `airspace intent` per branch.
2. Each agent commits and runs `airspace sync`. Only metadata leaves the machine (line ranges, fingerprints, salted identifier hashes).
3. `airspace radar` / `airspace status`: a **HIGH** overlap on `src/http/retry.js` and an **OPEN** decision (a Jira issue in live mode).
4. The Claude Code pre-edit hook **nudges** alice-claude before it edits those lines.
5. `airspace clearance`: nobody may merge while the decision is open.
6. The owner **decides**: bob's cap first. The merge plan follows: bob is **CLEARED**, alice is **BLOCKED (ORDER)**.
7. Bob merges. Alice rebases onto the cap and resolves the conflict as decided (jitter inside the cap). Her lines changed in the rebase, but the decided order has been followed, so Airspace does not ask the owner again (D69). If the code moves or widens while both branches are still open, the decision goes stale and is re-asked.
8. Alice is **CLEARED** and merges. The script ends with `Done: CLEARED`.

## Run it

Needs Node 22 or 24 (the script uses `mise exec node@24` when the default `node` is another version), git, curl, and `npm install` at the repo root.

```sh
demo/run.sh                 # = --local: offline, ~10 s with DEMO_PAUSE=0
DEMO_PAUSE=0 demo/run.sh    # no pauses (CI, rehearsals); default pause is 1.5 s per step
DEMO_PAUSE=3 demo/run.sh    # slower, for recording
DEMO_KEEP=1 demo/run.sh     # keep the temp dir (origin + both clones) to poke around
```

**`--local`** (default) starts [`mock.js`](mock.js): `packages/cli/dev/mock-server.js` (the same wire contract as the Jira app, running the real engine) plus the `/admin/decide` route the live app also has. Nothing leaves the machine.

**`--live`** runs against a deployed App 1 (the Forge web trigger):

```sh
AIRSPACE_URL=… AIRSPACE_ADMIN_SECRET=… demo/run.sh --live
demo/run.sh --live                     # or read url/adminSecret from apps/jira/LIVE.local.json (top-level keys)
demo/run.sh --live --decide-in-jira    # pause so the owner decides in the Jira UI, then press Enter
```

Live mode uses a new repo id per run (`demo.live/airspace/tiny-http-<time>-<rand>`), issues one client token per agent through `/admin/tokens` (and revokes them at the end), creates two work issues through `/admin/work-issue`, and decides through `/admin/decide` unless you pass `--decide-in-jira`. Each run leaves two work issues and one decision issue in Jira. The script never prints the trigger URL, the admin secret or the tokens (the URL shows as `<airspace-url>`). `AIRSPACE_LIVE_FILE` points it at another LIVE file; in a git worktree it falls back to the main checkout's file.

`npm test` includes `test/demo/run.test.js`, which runs `DEMO_PAUSE=0 demo/run.sh --local` and checks the story in order (`npm run test:demo` runs only that).

## Video narration (~2 min)

Record with `DEMO_PAUSE=3 demo/run.sh --live --decide-in-jira` (or `--local`), Jira open in a second window. The numbers match the step banners.

| Step | On screen | Say |
|---|---|---|
| intro | title | "Two AI agents, one codebase. Merge conflicts usually show up at the very end, after both agents have done the work. Airspace moves that moment to the start, and hands it to the person who should decide." |
| 1–3 | start, repo, `airspace init` | "This is tiny-http, a small HTTP client. Two agents each get a clone. One command connects a clone to Airspace in Jira: it installs git hooks and Claude Code hooks, and the token stays outside the repo." |
| 4–5 | the two commits | "alice-claude adds jitter to the retry backoff. bob-codex caps the backoff at five seconds. Same function, same line, and neither knows about the other." |
| 6 | `airspace sync` | "Each sync sends only metadata: line ranges, fingerprints and salted hashes. Source code never leaves the machine." |
| 7 | radar + status | "Airspace sees it right away: a HIGH overlap on retry.js, before anyone opens a pull request. It opens a decision, as a Jira issue assigned to the owner." |
| 8 | the nudge | "When alice's agent goes to edit those lines, Airspace tells it, in two lines, who else is there and that a decision is pending." |
| 9 | clearance BLOCKED | "And nobody can merge yet. This is the same check the Bitbucket merge check asks." |
| 10 | Jira decision issue | "The owner decides in Jira: the cap goes first, and jitter goes on top of it." |
| 11 | status, clearance | "Now there is a merge plan. bob is cleared; alice is blocked, with the reason: order." |
| 12–13 | merge, rebase | "bob merges. alice rebases, and the conflict is no surprise: she already knows to put the jitter inside the cap." |
| 14 | alice asks again, CLEARED | "Her rebase changed those lines, but she followed the decision, so nobody is asked twice. alice is cleared." |
| end | `Done: CLEARED`, git graph | "Both changes merged, in the decided order. The conflict became a decision, made early, by the right person." |
