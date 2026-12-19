// session.js — one session per (worktree, branch): actor, Jira issue, intent (FR1).
import crypto from 'node:crypto';
import os from 'node:os';
import { readJson, writeJson, statePath } from './config.js';

export const KINDS = Object.freeze(['agent', 'human']);
export const MAX_INTENT = 280;

/** Which coding agent (if any) runs this process, from the environment it sets. */
export function detectAgent(env = process.env) {
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude';
  if (env.CURSOR_AGENT || env.CURSOR_TRACE_ID) return 'cursor';
  if (env.CODEX_SANDBOX || env.CODEX_MANAGED_BY_NPM || env.CODEX_HOME) return 'codex';
  return null;
}

export function detectKind(env = process.env) {
  const k = (env.AIRSPACE_KIND || '').toLowerCase();
  if (KINDS.includes(k)) return k;
  return detectAgent(env) ? 'agent' : 'human';
}

/**
 * Jira issue key in a branch name, else null. Branch names are full of things that look
 * like keys (`fix/utf-8-decoding`, `chore/node-24-upgrade`), so a candidate counts only if
 * its project is one of the site's `projectKeys` (from the radar, when the server sends
 * them) or, without that list, if it is written in upper case (`feat/AIR-12-retry`).
 */
const NOT_PROJECTS = new Set(['RELEASE', 'HOTFIX', 'FEATURE', 'FEAT', 'BUGFIX', 'FIX', 'CHORE', 'VERSION', 'RC', 'V', 'WIP', 'TMP', 'UTF', 'NODE', 'PY', 'ES', 'ISO']);
export function issueFromBranch(branch, { projectKeys } = {}) {
  const known = Array.isArray(projectKeys) && projectKeys.length ? new Set(projectKeys.map((k) => String(k).toUpperCase())) : null;
  const re = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{0,9})-(\d+)(?![0-9])/g;
  for (let m = re.exec(branch || ''); m; m = re.exec(branch || '')) {
    const project = m[1].toUpperCase();
    if (known ? !known.has(project) : NOT_PROJECTS.has(project) || m[1] !== project) continue;
    return `${project}-${m[2]}`;
  }
  return null;
}

export function normaliseIssueKey(key) {
  if (key == null || key === '') return null;
  const k = String(key).trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{0,9}-\d+$/.test(k)) throw new Error(`Not a Jira issue key: ${key}`);
  return k;
}

export function defaultLabel(kind, env = process.env, gitUser = null) {
  if (env.AIRSPACE_LABEL) return env.AIRSPACE_LABEL;
  const who = env.AGENT_NAME || gitUser || os.userInfo().username;
  if (kind === 'agent') {
    const tool = detectAgent(env) || 'agent';
    return env.AGENT_NAME ? who : `${who}-${tool}`;
  }
  return who;
}

export function readSessions(gitDirPath) {
  const s = readJson(statePath(gitDirPath, 'session'), null);
  return s && typeof s.sessions === 'object' ? s : { version: 1, sessions: {} };
}

export function sessionFor(gitDirPath, branch) {
  return readSessions(gitDirPath).sessions[branch] ?? null;
}

/** Ids of every session ever started in this worktree (the hook never nudges about yourself). */
export function ownSessionIds(gitDirPath) {
  return Object.values(readSessions(gitDirPath).sessions).map((s) => s.id);
}

/**
 * Create or update the session for `branch`. Unknown fields are kept; `id` and
 * `startedAt` never change once set.
 */
export function upsertSession(gitDirPath, branch, patch = {}, { now = Date.now(), env = process.env, gitUser = null, projectKeys } = {}) {
  const all = readSessions(gitDirPath);
  const prev = all.sessions[branch];
  const kind = patch.kind ?? prev?.kind ?? detectKind(env);
  if (!KINDS.includes(kind)) throw new Error(`kind must be agent or human, got ${kind}`);
  let intent = patch.intent ?? prev?.intent ?? '';
  intent = String(intent).replace(/\s+/g, ' ').trim();
  if (intent.length > MAX_INTENT) intent = intent.slice(0, MAX_INTENT - 1) + '…';
  const next = {
    ...prev,
    id: prev?.id ?? crypto.randomUUID(),
    branch,
    kind,
    label: patch.label ?? prev?.label ?? defaultLabel(kind, env, gitUser),
    // An explicit --issue sticks; a key guessed from the branch is re-guessed (the site's
    // project keys may have arrived with the radar since).
    issueKey:
      patch.issueKey !== undefined ? patch.issueKey : prev?.issueKeyExplicit ? prev.issueKey : issueFromBranch(branch, { projectKeys }),
    issueKeyExplicit: patch.issueKey !== undefined ? true : (prev?.issueKeyExplicit ?? false),
    intent,
    remoteBranch: patch.remoteBranch ?? prev?.remoteBranch ?? null,
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
  };
  all.sessions[branch] = next;
  writeJson(statePath(gitDirPath, 'session'), all);
  return { session: next, created: !prev };
}

/**
 * The session as the server receives it (FR1). Metadata only: no source lines.
 * `dirty` = the working tree has uncommitted changes, so the hunks are not exactly
 * `headSha`; the server only treats clean syncs as "synced at headSha" (clearance).
 */
export function sessionPayload(session, { baseSha, headSha, dirty, baseBranch }) {
  return {
    id: session.id,
    kind: session.kind,
    label: session.label,
    issueKey: session.issueKey ?? null,
    intent: session.intent ?? '',
    branch: session.branch,
    // Only when a push went to a differently named remote branch (`git push origin HEAD:other`):
    // App 2's /clear asks with the remote name. Omitted otherwise (optional field, D33).
    ...(session.remoteBranch && session.remoteBranch !== session.branch ? { remoteBranch: session.remoteBranch } : {}),
    baseBranch,
    baseSha: baseSha ?? null,
    headSha: headSha ?? null,
    dirty: !!dirty,
    startedAt: session.startedAt,
  };
}
