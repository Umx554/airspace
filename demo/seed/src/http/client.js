// client.js — a small JSON HTTP client on top of fetch, with retries.
import { withRetry, DEFAULTS } from './retry.js';

export function createClient({ baseUrl, headers = {}, retry = DEFAULTS, fetchImpl = fetch } = {}) {
  async function request(method, path, body) {
    const res = await withRetry(
      () =>
        fetchImpl(new URL(path, baseUrl), {
          method,
          headers: { 'content-type': 'application/json', ...headers },
          body: body == null ? undefined : JSON.stringify(body),
        }),
      retry,
    );
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    return res.status === 204 ? null : res.json();
  }

  return {
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body),
    put: (path, body) => request('PUT', path, body),
    delete: (path) => request('DELETE', path),
  };
}
