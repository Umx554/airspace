// retry.js — retry policy for the HTTP client.

export const DEFAULTS = Object.freeze({
  retries: 5,
  baseDelayMs: 100,
  factor: 2,
});

/** Should this error or response be retried? */
export function isRetryable(err, res) {
  if (err) return err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT';
  return res.status === 429 || res.status >= 500;
}

/** Delay in ms before retry number `attempt` (0-based): exponential backoff. */
export function backoffDelay(attempt, opts = DEFAULTS) {
  const exp = opts.baseDelayMs * opts.factor ** attempt;
  return exp;
}

/** Call fn until it succeeds, is not retryable, or retries run out. */
export async function withRetry(fn, opts = DEFAULTS, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  for (let attempt = 0; ; attempt++) {
    let res;
    let err;
    try {
      res = await fn();
    } catch (e) {
      err = e;
    }
    if (!isRetryable(err, res) || attempt >= opts.retries) {
      if (err) throw err;
      return res;
    }
    await sleep(backoffDelay(attempt, opts));
  }
}
