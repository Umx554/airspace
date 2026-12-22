# Airspace merge check for Bitbucket (App 2)

A Forge app with one **Bitbucket custom merge check**, *Airspace clearance*. When a pull request is opened or updated (`on-code-pushed`) and when someone presses Merge (`on-merge`), it asks Airspace for Jira (App 1) whether the branch is cleared to merge, and shows the answer on the pull request:

| App 1 verdict | Check | Message (example) |
|---|---|---|
| CLEARED | passed | `Airspace: cleared at 9969471. No open decisions, merge order satisfied.` |
| BLOCKED | failed | `Airspace: blocked at 6afbd12. 1) Decision AIR-18 (https://…/browse/AIR-18) on src/engine.js is OPEN: the owner must decide it in Jira first. 2) Merge order: branch feat/AIR-17-cap (AIR-17) must merge first (or the decision owner overrides the order).` |
| BLOCKED, not synced | failed | `… Airspace has not seen commit aabcb75: run \`airspace sync\` in the branch's clone, or push again (the pre-push hook syncs), then re-run the check.` |
| UNKNOWN (no session) | `UNKNOWN_POLICY` | `Airspace: unknown at abc1234. No Airspace session for branch hotfix (nobody ran the Airspace CLI on it). Merge allowed by …` |
| Airspace unreachable, timeout, wrong secret, not configured | `ERROR_POLICY` (default: passed) | `Airspace at abc1234: clearance service unreachable (timeout after 10000 ms). Merge allowed by ERROR_POLICY=allow; re-run the check once Airspace is reachable.` |

It also listens for **merged pull requests** (`avi:bitbucket:fulfilled:pullrequest`) and tells App 1 (`POST /merged`), so the decision closes and the next branch in the merge plan is cleared without anyone running the CLI. Only a merge into the branch's base counts: a PR into `release/*` changes nothing. A pull request from a fork is matched to an Airspace session by its head commit, never by branch name (D70).

What leaves Bitbucket: the repository name (`workspace/repo`), the source and target branch names and the head commit SHA. No code, no diff.

## How it works

1. The merge-check event carries only ids. The app reads the pull request (`read:pullrequest:bitbucket`) for the source branch, target branch and the abbreviated head hash, and expands the hash to the full SHA (`read:repository:bitbucket`).
2. `POST <CLEARANCE_URL>` (App 1's web trigger + `/clear`) with `Authorization: Bearer <CLEARANCE_SECRET>` and `{repo, branch, headSha, target}`. `repo` is `workspace/repo-slug`, lowercase; App 1 matches it against the repo id the CLI registered (`bitbucket.org/workspace/repo`, D41/D62).
3. App 1 answers `{verdict, allowed, reasons:[{code, message, …}]}` (ARCHITECTURE §7); each reason becomes one sentence (DECISION, ORDER, RESYNC, NO_SESSION).

The handler never throws (a thrown error would show as a failed check with a generic message). Logs hold ids, verdict, reason codes and timing, never the secret.

## Install and configure (workspace admin)

Prerequisites: App 1 (Airspace for Jira) is installed, and you have its web trigger URL and its `CLEAR_SECRET` (the Forge variable App 1 uses for App 2). Both values belong to whoever deploys App 1, so the check works with a copy of Airspace you deploy yourself (both apps from this repository), not with someone else's installation.

Get the two values from App 1 first:

```bash
cd apps/jira
F="mise exec node@24 -- forge"
CLEAR_SECRET=$(openssl rand -hex 32)               # the shared secret App 2 will present
printf '%s' "$CLEAR_SECRET" | $F variables set -e production --encrypt --read-secret-value CLEAR_SECRET
$F deploy -e production --non-interactive          # variables take effect on the next deploy
$F webtrigger create -f airspace-api -s <your-site>.atlassian.net -p jira -e production --non-interactive
# prints App 1's web trigger URL: that is CLEARANCE_URL below. Keep it private.
```

Then deploy and configure App 2 (use the same environment as App 1):

```bash
cd apps/bitbucket-check
F="mise exec node@24 -- forge"
$F deploy -e development --non-interactive        # or -e production
$F install --product bitbucket --site https://bitbucket.org/<workspace>/ -e development --confirm-scopes --non-interactive
# already installed and the scopes changed?  add --upgrade

$F variables set -e development CLEARANCE_URL 'https://<id>.webtrigger.atlassian.app/public/<key>/clear'
printf '%s' "$CLEAR_SECRET" | $F variables set -e development --encrypt --read-secret-value CLEARANCE_SECRET
$F deploy -e development --non-interactive        # variables take effect on the next deploy
```

| Variable | Default | Meaning |
|---|---|---|
| `CLEARANCE_URL` | (unset: every check reports "not configured" and follows `ERROR_POLICY`) | App 1 web trigger URL. `/clear` is appended if missing. |
| `CLEARANCE_SECRET` | | App 1's `CLEAR_SECRET`. Always `--encrypt`. |
| `UNKNOWN_POLICY` | follow App 1 (`allowed`), else `allow` | `allow` or `block`: a branch with no Airspace session (nobody ran the CLI on it). |
| `ERROR_POLICY` | `allow` | `allow` or `block`: Airspace could not answer (unreachable, timeout, HTTP error, wrong secret, bad response, not configured). |
| `CLEARANCE_TIMEOUT_MS` | `10000` | Timeout for the `/clear` call. |
| `JIRA_BASE_URL` | | e.g. `https://your-site.atlassian.net`; decision keys in messages become links. |

**Why fail-open by default (D61).** Airspace is a coordination aid on top of code review, not a security control. A Forge web trigger cold start, a platform incident or a rotated secret must not freeze every merge in the workspace. The check still says plainly that Airspace could not answer, so a reviewer sees it. Teams that want Airspace as a hard gate set `ERROR_POLICY=block` (and `UNKNOWN_POLICY=block`).

### Enable the check on a repository

1. **Workspace settings → Custom merge checks**: turn the feature on (once per workspace).
2. **Repository settings → Custom merge checks → Add check**: app *Airspace* (dev name `airspace-spike-bbcheck`), check **Airspace clearance**, branch `main` (or all branches).
3. Choose the check type. **Required** blocks the Merge button while the check fails, but needs **Bitbucket Premium** (D21). On the Free and Standard plans the check is *recommended*: the pull request shows ✅/❌ with the message, and the Merge dialog warns "the following recommended pre-merge check did not pass", but the merge is still possible.

Re-run a check from the pull request's checks panel (**Rerun**); a new push re-runs it automatically.

## Develop

```bash
npm test                                   # from the repo root; tests in apps/bitbucket-check/test
mise exec node@24 -- forge lint            # in apps/bitbucket-check
mise exec node@24 -- forge logs -e development --since 15m
```

`src/check.js` holds all the logic with the platform calls injected (`bbGet`, `route`, `fetch`, `env`, `log`); `src/index.js` wires in `@forge/api`. The app id is the one registered for spike 0.5; do not run `forge register`.
