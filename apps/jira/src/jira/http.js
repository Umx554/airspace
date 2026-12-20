// http.js — one place for Jira REST calls: JSON bodies, 429/5xx back-off, clear errors.
//
// All Jira I/O goes through an injected `requestJira(path, {method, headers, body})` that returns a
// fetch-like response `{status, ok, json(), headers?}`. In Forge the adapter is
//   (path, opts) => api.asApp().requestJira(assumeTrustedRoute(path), opts)
// so this module (and everything built on it) is unit-testable with a fake.

export const DEFAULT_MAX_RETRIES = 4;
export const MAX_RETRY_WAIT_MS = 30_000;
/**
 * Total back-off one client may sleep (D67). Jira sync runs inside the web-trigger invocation that
 * answers the CLI (15 s client timeout, 5 s in pre-push), so a long Retry-After must not hold it:
 * past the budget the call fails, the decision keeps jira_key NULL and the scheduled job retries.
 */
export const DEFAULT_RETRY_BUDGET_MS = 8_000;
/** Statuses retried for any method: rate limited, or not processed (503). */
const RETRY_ANY = new Set([429, 503]);
/** Also retried when repeating the request is harmless (a POST could create a duplicate issue). */
const RETRY_IDEMPOTENT = new Set([500, 502, 504]);
const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);

/** Whether a response status is worth retrying for this method. */
export function retryable(method, status) {
  return RETRY_ANY.has(status) || (RETRY_IDEMPOTENT.has(status) && IDEMPOTENT.has(String(method).toUpperCase()));
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Non-2xx Jira response. `status`, `method`, `path` and Jira's own messages are kept. */
export class JiraError extends Error {
  constructor({ method, path, status, body }) {
    const msgs = [...(body?.errorMessages ?? []), ...Object.entries(body?.errors ?? {}).map(([k, v]) => `${k}: ${v}`)];
    super(`Jira ${method} ${path} failed with ${status}${msgs.length ? `: ${msgs.join('; ')}` : ''}`);
    this.name = 'JiraError';
    this.method = method;
    this.path = path;
    this.status = status;
    this.body = body;
  }
}

function retryAfterMs(res, attempt) {
  const raw = typeof res.headers?.get === 'function' ? res.headers.get('Retry-After') : res.headers?.['retry-after'];
  const secs = Number(raw);
  const ms = Number.isFinite(secs) && secs >= 0 ? secs * 1000 : 1000 * 2 ** attempt;
  return Math.min(ms, MAX_RETRY_WAIT_MS);
}

async function readJson(res) {
  if (res.status === 204) return null;
  try {
    return await res.json();
  } catch {
    return null; // empty body (e.g. 201 from POST /issueLink)
  }
}

/**
 * Build a JSON client around `requestJira`.
 * @param {{sleep?:Function, maxRetries?:number, retryBudgetMs?:number}} [o]
 *   retryBudgetMs: total sleep across all calls of this client (default DEFAULT_RETRY_BUDGET_MS).
 * @returns {(method:string, path:string, body?:object, opts?:{allow?:number[]}) => Promise<{status:number, data:any}>}
 *   Throws JiraError for non-2xx statuses not listed in `allow`. 429 and 503 are retried for any
 *   method, 500/502/504 for idempotent ones (Retry-After, else exponential back-off; bounded).
 */
export function jiraClient(requestJira, { sleep = realSleep, maxRetries = DEFAULT_MAX_RETRIES, retryBudgetMs = DEFAULT_RETRY_BUDGET_MS } = {}) {
  if (typeof requestJira !== 'function') throw new Error('requestJira function required');
  let budget = retryBudgetMs ?? DEFAULT_RETRY_BUDGET_MS;
  return async function call(method, path, body, { allow = [] } = {}) {
    const opts = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    for (let attempt = 0; ; attempt++) {
      const res = await requestJira(path, opts);
      if (retryable(method, res.status) && !allow.includes(res.status) && attempt < maxRetries) {
        const wait = retryAfterMs(res, attempt);
        if (wait <= budget) {
          budget -= wait;
          await sleep(wait);
          continue;
        }
      }
      const data = await readJson(res);
      if (res.ok || allow.includes(res.status)) return { status: res.status, data };
      throw new JiraError({ method, path, status: res.status, body: data });
    }
  };
}

export const enc = encodeURIComponent;
