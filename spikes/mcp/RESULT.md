# Phase 0.4 spike: rovo:mcp tool callable from Claude Code

Status: **DEPLOYED + INSTALLED (development AND production). External MCP test is PENDING-USER.**

## Update: OAuth consent showed an empty Site list
The first user attempt was against the development install. The Claude Code OAuth consent screen showed the "Site (For Jira, Confluence and other tools)" field with no options.

**What was done:**
- `forge deploy -e production` (v2.0.0)
- `forge install -e production --site one-atlas-gefz.atlassian.net --product jira --confirm-scopes` (first try OK)
- `forge install list` now shows:
  - `09fb2531-...` development, one-atlas-gefz Jira, v2, Up-to-date
  - `0fb51bce-9526-4375-8c2f-b95063179ac9` production, one-atlas-gefz Jira, v2, Up-to-date

**Likely cause, ranked from the docs (rovo-mcp module page, Nov 24 2026; hello-world tutorial; support article):**
1. **Tools not yet enabled by an admin for that installation.** The module page says external exposure is "disabled by default" and is "set per app installation (per site)". The consent site list is "limited to sites where the app is installed **and exposure is enabled**". An empty list is exactly what you get if the Tools toggles in Connected apps were not on, or were turned on for a different environment's entry, before the OAuth attempt.
2. **Development environment unsupported.** The docs do not say so. The hello-world tutorial uses a plain `forge install` (development) and then connects an external client. Unproven either way, so production is now installed too.
3. **Rovo not activated on the site.** It is a documented prerequisite but is not described as a consent-screen filter. Check it at admin.atlassian.com → Apps → AI settings / Rovo.
4. **`app.rovo` block missing.** Not the cause: it is present, and it is only mandatory from 5 Jan 2027.

No community threads on this symptom were found.

**Dev-vs-prod test:** enable tools on the production entry first. If the site then appears, production works. To isolate development, enable development's tools too and retry with that alone.


- **appId:** `322bfdcd-0c4e-4284-99b9-858c0a6e8b80` (`ari:cloud:ecosystem::app/322bfdcd-0c4e-4284-99b9-858c0a6e8b80`)
- **Developer Space:** airspace (`f1046ddc-9a53-4784-b85f-2bb713464977`). The user registered the app and accepted the terms.
- **MCP URL:** `https://mcp.atlassian.com/forge/322bfdcd-0c4e-4284-99b9-858c0a6e8b80`
- **Deployed:** `forge deploy -e development` produced app version 2.0.0. `forge lint` reported no issues.
- **Installed:** installation `09fb2531-077c-41a7-9d84-c27a7b6a48e3`, development environment, on one-atlas-gefz.atlassian.net Jira, version 2, Up-to-date (per `forge install list`).
  - The first `forge install` attempt failed with "An unexpected error occurred" (request ID 5b27e8fd394d4c348d9444b99c9675ed). An identical retry completed.
  - So installs can fail transiently: retry once.
  - The CLI warns "installing a development app to a production site", which is expected.
- **Logs:** `forge logs -e development` is empty, because no invocations have happened yet.

## What is in this folder
- `manifest.yml`
  - `rovo:mcp` (`airspace-spike-mcp`) exposes 2 `action` tools:
    - `spike-echo`: GET, input `message`
    - `spike-comment`: UPDATE, inputs `issueKey` and `text`
  - Scopes: `read:jira-work` and `write:jira-work`.
  - `app.rovo` block:
    - tag `airspc` (6 chars)
    - description (67 chars)
    - keywords `airspace,spike,mcp` (16 chars combined)
  - Runtime: nodejs24.x, arm64.
- `src/index.js`
  - Both handlers `console.log` every argument they receive: argc, keys and the full JSON. `forge logs` will therefore show the real payload and context shape.
  - `spike-echo` returns JSON that includes `payload.context` and the 2nd argument.
  - `spike-comment` posts an ADF comment `[airspace-spike] <text>` via `api.asApp().requestJira(POST /rest/api/3/issue/{key}/comment)`.
- `package.json`: `@forge/api` ^8.6.0, installed.

## Tooling note
Forge CLI 16.1.0 is now installed under node@24, so `mise exec node@24 -- forge ...` works.

