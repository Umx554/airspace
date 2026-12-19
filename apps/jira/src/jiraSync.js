// jiraSync.js — mirror decisions and the merge plan into Jira (P3.4/P3.5 modules in ./jira/).
//
// Called after every analysis. Failures never fail the request that caused them: the decision
// rows keep jira_key NULL (or the plan hash stays old) and the scheduled trigger retries.

import { planHash } from './analysis.js';

let loaded;

/** The Jira adapters, or null while they are not available (guarded so the core runs alone). */
export async function loadJiraModules() {
  if (loaded !== undefined) return loaded;
  try {
    const [di, bl] = await Promise.all([import('./jira/decisionIssues.js'), import('./jira/blocksLinks.js')]);
    loaded = { syncDecisionIssues: di.syncDecisionIssues, syncBlocksLinks: bl.syncBlocksLinks };
  } catch (e) {
    console.warn('jira adapters unavailable', e?.code ?? e?.message);
    loaded = null;
  }
  return loaded;
}

/** Jira project for a repo's decision issues: repo setting → AIRSPACE_PROJECT → sessions' keys → AIR. */
export function projectKeyFor(repo, sessions, env = process.env) {
  if (repo?.projectKey) return repo.projectKey;
  if (env.AIRSPACE_PROJECT) return env.AIRSPACE_PROJECT;
  for (const s of sessions ?? []) {
    const m = /^([A-Z][A-Z0-9_]+)-\d+$/.exec(s.issueKey ?? '');
    if (m) return m[1];
  }
  return 'AIR';
}

/**
 * @param {object} o
 * @param {object|null} o.mods loadJiraModules() result
 * @param {Function} o.requestJira
 * @param {object} o.store
 * @param {string} o.repoId
 * @param {object} o.result runAnalysis() result
 * @param {string} o.projectKey
 * @param {number} o.now
 * @param {boolean} [o.force] sync even without events (scheduled retries)
 * @returns {Promise<{issues:'skipped'|'synced'|'error'|'none', links:'skipped'|'synced'|'error'|'none', errors:string[]}>}
 */
export async function syncJira({ mods, requestJira, store, repoId, result, projectKey, codeowners = null, now, force = false }) {
  const out = { issues: 'none', links: 'none', keysChanged: 0, errors: [] };
  if (!mods) return { issues: 'skipped', links: 'skipped', keysChanged: 0, errors: [] };
  const { decisions, events, plan, sessionsById } = result;

  const missingKey = decisions.some((d) => !d.jiraKey && d.state !== 'CLOSED');
  if (events.length || missingKey || force) {
    try {
      const existing = Object.fromEntries(decisions.filter((d) => d.jiraKey).map((d) => [d.id, d.jiraKey]));
      const res = await mods.syncDecisionIssues({
        requestJira,
        decisions,
        sessionsById,
        events,
        projectKey,
        existing,
        codeowners,
      });
      const keys = {};
      for (const [id, key] of Object.entries(res?.issueKeyByDecisionId ?? {})) {
        if (key && existing[id] !== key) keys[id] = key;
      }
      await store.setJiraKeys(keys);
      for (const d of decisions) if (keys[d.id]) d.jiraKey = keys[d.id];
      out.keysChanged = Object.keys(keys).length;
      out.issues = 'synced';
    } catch (e) {
      out.issues = 'error';
      out.errors.push(`issues: ${e?.message ?? e}`);
    }
  }

  try {
    // Links connect work issues, so a session's issue key changing must also re-sync them.
    const hash = planHash({ order: (plan?.order ?? []).map((id) => `${id}=${sessionsById[id]?.issueKey ?? ''}`), edges: plan?.edges });
    const prev = await store.getLinks(repoId);
    if (prev.planHash !== hash || force) {
      const res = await mods.syncBlocksLinks({ requestJira, plan, sessionsById, existingLinks: prev.links ?? [] });
      await store.saveLinks(repoId, res?.links ?? null, hash, now);
      out.links = 'synced';
    }
  } catch (e) {
    out.links = 'error';
    out.errors.push(`links: ${e?.message ?? e}`);
  }
  if (out.errors.length) console.warn('jira sync failed', repoId, out.errors.join('; ').slice(0, 300));
  return out;
}

/** Tests: forget the cached module lookup. */
export function _setJiraModules(m) {
  loaded = m;
}
