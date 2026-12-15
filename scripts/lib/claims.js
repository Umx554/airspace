// Claim resolution from an issue's comment history (pure; tested).
//
// Rules:
//  - a `claim` footer adds the agent to the active set (once);
//  - a forced claim (`force: true`) clears everyone else first (takeover);
//  - `release` and `handoff` from the same agent remove it;
//  - when two agents race, the EARLIEST active claim comment wins; the loser
//    auto-releases (scripts/agent does that after re-reading the issue).

import { parseFooter } from './msg.js';

/**
 * comments: [{ body, createdAt, id?, author?: { login } | string }]
 * returns active claims, earliest first: [{ agent, login, createdAt, id, force }]
 */
export function activeClaims(comments) {
  const sorted = [...(comments || [])].sort((a, b) => {
    const t = String(a.createdAt).localeCompare(String(b.createdAt));
    return t !== 0 ? t : String(a.id ?? '').localeCompare(String(b.id ?? ''));
  });
  let active = [];
  for (const c of sorted) {
    const m = parseFooter(c.body);
    if (!m) continue;
    const login = typeof c.author === 'string' ? c.author : c.author?.login || null;
    if (m.type === 'claim') {
      if (m.force) active = [];
      if (!active.some((a) => a.agent === m.agent)) {
        active.push({ agent: m.agent, login, createdAt: c.createdAt, id: c.id ?? null, force: !!m.force });
      }
    } else if (m.type === 'release' || m.type === 'handoff') {
      active = active.filter((a) => a.agent !== m.agent);
    }
  }
  return active;
}

/** Decide whether `me` may claim. Returns { ok, reason, holders }. */
export function canClaim({ me, login, assignees = [], labels = [], comments = [], state = 'OPEN' }) {
  if (String(state).toUpperCase() === 'CLOSED') return { ok: false, reason: 'issue is closed', holders: [] };
  const active = activeClaims(comments);
  if (active.some((a) => a.agent === me)) return { ok: true, already: true, reason: 'already claimed by you', holders: active };
  const others = active.filter((a) => a.agent !== me);
  if (others.length) {
    return { ok: false, reason: `claimed by ${others.map((o) => `${o.agent} (@${o.login || '?'}, ${o.createdAt})`).join(', ')}`, holders: others };
  }
  const foreign = assignees.filter((a) => login && a.toLowerCase() !== login.toLowerCase());
  if (foreign.length) return { ok: false, reason: `assigned to ${foreign.map((a) => '@' + a).join(', ')}`, holders: [] };
  if (labels.includes('status:in-progress') && !assignees.length) {
    return { ok: false, reason: 'labelled status:in-progress but no claim found (someone may be working on it without the protocol)', holders: [] };
  }
  return { ok: true, reason: 'free', holders: [] };
}

/** After posting a claim: who won? */
export function claimWinner(comments) {
  const a = activeClaims(comments);
  return a.length ? a[0] : null;
}

/** Branch name `p<x>.<y>-<slug>` from an issue title like "P1.1 `diff.js` — parse …". */
export function branchName(title, number) {
  const m = String(title).match(/^([PG])(\d+(?:\.\d+)?)\s+(.*)$/);
  const prefix = m ? `${m[1].toLowerCase()}${m[2]}` : `issue-${number}`;
  const rest = (m ? m[3] : String(title))
    .toLowerCase()
    .replace(/[`'"]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter(Boolean)
    .slice(0, 5)
    .join('-');
  return rest ? `${prefix}-${rest}` : prefix;
}
