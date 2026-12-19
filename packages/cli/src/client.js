// client.js — HTTPS client for the Airspace web trigger (ARCHITECTURE §9.1).
// Routes are appended to the trigger URL as its userPath: <server>/ingest etc.

export class ApiError extends Error {
  constructor(message, { status = 0, body = null, network = false } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    this.network = network;
  }
}

const DEFAULT_TIMEOUT_MS = 15000;

/**
 * @param {{server:string, token:string, fetchImpl?:typeof fetch, timeoutMs?:number, userAgent?:string}} opts
 */
export function createClient({ server, token, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, userAgent }) {
  if (!server) throw new ApiError('No Airspace server configured. Run `airspace init --server <url> --token-stdin`.');
  if (!token) throw new ApiError('No client token configured. Run `airspace init --token-stdin` (issue one on the Airspace page in Jira).');
  const base = server.replace(/\/+$/, '');

  async function call(method, route, { body, query } = {}) {
    const qs = query
      ? '?' +
        Object.entries(query)
          .filter(([, v]) => v !== undefined && v !== null)
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
          .join('&')
      : '';
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (userAgent) headers['user-agent'] = userAgent;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    // One retry on 429/503 (the platform rate-limits per trigger), honouring Retry-After up to 5 s.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await fetchImpl(`${base}${route}${qs === '?' ? '' : qs}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        throw new ApiError(`Airspace server unreachable (${e.cause?.code || e.name || e.message})`, { network: true });
      }
      if ((res.status === 429 || res.status === 503) && attempt === 0) {
        const wait = Math.min(5, Number(res.headers.get('retry-after')) || 1) * 1000;
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      break;
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const msg = data?.error || data?.message || text.slice(0, 200) || res.statusText;
      throw new ApiError(`Airspace ${route} → ${res.status}: ${msg}`, { status: res.status, body: data });
    }
    return data ?? {};
  }

  return {
    ingest: (payload) => call('POST', '/ingest', { body: payload }),
    radar: (repoId, since) => call('GET', '/radar', { query: { repo: repoId, since } }),
    heartbeat: (payload) => call('POST', '/heartbeat', { body: payload }),
    clear: (payload) => call('POST', '/clear', { body: payload }),
  };
}
