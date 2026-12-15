# Spike 0.3: web trigger + bearer token auth

**Status: PASS, live.** The app is deployed to the development environment and installed in Jira on one-atlas-gefz.atlassian.net. All tests ran with curl on 2026-12-16. App id `8c6966aa-cee1-4339-a8b6-21cc2941e28f`, Developer Space `airspace`.

The live base URL and a test bearer token are in `LIVE.local.json`. It is gitignored by `*.local.json`, chmod 600, and holds secrets, so don't paste it anywhere.

## Criteria (live)

| # | Criterion | Result |
|---|---|---|
| a | 401 without `Authorization: Bearer` | **PASS**. No header, `Basic`, or an unknown `as_…` token all give `401 {"error":"unauthorized"}` + `WWW-Authenticate: Bearer`. Admin routes without the secret give 403 |
| b | 200 + JSON echo with a valid token | **PASS**. `200 {"ok":true,"client":"spike-a","receivedBytes":66,"handlerMs":…,"echo":{…}}` |
| c | Hash-only storage (`@forge/kvs`), issue/revoke | **PASS**. `/admin/issue` gives 201 `{token, hash}`. Token works (200), then `/admin/revoke {token}`, then the same token gets **401**. KVS key `tok:<sha256>`; the plaintext token is never written (this check is in the unit test, because the deployed app's KVS can't be inspected directly) |
| d | ~200 KB JSON body | **PASS**. 211,481 B in, echoed back (211,558 B out), 200. **1.07 MB also 200**. **6.3 MB gives 413** `Payload Too Large` from the edge, matching the 5 MB invocation limit |
| e | Round-trip latency | **Measured**, see below |
| — | URL stable across redeploys | **PASS**. The same URL survived 3 redeploys (2.0.0 → 2.3.0). `forge webtrigger create` run again returns the same URL |
| — | Static vs dynamic | Dynamic is required (computed JSON). See below |

### Latency (e)

Ten sequential curl calls per row. Each call makes a new TLS connection. Client is the dev's Surface on Wi-Fi; Atlassian edge POP `aws-ap-southeast-1`. Server times come from the `server-timing` response header.

| Call | Median total | Min / max | Edge median | Upstream (Forge) median |
|---|---|---|---|---|
| `POST /echo` small JSON, valid token (1 KVS get) | **559 ms** | 531 / 893 | 508 ms | 371 ms |
| `GET /ping` valid token | 901 ms | 548 / 999 | 840 ms | 705 ms |
| `POST /echo` no token (401, no KVS) | 832 ms | 506 / 872 | 788 ms | 649 ms |
| `POST /echo` **211 KB** body, echoed back | **2095 ms** | 867 / 2688 | 1945 ms | 1810 ms |

- The handler itself reports 50–230 ms (`handlerMs`, including the KVS get). The rest is Forge invocation overhead (about 300–700 ms upstream) plus edge and network.
- The first call after deploy took about 1.2 s (cold start). Later calls were warm.
- The 200 KB row is mostly upload and download time on this link, since the echo sends the payload back. The real `/ingest` returns a tiny `{radarVersion}`, so expect roughly 1–1.5 s. The CLI should send deltas only and run off the hot path.

## Setup actually used

```bash
cd spikes/webtrigger            # Forge CLI 16.1.0 now runs under node 24
mise exec node@24 -- forge variables set --encrypt --read-secret-value -e development --non-interactive ADMIN_SECRET < secret.txt
mise exec node@24 -- forge lint                      # "No issues found."
mise exec node@24 -- forge deploy -e development --non-interactive
mise exec node@24 -- forge install --site one-atlas-gefz.atlassian.net --product jira -e development --confirm-scopes --non-interactive
mise exec node@24 -- forge webtrigger create --site one-atlas-gefz.atlassian.net --product jira -e development -f airspace-api --non-interactive
```

- An encrypted variable can't be passed as an argument. Use `--read-secret-value` with the value on stdin. Variable changes need a redeploy before they take effect.
- Earlier blockers, now resolved by the user: a Developer Space is required to register, and `forge register` demands acceptance of the Developer Terms and excess-usage billing. That prompt can only be answered interactively or with `-y`.

## URL format (live)

```
https://<installation-uuid>.webtrigger.atlassian.app/public/<webtrigger-id>[/userPath][?query]
e.g. https://2c5305a6-….webtrigger.atlassian.app/public/IKxaWSaGLU_…/echo
```

Everything after the id is passed through as `userPath`, so sub-routes like `/ingest`, `/radar?since=` and `/clear` work on one trigger. The host is the **installation** id (urlFormat v2), so production and other sites get different URLs. Fetch the URL at runtime with `webTrigger.getUrl('airspace-api')` and show it on the Airspace page with the token. I didn't test a production install; the docs say it behaves the same with a different URL.

## Observed request envelope (live `/ping`)

