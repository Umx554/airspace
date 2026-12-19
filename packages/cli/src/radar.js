// radar.js — local radar cache .git/airspace/radar.json (ARCHITECTURE §10).
// Refetched only when the server's radar version differs from the cached one.
import { readJson, writeJson, statePath } from './config.js';

export function readRadar(gitDirPath) {
  const r = readJson(statePath(gitDirPath, 'radar'), null);
  return r && typeof r === 'object' ? r : null;
}

export function writeRadar(gitDirPath, radar) {
  writeJson(statePath(gitDirPath, 'radar'), radar);
  return radar;
}

/**
 * Bring the cache up to date.
 * @param {object} client createClient() result
 * @param {string} gitDirPath
 * @param {string} repoId
 * @param {{knownVersion?:number|null, force?:boolean, now?:number}} [o]
 *   knownVersion: the version the server just reported (e.g. from /ingest). When it
 *   equals the cached version nothing is fetched at all.
 * @returns {Promise<{fetched:boolean, changed:boolean, radar:object|null}>}
 */
export async function refreshRadar(client, gitDirPath, repoId, { knownVersion = null, force = false, now = Date.now() } = {}) {
  const cached = readRadar(gitDirPath);
  if (!force && cached && knownVersion != null && cached.version === knownVersion) {
    return { fetched: false, changed: false, radar: cached };
  }
  const res = await client.radar(repoId, force ? undefined : cached?.version);
  if (res.unchanged && cached) {
    const touched = { ...cached, checkedAt: now };
    writeRadar(gitDirPath, touched);
    return { fetched: true, changed: false, radar: touched };
  }
  const radar = {
    version: res.version ?? 0,
    repo: res.repo ?? cached?.repo ?? { id: repoId },
    sessions: res.sessions ?? [],
    overlaps: res.overlaps ?? [],
    decisions: res.decisions ?? [],
    plan: res.plan ?? null,
    unknown: res.unknown ?? [],
    fetchedAt: now,
    checkedAt: now,
  };
  writeRadar(gitDirPath, radar);
  return { fetched: true, changed: true, radar };
}

/** Per-repo identifier salt (from the server), or null while unknown. */
export function cachedSalt(gitDirPath) {
  const s = readRadar(gitDirPath)?.repo?.salt;
  return typeof s === 'string' && s ? s : null;
}