## Criteria
| Criterion | Result |
|---|---|
| App hand-written (rovo:mcp + 2 actions + app.rovo) | PASS (files written; local smoke test of `echo` runs) |
| `forge register` | PASS (done by the user, who accepted the terms; the agent cannot accept them) |
| `forge lint` | PASS (no issues) |
| `forge deploy` (development) | PASS (v2.0.0) |
| `forge install` on one-atlas-gefz (Jira) | PASS (2nd attempt; 1st was a transient server error) |
| Admin enables tools (Connected apps) | PENDING-USER |
| `claude mcp add` + OAuth, tools listed and callable | PENDING-USER |
| Payload shape confirmed from `forge logs` | PENDING-USER (needs one tool call; see the docs-based expectation below) |
| Dev environment works with mcp.atlassian.com | PENDING-USER: the docs don't say. The hello-world tutorial deploys and installs the default (development) environment and then connects Claude Code, which suggests dev works. To be confirmed in step 5. |

## Payload shape: what the docs say (to verify)
- The action reference shows `export function handler(payload, context)`.
  - `payload` holds the inputs at the top level (`payload.message`, `payload.issueKey`, `payload.text`).
  - `payload.context` holds `cloudId`, `moduleKey` and a product object (`jira: {issueKey, issueId, ...}` when invoked from an issue).
  - The docs say the context contains the user's `accountId`, but they don't show where.
- The hello-world MCP tutorial reads the context from `payload.context` and only uses the 1st argument.
- Expectation to verify:
  - inputs: `payload.<name>`
  - `cloudId`: `payload.context.cloudId`
  - `accountId`: probably `context.principal.accountId` (the 2nd argument, standard Forge invocation context) and/or `payload.context.accountId`
- The handlers log both arguments in full, so one call settles this.
- MCP calls have no Jira issue in context, so `payload.context.jira` is expected to be absent. The app must take `issueKey` as an input, which matches our design.

## Local invocation / tunnel
- `forge tunnel` exists: "connect your local code with the app running in the development environment".
  - It routes invocations of the **deployed dev** app to local code. It also has `--debug` and `--local-storage` (Docker-backed KVS/SQL).
  - It does not invoke functions by itself. Something still has to call the tool (Rovo chat, a Rovo Studio agent, or the external MCP client).
  - So tunnel + Claude Code is the fastest edit loop, if the MCP gateway routes dev invocations to the tunnel. That is unverified.
- No `forge invoke` / `forge function run` command exists in CLI 16.1.0. Headless invocation without an MCP/Rovo caller is not possible.
- Plain `node` import of `src/index.js` with a fake payload works as a smoke test (done).

## Exact user steps

**1. Done:** register, lint, deploy and install are complete.

**2. Enable the tools for external clients (BEFORE the OAuth flow).**
- Go to admin.atlassian.com → Apps → Sites → one-atlas-gefz → Connected apps.
- Two entries should be listed:
  - **"airspace-spike-mcp"**: production, no suffix
  - **"airspace-spike-mcp (DEVELOPMENT)"**
- Open **airspace-spike-mcp** (production): Actions → View app details → Tools tab (may be labelled "Tools selection"). Switch on `spike-echo` and `spike-comment` and save.
- Optionally do the same on the (DEVELOPMENT) entry.
- Rovo must be active on the site.

**3. Connect Claude Code.** Run this in your own terminal; the agent does not modify your Claude Code config:
```
claude mcp add --transport http airspace-spike https://mcp.atlassian.com/forge/322bfdcd-0c4e-4284-99b9-858c0a6e8b80
```
The MCP URL is the same for both environments; there is one appId. Then in Claude Code run `/mcp`, pick `airspace-spike`, and Authenticate. If a previous consent attempt is cached, choose "Clear authentication" first, then retry. Choose site one-atlas-gefz and approve the scopes and tools.

**4. Test from Claude Code.**
- "call spike-echo with message hello". It should return JSON containing `echoed: "hello"` plus `payloadContext` and `secondArg`. Paste that JSON back.
- "call spike-comment with issueKey KAN-1 and text hi". A comment `[airspace-spike] hi` should appear on the issue.

**5. Read the payload logs:**
```
mise exec node@24 -- forge logs -e production --since 15m   # or -e development
```
The `[echo] arg0=` and `arg1=` lines give the exact payload and context (accountId, cloudId, inputs).

If the site list is still empty with production tools enabled: confirm you are a site/org admin, confirm Rovo is active, and wait a few minutes after toggling, then retry. Report back which environment's toggles were on.

## 2026-12-19: app id handed to App 1
The registered app id `322bfdcd-0c4e-4284-99b9-858c0a6e8b80` (with its MCP exposure on the dev site) is now used by App 1 (`apps/jira`, D42). This folder keeps its own copy of the spike for reference; its manifest id is a placeholder so it cannot be deployed over App 1 by accident.
