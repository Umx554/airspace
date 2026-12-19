// Airspace App 2 entry point: wires @forge/api into the merge check (logic and tests in check.js).
import api, { fetch, route } from '@forge/api';
import { createCheck, createMerged } from './check.js';

async function bbGet(path) {
  const res = await api.asApp().requestBitbucket(path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Bitbucket API ${res.status}`);
  return res.json();
}

// bitbucket:mergeCheck handler (manifest: function `check` → index.check). Never throws:
// a thrown error would show as a failed check with a generic message.
export const check = createCheck({ bbGet, route, fetch, env: process.env });

// Event trigger on avi:bitbucket:fulfilled:pullrequest: tells App 1 the branch merged.
export const merged = createMerged({ bbGet, route, fetch, env: process.env });
