# Spike 0.5: Bitbucket custom merge check → Jira-side clearance

**Status: deployed and installed (development, mock mode). Waiting on the Bitbucket UI setup and the PR test.** Local tests pass (11/11).

## Live state (2026-12-16)

- The user registered the app: `airspace-spike-bbcheck`, app id `5179f55f-6811-4ad3-871b-3cdcc63f5058`, Developer Space `airspace`.
- `forge lint` reported one warning: the plain-string egress entry is deprecated. `forge lint --fix` rewrote it to `- address: "*.webtrigger.atlassian.app"`. Lint is now clean.
- `forge deploy -e development` deployed version 2.1.0, shown as major version 2 in `install list`.
- `forge install --product bitbucket --site https://bitbucket.org/airspace-demo/ -e development --confirm-scopes --non-interactive` succeeded with no prompts. The install showed the scopes `read:pullrequest:bitbucket` and `read:repository:bitbucket` and the egress host `webtrigger.atlassian.app`.
- `forge install list`: installation `9ef181e0-6449-49e5-a2ae-e1c2ce5bfa63`, development, `https://bitbucket.org/airspace-demo/: Bitbucket`, version 2, Up-to-date.
- No Forge variables are set, so the check runs in **mock mode**.
- The demo branches were **not** pushed. This machine has no Bitbucket credentials: SSH says `Permission denied (publickey)` and HTTPS needs a username. The user has to run the git commands in the test plan.

## What's built

| File | Purpose |
|---|---|
| `manifest.yml` | `bitbucket:mergeCheck` `airspace-clearance` (triggers `on-merge`, `on-code-pushed`) → function `check`. Runtime `nodejs24.x`. Scopes: `read:pullrequest:bitbucket` (required by the module), `read:repository:bitbucket` (commit lookup). Egress: `*.webtrigger.atlassian.app`. `app.id` is a dummy until `forge register`. |
| `src/index.js` | Handler (below) |
| `test/check.test.js` | `npm test`: `@forge/api` mocked (`asApp().requestBitbucket`, `route`, `fetch`) |

### Handler flow

1. The event only carries `workspace.uuid`, `repository.uuid`, `pullrequest.id`, `trigger.type` (and `mergeProperties` for on-merge). It has **no branch and no commit**, so:
2. `GET /2.0/repositories/{ws}/{repo}/pullrequests/{id}` gives `source.branch.name`, `source.commit.hash`, `destination.branch.name` and `destination.repository.full_name`.
3. **The PR's `source.commit.hash` is abbreviated (12 chars).** Clients sync full SHAs (§7 step 2), so `GET /2.0/repositories/{ws}/{sourceRepo}/commit/{short}` expands it to 40 chars. If that call fails, the handler sends the short hash and the Jira side must prefix-match.
4. `POST CLEARANCE_URL` with body `{repo, branch, headSha, target}` and header `Authorization: Bearer <CLEARANCE_SECRET>`. Timeout is 10 s.
5. Response mapping:

| Clearance result | Merge check |
|---|---|
| `CLEARED` | `success: true`, `"Airspace: cleared @ abc1234"` |
| `BLOCKED` | `success: false`, `"Airspace: blocked @ abc1234: reason1; reason2"` |
| `UNKNOWN`, and also: unreachable, timeout, HTTP 401/403/5xx, non-JSON, missing verdict, Bitbucket API error, malformed event | `UNKNOWN_POLICY=allow` (default) gives `success: true`; `block` gives `false`. The message always says why. |

The handler never throws. Docs: a thrown error counts as a failed check, with a generic message. Messages are clipped at 500 chars (the docs give no limit). Logs contain ids, verdict and timing only, never the secret.

**Mock mode:** if `CLEARANCE_URL` is unset, the handler makes no outbound call. A branch name containing `blocked` (case-insensitive) gives BLOCKED, anything else gives CLEARED, and messages are tagged `[mock]`. This validates the merge-check mechanics before the Jira side is live.

### Forge variables

| Name | Encrypt | Meaning |
|---|---|---|
| `CLEARANCE_URL` | no | Jira app web trigger URL including the route. Unset means mock mode. |
| `CLEARANCE_SECRET` | yes | Shared secret, sent as a bearer token |
| `UNKNOWN_POLICY` | no | `allow` (default) or `block` |
| `CLEARANCE_TIMEOUT_MS` | no | default `10000` |

## Deploy and install (done; for reference / redeploys)

