// jiraClient.js — `requestJira(path, opts)` as the app (D15: writes via asApp()).
//
// path: a REST path such as '/rest/api/3/issue' (callers build it with encodeURIComponent for
// any user-supplied part). opts: fetch-style {method, headers, body}; a non-string body is sent
// as JSON. Returns the Forge response ({status, ok, json(), text()}).

let forgeApi = null;
async function loadApi() {
  forgeApi ??= await import('@forge/api');
  return forgeApi;
}

export function createRequestJira({ load = loadApi } = {}) {
  return async function requestJira(path, opts = {}) {
    if (typeof path !== 'string' || !path.startsWith('/')) throw new Error(`requestJira: bad path ${path}`);
    const mod = await load();
    const api = mod.default ?? mod;
    const headers = { Accept: 'application/json', ...(opts.headers ?? {}) };
    let body = opts.body;
    if (body !== undefined && typeof body !== 'string') {
      body = JSON.stringify(body);
      headers['Content-Type'] ??= 'application/json';
    }
    return api.asApp().requestJira(mod.assumeTrustedRoute(path), { ...opts, headers, ...(body !== undefined ? { body } : {}) });
  };
}
