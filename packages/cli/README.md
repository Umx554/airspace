# airspace CLI

The local client for Airspace. It computes your branch's changed line ranges with `git diff --unified=0 -M` against the merge base, fingerprints them, hashes the changed identifiers with a salt, and syncs **only that metadata** to the Airspace app in Jira. Source lines never leave your machine. Before an agent reads or edits a file, it gets at most 2 lines of context, and only when someone else is working on those lines.

Node 22 or 24. No dependencies besides `@airspace/engine`.

## Set up a repo (once per clone)

```sh
airspace init --server <web trigger URL> --token-stdin   # paste the token from the Airspace page in Jira
git add .airspace.json && git commit -m "Add Airspace config"
```

`init` writes `.airspace.json` (repo id, base branch, generated-file globs), which you commit. It stores the server URL and token in `~/.config/airspace/credentials.json` (mode 600, never in the repo). It also installs:

- **git hooks** (post-commit, post-checkout, post-merge, post-rewrite: background sync; pre-push: syncs the exact pushed SHA so merge clearance can check it). Existing hooks are kept. Hooks never block git.
- **Claude Code hooks** in `.claude/settings.local.json`: `hook-pre-edit` on Read/Edit/Write gives the nudge, and `hook-post-edit` starts a debounced sync after edits.

Re-running `init` changes nothing. `--no-git-hooks` and `--no-claude` skip the hooks. `--cli airspace` makes the hooks call a globally installed binary instead of this checkout.

## Day to day

```sh
airspace intent "Add jitter to retry backoff" --issue AIR-7   # one line, once per branch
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

## Develop

```sh
node packages/cli/dev/mock-server.js --port 8787 --token dev-token-123   # local fake of the Jira app (same contract, real engine)
npm test                                                                  # includes the Gate 2 two-clone scenario
```

Contract and design notes: `docs/DECISIONS.md` D33–D40 and `docs/ARCHITECTURE.md` §9.
