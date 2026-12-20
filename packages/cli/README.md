# airspace CLI

The local client for Airspace. It computes your branch's changed line ranges with `git diff --unified=0 -M` against the merge base, fingerprints them, hashes the changed identifiers with a salt, and syncs **only that metadata** to the Airspace app in Jira. Source lines never leave your machine. Before an agent reads or edits a file, it gets at most 2 lines of context, and only when someone else is working on those lines.

Node 22 or 24. No dependencies besides `@airspace/engine`.

## Set up a repo (once per clone)

```sh
airspace init --server <web trigger URL> --token-stdin   # paste the token from the Airspace page in Jira
git add .airspace.json && git commit -m "Add Airspace config"
```

`init` writes `.airspace.json` (repo id, base branch, generated-file globs), which you commit. It stores the server URL and token in `~/.config/airspace/credentials.json` (mode 600, never in the repo). It also installs:

- **git hooks** (post-commit, post-checkout, post-merge, post-rewrite: background sync; pre-push: syncs the exact pushed SHA so merge clearance can check it, in at most 5 s). Our lines go right after the shebang of an existing shell hook, which keeps everything else, and pre-push passes git's stdin on to the rest of your hook. Hooks never block git.
- **Claude Code hooks** in `.claude/settings.local.json`: `hook-pre-edit` on Read/Edit/Write gives the nudge (and keeps a long read-only session alive), `hook-post-edit` starts a debounced sync after edits, and `hook-session-start` puts the briefing (`airspace brief`) into a new session's context when something is nearby. It is silent otherwise, and its radar refresh is capped at 1.5 s.

Hooks run through `.git/airspace/bin/airspace`, a small wrapper. It uses the Node that ran `init`, then `node` on PATH, then `airspace` on PATH. If you move this checkout, run `init` again. Re-running `init` changes nothing otherwise. `--no-git-hooks` and `--no-claude` skip the hooks. `--cli airspace` makes the hooks call a globally installed binary.

`init` leaves a hook alone, and prints the line to add by hand, when the hook is not a shell script (Python, Node…) or when `core.hooksPath` points into the work tree (`.githooks`, husky). Those hooks are committed and must not get your machine's paths.

The base branch (`main`) is never tracked as work: `sync` does nothing there and `intent` asks you to create a branch first.

## Day to day

```sh
airspace intent "Add jitter to retry backoff" --issue AIR-7   # one line, once per branch
airspace brief                                                # ≤ 300 tokens: what matters to this branch, ranked
airspace status                                               # who else is working where, overlaps, decisions, merge plan
airspace sync                                                 # hooks do this for you; ≥ 30 s apart, delta only
airspace clearance                                            # would a merge be allowed right now?
```

An agent sees nudges like this one, and only when they apply:

```
Airspace: bob-codex (AIR-2: "Cap retry backoff at 5 s") is editing src/engine.c lines 22–23 — same lines as yours.
Decision 1dda575bb0b3 is OPEN for this overlap; merge waits for it.
```

## Environment

| Variable | Effect |
|---|---|
| `AIRSPACE_SERVER`, `AIRSPACE_TOKEN` | override the stored credentials (CI, containers) |
| `AIRSPACE_CONFIG_DIR` | where credentials live (default `$XDG_CONFIG_HOME/airspace` or `~/.config/airspace`) |
| `AIRSPACE_KIND=agent\|human`, `AIRSPACE_LABEL` | how your session shows up (default: agent if run by Claude Code/Cursor/Codex) |
| `AIRSPACE_SYNC_INTERVAL_MS` | debounce interval override |
| `AIRSPACE_PRE_PUSH_BUDGET_MS` | time budget of the pre-push sync (default 5000) |

## Develop

```sh
node packages/cli/dev/mock-server.js --port 8787 --token dev-token-123   # local fake of the Jira app (same contract, real engine)
npm test                                                                  # includes the Gate 2 two-clone scenario
```

Contract and design notes: `docs/DECISIONS.md` D33–D40 and `docs/ARCHITECTURE.md` §9.
