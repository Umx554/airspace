// blocksLinks.js — materialise the merge plan as Jira "Blocks" links (P3.5, ARCHITECTURE §6).
//
// Plan edge from→to (from merges first) ⇒ from's work issue "blocks" to's work issue.
// Only links Airspace created are ever removed; they are tracked by the caller as
// `existingLinks: [{id, outward, inward}]` where `outward` blocks `inward`. Human-made links are
// never touched; if a human already made the same link, Airspace does not add or adopt it.
//
// Direction on the wire: Jira's POST /issueLink makes `inwardIssue` the link *source*, which is
// shown with the type's outward text ("blocks"). So "X blocks Y" is
// {inwardIssue: X, outwardIssue: Y}, and on X's issuelinks it appears as {outwardIssue: Y}.

import { jiraClient, enc } from './http.js';

export const BLOCKS = 'Blocks';

const pairKey = (outward, inward) => `${outward}\0${inward}`;

/** Desired [{outward, inward}] from a plan; skips missing issue keys and same-issue edges. */
export function desiredBlocks(plan, sessionsById = {}) {
  const seen = new Map();
  for (const e of plan?.edges ?? []) {
    const outward = sessionsById[e.from]?.issueKey;
    const inward = sessionsById[e.to]?.issueKey;
    if (!outward || !inward || outward === inward) continue;
    const k = pairKey(outward, inward);
    if (!seen.has(k)) seen.set(k, { outward, inward });
  }
  return [...seen.values()].sort((x, y) => (pairKey(x.outward, x.inward) < pairKey(y.outward, y.inward) ? -1 : 1));
}

/**
 * Sync "Blocks" links with the merge plan.
 * @param {object} p
 * @param {Function} p.requestJira
 * @param {{edges:{from:string,to:string}[]}} p.plan
 * @param {object} p.sessionsById { [id]: {issueKey} }
 * @param {{id:string, outward:string, inward:string}[]} [p.existingLinks] Airspace-managed links
 * @returns {Promise<{created:object[], removed:object[], links:object[]}>}
 *   `links` is the new Airspace-managed list to store for the next run.
 */
export async function syncBlocksLinks({ requestJira, plan, sessionsById = {}, existingLinks = [], sleep, maxRetries } = {}) {
  const call = jiraClient(requestJira, { sleep, maxRetries });
  const desired = desiredBlocks(plan, sessionsById);
  const want = new Set(desired.map((l) => pairKey(l.outward, l.inward)));

  const keep = new Map();
  const stale = [];
  for (const l of existingLinks) {
    const k = pairKey(l.outward, l.inward);
    if (want.has(k) && !keep.has(k)) keep.set(k, l);
    else stale.push(l);
  }

  const removed = [];
  for (const l of stale) {
    await call('DELETE', `/rest/api/3/issueLink/${enc(l.id)}`, undefined, { allow: [404] });
    removed.push(l);
  }

  const created = [];
  let typeId;
  for (const l of desired) {
    if (keep.has(pairKey(l.outward, l.inward))) continue;
    if (typeId === undefined) {
      const { data } = await call('GET', '/rest/api/3/issueLinkType');
      const t = (data?.issueLinkTypes ?? []).find((x) => x.name === BLOCKS);
      if (!t) throw new Error('syncBlocksLinks: Jira has no "Blocks" issue link type');
      typeId = String(t.id);
    }
    const linkOf = async () => {
      const { status, data } = await call('GET', `/rest/api/3/issue/${enc(l.outward)}?fields=issuelinks`, undefined, { allow: [404] });
      if (status === 404) return { missing: true };
      const hit = (data?.fields?.issuelinks ?? []).find(
        (x) => String(x.type?.id) === typeId && x.outwardIssue?.key === l.inward,
      );
      return { hit };
    };
    const before = await linkOf();
    if (before.missing || before.hit) continue; // issue gone, or a human already linked them
    const { status } = await call(
      'POST',
      '/rest/api/3/issueLink',
      { type: { id: typeId }, inwardIssue: { key: l.outward }, outwardIssue: { key: l.inward } },
      { allow: [404] },
    );
    if (status === 404) continue; // the other issue is gone or not visible
    const after = await linkOf();
    const link = { id: after.hit?.id != null ? String(after.hit.id) : null, outward: l.outward, inward: l.inward };
    if (link.id == null) throw new Error(`syncBlocksLinks: created link ${l.outward} blocks ${l.inward} but could not read its id`);
    keep.set(pairKey(l.outward, l.inward), link);
    created.push(link);
  }

  const links = [...keep.values()].sort((x, y) => (pairKey(x.outward, x.inward) < pairKey(y.outward, y.inward) ? -1 : 1));
  return { created, removed, links };
}
