// Thin wrapper around @forge/bridge invoke: always resolves to {ok, ...} or {ok:false, error}.
import { invoke } from '@forge/bridge';
import { normalizeResult } from '../format.js';

export async function call(name, payload = {}) {
  try {
    return normalizeResult(await invoke(name, payload));
  } catch (e) {
    return normalizeResult(e instanceof Error ? e : new Error(String(e)));
  }
}