```bash
cd ~/Projects/airspace/spikes/bitbucket
F="mise exec node@24 -- forge"
$F lint
$F deploy -e development --non-interactive
$F install --product bitbucket --site https://bitbucket.org/airspace-demo/ -e development --confirm-scopes --non-interactive
$F install list
```

Install syntax comes from the CLI 16.1.0 source (`site-translation/bitbucket.js`). For Bitbucket, `--site` is a workspace URL (`https://bitbucket.org/<workspace>/`; a bare `airspace-demo` also normalises). The CLI resolves it with an **unauthenticated** `GET api.bitbucket.org/2.0/workspaces/airspace-demo`. I checked that call: it returns 200 with uuid `{d7986f6d-7337-417f-8a28-b7238ab740f2}`, so it works even though the workspace is private. If the install still asks for consent, drop `--non-interactive` and run it in a terminal.

Mock mode needs no variables. Later, to point at the Jira app:

```bash
$F variables set -e development CLEARANCE_URL 'https://<install-uuid>.webtrigger.atlassian.app/public/<id>/<route>'
$F variables set -e development --encrypt CLEARANCE_SECRET '<token>'
$F deploy -e development --non-interactive        # variables take effect on deploy
```

## Bitbucket UI steps (workspace admin)

The labels below follow the Atlassian docs ("Set up and use custom merge checks"). The exact menu wording is not verified live.

1. **Workspace settings → Custom merge checks**: turn the feature on. Docs: "must enable the Custom merge checks feature in the workspace settings before they can be configured."
2. **Repository `airspace-demo` → Repository settings → Custom merge checks → Add check**. Choose app *airspace-spike-bbcheck*, check **Airspace clearance**, target branch pattern `main` (or all branches), and set the type to **Required**. A non-required check is informational only and won't block. The same check can also be added at project or workspace level, but each level runs its own copy.
3. The repo is empty. Push an initial commit to `main` first so PRs have a target.

## Test plan (mock mode)

```bash
git clone git@bitbucket.org:airspace-demo/airspace-demo.git && cd airspace-demo
echo init > README.md && git add . && git commit -m init && git push -u origin main
git switch -c feature-blocked && echo b > b.txt && git add . && git commit -m b && git push -u origin feature-blocked
git switch main && git switch -c feature-ok && echo o > o.txt && git add . && git commit -m o && git push -u origin feature-ok
```

Open a PR for each into `main`.

| PR | Expected |
|---|---|
| `feature-blocked` → main | The on-code-pushed result shows in the PR's checks as failed: "Airspace: blocked @ xxxxxxx [mock]: mock: branch name ... contains "blocked"". **Merge is blocked.** |
| `feature-ok` → main | The check passes ("Airspace: cleared @ xxxxxxx [mock]") and the merge succeeds |
| Push another commit to `feature-ok` | The check re-runs (on-code-pushed) with the new SHA in the message |

After that, check `forge logs -e development` for one line per run with `headShaFull: true`. That confirms the `read:repository:bitbucket` commit lookup works.

**Live-path check against the 0.3 web trigger spike, before the real `/clear` route exists:** set `CLEARANCE_URL=<spike url>/echo` and `CLEARANCE_SECRET=<token from /admin/issue>`. `/echo` returns no `verdict`, so the check should pass with "unknown ...: clearance service returned no verdict (merge allowed ...)". That proves egress and bearer auth end to end. A wrong token should give "rejected the shared secret (HTTP 401)".

## PENDING

- User: Bitbucket UI setup (enable custom merge checks, add the Required check) and the PR test below.
- Jira side: a real `POST /clear` route on the web trigger returning `{verdict, reasons[]}` (§7). It must accept the bearer secret, and prefix-match `headSha` when it's 12 chars.
- Egress: `*.webtrigger.atlassian.app` covers `urlFormat: v2` only. If the Jira trigger used v1 (`*.hello.atlassian-dev.net`), add that domain. The docs don't say whether Atlassian-hosted web trigger domains need declaring, so this is untested.
- Not verified live: whether `Required` custom merge checks block on a **free** Bitbucket plan, the merge-check invocation timeout (not documented; we use 10 s for the fetch), and whether `on-merge` and `on-code-pushed` both appear as separate entries in the PR UI.
- Shared secret: the spike reuses the 0.3 bearer-token scheme. The undocumented platform HMAC web triggers (see `spikes/webtrigger/RESULT.md`) could replace it later.
- §7 step 1 says UNKNOWN is "configurable": `UNKNOWN_POLICY` is a deploy-time variable for now. A per-repo admin setting is product work.