- Top-level keys: `body, call, headers, method, path, queryParameters, userPath, context`.
- **Header names arrive lowercased** (`authorization`, `x-custom-thing`), and values are `string[]`. About 30 extra `atl-edge-*`, `x-slauth-*`, `x-b3-*` and `x-forwarded-*` headers are added. Case-insensitive lookup is still the safe choice.
- `path` is `/public/<id>/ping` and `userPath` is `/ping`. A repeated query param is preserved: `?a=1&a=2` gives `{"a":["1","2"]}`.
- Response headers added by the platform: two sets of rate-limit headers, `x-ratelimit-limit: 300` / `remaining: 99` (per-trigger, it seems) and `x-ratelimit-limit: 20000, 20000;w=60` (edge, per minute). Also `server-timing`, `cache-control: no-store`, `x-frame-options: DENY`, and others.

## HMAC web trigger (quick try: partial)

I added a second module with `request: { authentication: hmacSharedSecret }`, deployed, and ran `forge webtrigger create -f airspace-hmac --readSecretKey < key.b64`.
- The URL path is **`/auth/<id>`** instead of `/public/<id>`. Calling the old-style URL gives 403 "HMAC authenticated web triggers must be invoked using their /auth url".
- The edge enforces the signature before our function runs:
  - Missing signature: 401 `Missing required x-webtrigger-signature header`.
  - `x-webtrigger-signature: sha256=<hex>` with no key id: 401 `Missing required x-webtrigger-keyid header`.
  - Any key id I tried: 404 `Secret key not found for the provided x-webtrigger-keyid`.
- **Not usable yet:** the CLI never shows the key id, and the docs don't describe it. I reverted the module and redeployed. The orphan HMAC URL can't be deleted ("Extension with key airspace-hmac not found"); it is harmless because no module backs it.
- Verdict: our own bearer scheme stays. Look at HMAC again for App 2 → Jira once Atlassian documents the key id.

## Files

- `manifest.yml`: one `webtrigger` (`urlFormat: v2`, `response.type: dynamic`), runtime `nodejs24.x`, scope `storage:app`. `app.id` is the registered app.
- `src/index.js`: the handler.
- `test/handler.test.js`: local harness (`npm test`, 5/5).
- `LIVE.local.json`: gitignored; holds the live base URL, a test token (label `bitbucket-spike`) and the admin secret.

## Routes (via `userPath`, the part after the trigger id)

| Route | Guard | Result |
|---|---|---|
| `POST /echo` | `Authorization: Bearer <token>` | 200 `{ok, client, receivedBytes, handlerMs, echo}` |
| `GET /ping` | bearer | 200 + request envelope introspection (header names, path, userPath, query) |
| `POST /admin/issue` | `X-Admin-Secret` = Forge encrypted variable `ADMIN_SECRET` (timing-safe compare) | 201 `{token, hash}`. The token is shown only once |
| `POST /admin/revoke` | admin secret | body `{token}` or `{hash}` → 200 `{revoked}` |

Admin-secret guard: this is enough for a spike. In the real app, tokens are issued from the Airspace Jira page (an authenticated `resolver`), so the web trigger itself won't need any admin route.

## Key snippets

```js
import { kvs } from '@forge/kvs';                       // recommended; legacy @forge/api `storage` is the migration source
const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// issue
const token = `as_${randomBytes(32).toString('base64url')}`;
await kvs.set(`tok:${sha256(token)}`, { label, createdAt: new Date().toISOString() });

// verify
const m = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(header(req, 'authorization') ?? '');
const rec = m && await kvs.get(`tok:${sha256(m[1])}`);  // kvs.get is strongly consistent
if (!rec) return { statusCode: 401, headers: { 'Content-Type': ['application/json'], 'WWW-Authenticate': ['Bearer'] }, body: '{"error":"unauthorized"}' };
```

Header lookup is case-insensitive because the docs don't promise lowercased names.

Test curl commands for after deploy:

```bash
URL=...   # from forge webtrigger
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$URL/echo" -d '{}'                     # expect 401
TOK=$(curl -s -X POST "$URL/admin/issue" -H "X-Admin-Secret: $ADMIN" -d '{"label":"spike"}' | jq -r .token)
curl -s -X POST "$URL/echo" -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' -d '{"hi":1}'
curl -s -o /dev/null -w 'code=%{http_code} total=%{time_total}s ttfb=%{time_starttransfer}s\n' \
  -X POST "$URL/echo" -H "Authorization: Bearer $TOK" --data-binary @payload-200k.json      # latency + size
curl -s -X POST "$URL/admin/revoke" -H "X-Admin-Secret: $ADMIN" -d "{\"token\":\"$TOK\"}"; # then /echo -> 401
```

## Response format (runtime reference)

