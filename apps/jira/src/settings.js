// settings.js — admin settings (P5.4) kept in KVS under `settings`, with defaults from the
// service DEFAULTS / env. The service reads them on every analysis (noise globs, unknown policy)
// and in the scheduled job (session timeout).

import { DEFAULTS, MINUTE } from './service.js';

export const SETTINGS_KEY = 'settings';
export const UNKNOWN_POLICIES = Object.freeze(['ALLOW', 'BLOCK']);
export const LIMITS = Object.freeze({
  maxGlobs: 50,
  maxGlobLen: 200,
  sessionTimeoutMin: [5, 24 * 60],
  staleAfterMin: [1, 24 * 60],
});

/** Defaults: env (SESSION_TTL_MIN, UNKNOWN_POLICY) over the service DEFAULTS. */
export function defaultSettings(env = {}) {
  const ttl = Number(env.SESSION_TTL_MIN);
  return {
    noiseGlobs: [],
    sessionTimeoutMin: Number.isInteger(ttl) && ttl > 0 ? ttl : DEFAULTS.sessionTtlMs / MINUTE,
    // Minutes without a sync after which the UI shows a session as quiet; informational only.
    staleAfterMin: 10,
    unknownPolicy: String(env.UNKNOWN_POLICY ?? '').toUpperCase() === 'BLOCK' ? 'BLOCK' : 'ALLOW',
  };
}

const intIn = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;

/**
 * Validate a full or partial settings object against the current values.
 * @returns {{ok:true, settings:object}|{ok:false, error:string}}
 */
export function validateSettings(input, current) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'settings must be an object' };
  const out = { ...current };
  if (input.noiseGlobs !== undefined) {
    const g = input.noiseGlobs;
    if (!Array.isArray(g)) return { ok: false, error: 'noiseGlobs must be a list of glob patterns' };
    if (g.length > LIMITS.maxGlobs) return { ok: false, error: `at most ${LIMITS.maxGlobs} noise globs` };
    const clean = [];
    for (const x of g) {
      if (typeof x !== 'string') return { ok: false, error: 'each noise glob must be text' };
      const t = x.trim();
      if (!t) continue;
      if (t.length > LIMITS.maxGlobLen) return { ok: false, error: `noise glob too long (max ${LIMITS.maxGlobLen} chars)` };
      if (/[\u0000-\u001f]/.test(t)) return { ok: false, error: 'noise glob contains control characters' };
      if (!clean.includes(t)) clean.push(t);
    }
    out.noiseGlobs = clean;
  }
  if (input.sessionTimeoutMin !== undefined) {
    const v = Number(input.sessionTimeoutMin);
    if (!intIn(v, LIMITS.sessionTimeoutMin)) {
      return { ok: false, error: `sessionTimeoutMin must be a whole number from ${LIMITS.sessionTimeoutMin[0]} to ${LIMITS.sessionTimeoutMin[1]}` };
    }
    out.sessionTimeoutMin = v;
  }
  if (input.staleAfterMin !== undefined) {
    const v = Number(input.staleAfterMin);
    if (!intIn(v, LIMITS.staleAfterMin)) {
      return { ok: false, error: `staleAfterMin must be a whole number from ${LIMITS.staleAfterMin[0]} to ${LIMITS.staleAfterMin[1]}` };
    }
    out.staleAfterMin = v;
  }
  if (input.unknownPolicy !== undefined) {
    const v = String(input.unknownPolicy).toUpperCase();
    if (!UNKNOWN_POLICIES.includes(v)) return { ok: false, error: 'unknownPolicy must be ALLOW or BLOCK' };
    out.unknownPolicy = v;
  }
  return { ok: true, settings: out };
}

/** @param {{kvs:{get,set}, env?:object}} deps */
export function createSettings({ kvs, env = {} }) {
  const defaults = () => defaultSettings(env);
  return {
    defaults,
    async get() {
      let stored = null;
      try {
        stored = await kvs.get(SETTINGS_KEY);
      } catch (e) {
        console.warn('settings read failed', e?.message ?? e);
      }
      if (!stored || typeof stored !== 'object') return defaults();
      // Re-validate what is stored so a bad value can never reach the engine.
      const r = validateSettings(stored, defaults());
      return r.ok ? r.settings : defaults();
    },
    async save(input) {
      const r = validateSettings(input, await this.get());
      if (!r.ok) return r;
      await kvs.set(SETTINGS_KEY, r.settings);
      return r;
    },
  };
}
