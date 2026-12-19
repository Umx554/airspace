// config.js — repo config (.airspace.json, committed), per-user credentials
// (~/.config/airspace, never in the repo) and per-worktree state (.git/airspace).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_FILE = '.airspace.json';
export const CONFIG_VERSION = 1;

/** Defaults for keys a repo config may leave out. */
export const DEFAULTS = Object.freeze({
  baseBranch: 'main',
  generatedGlobs: [],
  syncIntervalSec: 30, // FR2: syncs are ≥ 30 s apart
  heartbeatSec: 300, // keep the session alive well inside the 30 min expiry (FR12)
});

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write JSON atomically (temp file + rename) so a concurrent reader never sees half a file. */
export function writeJson(file, value, { mode } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', mode ? { mode } : undefined);
  if (mode) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

export function readRepoConfig(root) {
  const raw = readJson(path.join(root, CONFIG_FILE));
  if (!raw) return null;
  return { ...DEFAULTS, ...raw };
}

export function writeRepoConfig(root, cfg) {
  const out = { version: CONFIG_VERSION };
  for (const k of ['repoId', 'baseBranch', 'generatedGlobs', 'lockfiles', 'syncIntervalSec', 'heartbeatSec']) {
    if (cfg[k] !== undefined) out[k] = cfg[k];
  }
  writeJson(path.join(root, CONFIG_FILE), out);
  return out;
}

// ---------- per-user credentials (server URL + client token, keyed by repo id) ----------

export function userConfigDir(env = process.env) {
  if (env.AIRSPACE_CONFIG_DIR) return path.resolve(env.AIRSPACE_CONFIG_DIR);
  const base = env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(os.homedir(), '.config');
  return path.join(base, 'airspace');
}

export function credentialsFile(env = process.env) {
  return path.join(userConfigDir(env), 'credentials.json');
}

/** { server, token } for a repo: AIRSPACE_SERVER / AIRSPACE_TOKEN win over the stored file. */
export function readCredentials(repoId, env = process.env) {
  const all = readJson(credentialsFile(env), {}) ?? {};
  const stored = all.repos?.[repoId] ?? {};
  const server = env.AIRSPACE_SERVER || stored.server || null;
  const token = env.AIRSPACE_TOKEN || stored.token || null;
  return { server: server ? server.replace(/\/+$/, '') : null, token };
}

export function writeCredentials(repoId, { server, token }, env = process.env, now = Date.now()) {
  const file = credentialsFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const all = readJson(file, {}) ?? {};
  all.version = 1;
  all.repos ??= {};
  const prev = all.repos[repoId] ?? {};
  all.repos[repoId] = {
    ...prev,
    ...(server ? { server: server.replace(/\/+$/, '') } : {}),
    ...(token ? { token } : {}),
    savedAt: new Date(now).toISOString(),
  };
  writeJson(file, all, { mode: 0o600 });
  return file;
}

// ---------- per-worktree state ----------

export function stateDir(gitDirPath) {
  return path.join(gitDirPath, 'airspace');
}

export const STATE_FILES = Object.freeze({
  session: 'session.json', // sessions by branch
  sync: 'sync.json', // last sent hunks, seq, times (per session id)
  radar: 'radar.json', // cached radar + version
  nudges: 'nudges.json', // hook de-duplication
  pending: 'pending.json', // a debounced sync is owed
});

export function statePath(gitDirPath, name) {
  return path.join(stateDir(gitDirPath), STATE_FILES[name] ?? name);
}