- Request: `{ method, path, userPath, queryParameters: {k: string[]}, headers: {Name: string[]}, body: string, ... }`. The body is a raw string: you `JSON.parse` it yourself.
- Response: `{ statusCode: int (required), headers: { 'Name': [string] } (values are arrays), body: string, statusText? }`. A malformed return makes the platform answer **HTTP 500**. The platform adds `X-Ratelimit-Limit/Remaining/Reset`. On a 429, back off using `X-Ratelimit-Reset`.
- No user context: `asUser()` is unavailable, so use `asApp()` and the KVS/SQL stores.

## Static vs dynamic, URL format and stability (from the docs)

- `response.type: static` lets the function only return `{outputKey}` and choose among canned outputs set in the manifest. That is the only kind eligible for Runs on Atlassian. **Airspace needs `dynamic`**, because it returns computed JSON (radarVersion, radar). Dynamic is the default. Adding the app's first dynamic trigger, or switching static to dynamic, counts as a **major version** (installs must accept an upgrade), so choose dynamic from day one.
- `urlFormat: v2` (`https://<install-uuid>.webtrigger.atlassian.app/public/<id>`) is recommended for new triggers. The default is v1 (`*.atlassian-dev.net/x1/<id>`). Switching formats later changes newly generated URLs, but old ones keep working. Use v2 from the start.
- Stability: a URL is stable per (module key, app, site, product, environment). **Redeploys do not change it (verified live across 3 redeploys).** The development and production URLs differ. A new install, or `webTrigger.getUrl(key, true)` / `forge webtrigger create`, gives a new one. `webTrigger.deleteUrl()` invalidates one. For Airspace, the Jira page should call `webTrigger.getUrl('airspace-api')` and show the URL together with the token. Hard-coding the URL won't work.
- Production installs: web triggers work the same in production. The URL is just different. Not verified live.

## New, undocumented: platform HMAC-authenticated web triggers

This comes from the installed Forge CLI 16.1.0 and `@forge/api` 8.6.0 source. The public docs don't describe it yet (checked 2026-12-16: the manifest page, the CLI reference and recent changelog entries).

- The manifest schema has `webtrigger[].request.authentication: hmacSharedSecret | none`.
- `forge webtrigger create --readSecretKey [--noKeyExpiry]` reads a **base64 secret key** for that URL. The CLI prompt says: "Keys expire 12 months after they are written". `--noKeyExpiry` turns that expiry off. Without HMAC, URLs don't expire.
- The runtime API equivalent is `webTrigger.getUrl(key, { forceCreate?, secretKeyConfig: { key, noExpiry? } })`.
- Live probing found the headers `x-webtrigger-signature: sha256=<hex>` and `x-webtrigger-keyid`. The key id isn't exposed anywhere, so a valid signature couldn't be made (see "HMAC web trigger (quick try)" above).
- Fit for Airspace: it's one shared secret per URL, not per client token. Per-client revocation would need one URL per client (`forceCreate`) plus `deleteUrl`. Our bearer-hash scheme stays the primary design. HMAC is a candidate for the **App 2 (Bitbucket) → Jira** shared-secret call in §11 once Atlassian documents it.

## Limits found

- 55 s runtime per web-trigger invocation. 5 MB invocation payload. Memory 512 MB by default, up to 1024 MB.
- URL management rate limits (get/create: 1000 and 500 per minute per app/env/context). Live response headers show `x-ratelimit-limit: 300` (remaining 99) plus an edge limit of `20000;w=60`. Back off on 429 using `X-Ratelimit-Reset`.
- Live: a 1.07 MB body works. A 6.3 MB body gets **413 from the edge**, before the function runs.
- KVS: **value at most 240 KiB**, key at most 500 chars (`[a-zA-Z0-9:._\s-#]`), 1000 RPS per install, reads/writes billed in 10 KB units. A 200 KB ingest payload fits in a request, but it should **not** be stored as a single KVS value. The plan already uses Forge SQL for hunks.
- Logs are capped at 200 KB per invocation, so don't log payloads.

## Gotchas

- A Developer Space is now mandatory for `forge register` and new apps. `register` also asks the account owner to accept the Developer Terms and excess-usage billing. Both are interactive, user-only steps.
- `forge lint` can't run before registration: it rejects non-UUID app ids, then reports "app could not be found".
- `forge variables set --encrypt` refuses a value given as an argument. Pipe it in with `--read-secret-value`.
- Every `forge deploy` bumps the minor version, even with no changes (2.0.0 → 2.3.0 here).
- Removing a web trigger module leaves its URL orphaned, and `forge webtrigger delete` then fails with "Extension … not found".
- The docs list `nodejs26.x` as the recommended runtime. This spike uses `nodejs24.x` to match the repo's `engines` (`>=22 <25`).
- Web trigger URLs are public and unauthenticated by default (the platform HMAC option above is new and undocumented). All auth is ours, so use a constant-time compare and give no oracle in error bodies.
