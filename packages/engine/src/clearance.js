// clearance.js — merge verdict for (session, headSha) (ARCHITECTURE §7). Pure and deterministic.

import { isDone } from './decisions.js';
import { mustMergeFirst } from './mergeplan.js';

const BLOCKING_STATES = new Set(['OPEN', 'STALE']);
const byStr = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

function involves(d, id) {
  return d.a === id || d.b === id || (Array.isArray(d.members) && d.members.includes(id));
}

/**
 * clearance({session, headSha, decisions, plan, sessionsById, policy}) →
 *   { verdict:'CLEARED'|'BLOCKED'|'UNKNOWN', allowed:boolean, reasons:[{code,message,ref?}], headSha }
 * Reasons are collected in order RESYNC, DECISION (by decision id), ORDER (by session id).
 * `allowed` is the merge-check answer: true for CLEARED, false for BLOCKED, and for UNKNOWN it
 * follows policy.unknown ('ALLOW' default, or 'BLOCK').
 */
export function clearance({ session, headSha, decisions = [], plan, sessionsById = {}, policy = {} } = {}) {
  if (!session) {
    const allowed = policy.unknown !== 'BLOCK';
    return {
      verdict: 'UNKNOWN',
      allowed,
      reasons: [
        {
          code: 'NO_SESSION',
          message: `No Airspace session for this branch; merge ${allowed ? 'allowed' : 'blocked'} by policy.`,
        },
      ],
      headSha,
    };
  }

  const reasons = [];

  if (session.lastSyncSha == null || session.lastSyncSha !== headSha) {
    reasons.push({
      code: 'RESYNC',
      message: `Re-sync needed: last synced ${session.lastSyncSha ?? 'nothing'}, head is ${headSha}.`,
      ref: headSha,
    });
  }

  const open = decisions
    .filter((d) => BLOCKING_STATES.has(d.state) && involves(d, session.id))
    .sort((x, y) => byStr(x.id, y.id));
  for (const d of open) {
    reasons.push({
      code: 'DECISION',
      message: `Decision ${d.id} on ${d.path} is ${d.state}; it must be decided before merging.`,
      ref: d.id,
    });
  }

  const overrides = new Set(session.overrides ?? []);
  const preds = plan ? mustMergeFirst(plan, session.id) : [];
  for (const p of preds) {
    if (overrides.has(p) || isDone(sessionsById[p])) continue;
    const other = sessionsById[p];
    const label = other?.issueKey ? `${p} (${other.issueKey})` : p;
    reasons.push({ code: 'ORDER', message: `Merge plan: ${label} must merge first.`, ref: p });
  }

  const verdict = reasons.length ? 'BLOCKED' : 'CLEARED';
  return { verdict, allowed: verdict === 'CLEARED', reasons, headSha };
}
