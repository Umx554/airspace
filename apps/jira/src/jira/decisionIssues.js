// decisionIssues.js — mirror engine decisions as Jira issues (P3.4, ARCHITECTURE §5).
//
// One Jira issue per decision (label `airspace-decision` + `airspace-id-<decisionId>`), linked
// "Relates" to every work issue involved, assigned to the routed owner. Lifecycle events from
// the engine update that same issue; issues are never duplicated and never deleted.
//
// Owner routing order (first that yields an accountId wins):
//   1. decision.owner (accountId set by the engine, e.g. the human's lead, or by the UI)
//   2. CODEOWNERS for decision.path (last matching rule); owners given as Jira accountIds
//      (`accountid:<id>` or a bare Jira accountId) or emails (resolved via user search) only;
//      GitHub @handles/@teams cannot be mapped and are skipped
//   3. component lead of the work issues' components (`componentLeads[name]`, else the Jira
//      component's lead)
//   4. reporter of the work issue (human session's issue first, then a, then b)
//   none → the issue is created unassigned.
//
// Privacy (D5): descriptions carry metadata only (intents, labels, branches, path, line ranges),
// never source lines.

import { jiraClient, enc } from './http.js';
import { parseCodeowners, ownersFor } from './codeowners.js';

export const DECISION_LABEL = 'airspace-decision';
export const STALE_LABEL = 'airspace-stale';
export const idLabel = (decisionId) => `airspace-id-${decisionId}`;

const CHOICE_TEXT = {
  A_FIRST: (a) => `A first: ${a} merges first`,
  B_FIRST: (a, b) => `B first: ${b} merges first`,
  BOTH: () => 'Both, coordinate: both changes are kept, the sessions coordinate',
  DROP_A: (a) => `Drop one: ${a} is dropped`,
  DROP_B: (a, b) => `Drop one: ${b} is dropped`,
};

// ---------- ADF helpers ----------
const text = (t, marks) => (marks ? { type: 'text', text: String(t), marks } : { type: 'text', text: String(t) });
const strong = (t) => text(t, [{ type: 'strong' }]);
const para = (...content) => ({ type: 'paragraph', content });
const heading = (t, level = 3) => ({ type: 'heading', attrs: { level }, content: [text(t)] });
const bullets = (items) => ({
  type: 'bulletList',
  content: items.map((it) => ({ type: 'listItem', content: [para(...(Array.isArray(it) ? it : [text(it)]))] })),
});
const doc = (...content) => ({ type: 'doc', version: 1, content });
export const adfText = (t) => doc(para(text(t)));

// ---------- description ----------
function members(d) {
  return d.reason === 'cycle' && Array.isArray(d.members) && d.members.length ? d.members : [d.a, d.b];
}

function sessionName(s, id) {
  return s?.issueKey ?? s?.label ?? id;
}

function regionsOf(session, path) {
  const out = [];
  for (const h of session?.hunks ?? []) {
    if (h.path !== path && h.oldPath !== path) continue;
    const start = Number(h.oldStart) || 0;
    const len = Number(h.oldLen) || 0;
    out.push(len > 0 ? `lines ${start}–${start + len - 1}` : `insertion after line ${start}`);
  }
  return [...new Set(out)];
}

/** Summary line, e.g. "Airspace decision: src/a.js — AIR-2 vs AIR-3". */
export function decisionSummary(d, sessionsById = {}) {
  const names = members(d).map((id) => sessionName(sessionsById[id], id));
  const what = d.reason === 'cycle' ? 'merge-order cycle' : d.path;
  return `Airspace decision: ${what} — ${names.join(' vs ')}`.slice(0, 254);
}

/** ADF description: both intents, regions (metadata only), the choices and why. */
export function decisionDescription(d, sessionsById = {}) {
  const ids = members(d);
  const content = [];
  const side = (i) => (d.reason === 'cycle' ? `Session ${i + 1}` : i === 0 ? 'Session A' : 'Session B');
  content.push(heading('Why a decision is needed'));
  content.push(
    para(
      text(
        d.reason === 'cycle'
          ? `The merge plan has a cycle between ${ids.map((id) => sessionName(sessionsById[id], id)).join(', ')}: no merge order satisfies every overlap.`
          : `HIGH overlap: both sessions changed the same base lines of ${d.path}, with different intents.`,
      ),
    ),
  );
  ids.forEach((id, i) => {
    const s = sessionsById[id] ?? {};
    content.push(heading(`${side(i)}: ${sessionName(s, id)}`));
    const items = [
      [strong('Intent: '), text(s.intent || '(not given)')],
      [strong('Who: '), text(`${s.kind ?? 'unknown'}${s.label ? ` (${s.label})` : ''}`)],
    ];
    if (s.branch) items.push([strong('Branch: '), text(s.branch)]);
    if (s.issueKey) items.push([strong('Work issue: '), text(s.issueKey)]);
    if (d.reason !== 'cycle') {
      const r = regionsOf(s, d.path);
      items.push([strong('Region: '), text(`${d.path}${r.length ? ` (${r.join(', ')})` : ''}`)]);
    }
    content.push(bullets(items));
  });
  const [na, nb] = [d.a, d.b].map((id) => sessionName(sessionsById[id], id));
  content.push(heading('Choices'));
  content.push(
    bullets([
      `A first: ${na} merges first, ${nb} rebases`,
      `B first: ${nb} merges first, ${na} rebases`,
      'Both, coordinate: keep both and add a note on how',
      'Drop one: one of the sessions abandons this change',
    ]),
  );
  content.push(para(text(`Decide in the Airspace panel. Decision id ${d.id}.`)));
  return doc(...content);
}

export function choiceText(d, sessionsById = {}) {
  const [na, nb] = [d.a, d.b].map((id) => sessionName(sessionsById[id], id));
  const f = CHOICE_TEXT[d.choice];
  return f ? f(na, nb) : String(d.choice ?? 'unknown');
}

// ---------- owner tokens ----------
const ACCOUNT_ID_RE = /^(?:[0-9a-f]{24}|\d+:[0-9a-f-]{36})$/i;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Sync decisions to Jira issues.
 * @param {object} p
 * @param {Function} p.requestJira  (path, {method, headers, body}) → Promise<{status, ok, json()}>
 * @param {object[]} p.decisions    engine decisions (analyse().decisions)
 * @param {object} p.sessionsById   { [id]: {issueKey, intent, label, kind, branch, hunks?} }
 * @param {object[]} [p.events]     engine events [{type, decisionId}] plus 'decided' from the UI
 * @param {string} p.projectKey
 * @param {object} [p.existing]     { [decisionId]: issueKey } stored mapping
 * @param {string} [p.issueTypeName='Task']
 * @param {string|null} [p.codeowners] CODEOWNERS text
 * @param {object} [p.componentLeads] { [componentName]: accountId }
 * @param {Function} [p.sleep] injectable sleep for 429 back-off
 * @returns {Promise<{issueKeyByDecisionId:object, actions:object[]}>}
 */
export async function syncDecisionIssues({
  requestJira,
  decisions = [],
  sessionsById = {},
  events = [],
  projectKey,
  existing = {},
  issueTypeName = 'Task',
  codeowners = null,
  componentLeads = {},
  sleep,
  maxRetries,
} = {}) {
  if (!projectKey) throw new Error('syncDecisionIssues: projectKey required');
  const call = jiraClient(requestJira, { sleep, maxRetries });
  const keys = { ...existing };
  const actions = [];
  const byId = new Map(decisions.map((d) => [d.id, d]));
  const evIds = new Set(events.map((e) => e.decisionId));
  const rules = codeowners ? parseCodeowners(codeowners) : [];
  const issueCache = new Map();
  const componentCache = new Map();
  const emailCache = new Map();
  let projectLead;

  const getIssue = async (key) => {
    if (!issueCache.has(key)) {
      const { status, data } = await call('GET', `/rest/api/3/issue/${enc(key)}?fields=reporter,components,issuelinks`, undefined, { allow: [404] });
      issueCache.set(key, status === 404 ? null : data);
    }
    return issueCache.get(key);
  };

  const resolveOwnerToken = async (tok) => {
    const t = tok.replace(/^accountid:/i, '');
    if (t !== tok || ACCOUNT_ID_RE.test(t)) return t;
    if (!EMAIL_RE.test(tok)) return null; // @handle / @org/team: no mapping to Jira
    if (!emailCache.has(tok)) {
      const { data } = await call('GET', `/rest/api/3/user/search?query=${enc(tok)}`, undefined, { allow: [400, 403, 404] });
      const u = Array.isArray(data) ? data.find((x) => x?.accountId && x.active !== false) : null;
      emailCache.set(tok, u?.accountId ?? null);
    }
    return emailCache.get(tok);
  };

  const workKeys = (d) => {
    const ss = members(d).map((id) => sessionsById[id]).filter(Boolean);
    const ordered = [...ss.filter((s) => s.kind === 'human'), ...ss.filter((s) => s.kind !== 'human')];
    return [...new Set(ordered.map((s) => s.issueKey).filter(Boolean))];
  };

  /** Owner routing; returns {accountId, source} or null. */
  const routeOwner = async (d) => {
    if (d.owner) return { accountId: d.owner, source: 'decision' };
    if (d.reason !== 'cycle') {
      for (const tok of ownersFor(rules, d.path)) {
        const id = await resolveOwnerToken(tok);
        if (id) return { accountId: id, source: 'codeowners' };
      }
    }
    const issues = [];
    for (const k of workKeys(d)) {
      const issue = await getIssue(k);
      if (issue) issues.push(issue);
    }
    for (const issue of issues) {
      for (const c of issue.fields?.components ?? []) {
        let lead = componentLeads?.[c.name];
        if (!lead && c.id != null) {
          if (!componentCache.has(c.id)) {
            const { data } = await call('GET', `/rest/api/3/component/${enc(c.id)}`, undefined, { allow: [403, 404] });
            componentCache.set(c.id, data?.lead?.accountId ?? null);
          }
          lead = componentCache.get(c.id);
        }
        if (lead) return { accountId: lead, source: 'component' };
      }
    }
    for (const issue of issues) {
      const r = issue.fields?.reporter?.accountId;
      if (r) return { accountId: r, source: 'reporter' };
    }
    return null;
  };

  const assign = async (d, key, accountId, source) => {
    const { status } = await call('PUT', `/rest/api/3/issue/${enc(key)}/assignee`, { accountId }, { allow: [400, 403, 404] });
    const ok = status < 300;
    actions.push({ type: ok ? 'assign' : 'assign-failed', decisionId: d.id, issueKey: key, accountId, source, ...(ok ? {} : { status }) });
    return ok;
  };

  const comment = async (d, key, body, kind) => {
    await call('POST', `/rest/api/3/issue/${enc(key)}/comment`, { body: adfText(body) });
    actions.push({ type: 'comment', decisionId: d.id, issueKey: key, kind });
  };

  const searchKey = async (d) => {
    const jql = `project = "${projectKey}" AND labels = "${DECISION_LABEL}" AND labels = "${idLabel(d.id)}" ORDER BY created ASC`;
    const { data } = await call('POST', '/rest/api/3/search/jql', { jql, fields: ['summary'], maxResults: 1 });
    const hit = data?.issues?.[0];
    return hit ? (hit.key ?? hit.id) : null;
  };

  const linkRelates = async (d, key, { check }) => {
    let have = new Set();
    if (check) {
      const self = await getIssue(key);
      for (const l of self?.fields?.issuelinks ?? []) {
        if (l.type?.name !== 'Relates') continue;
        const other = l.outwardIssue?.key ?? l.inwardIssue?.key;
        if (other) have.add(other);
      }
    }
    for (const wk of workKeys(d)) {
      if (wk === key || have.has(wk)) continue;
      const { status } = await call(
        'POST',
        '/rest/api/3/issueLink',
        { type: { name: 'Relates' }, inwardIssue: { key }, outwardIssue: { key: wk } },
        { allow: [404] }, // work issue deleted or not visible to the app: skip, keep going
      );
      have.add(wk);
      actions.push({ type: status === 404 ? 'link-failed' : 'link', decisionId: d.id, issueKey: key, workIssueKey: wk });
    }
  };

  // 1) Make sure every live decision has exactly one issue.
  for (const d of [...decisions].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))) {
    if (keys[d.id]) continue;
    if (d.state === 'CLOSED' && !evIds.has(d.id)) continue;
    const found = await searchKey(d);
    if (found) {
      keys[d.id] = found;
      actions.push({ type: 'recover', decisionId: d.id, issueKey: found });
      if (d.state !== 'CLOSED') await linkRelates(d, found, { check: true });
      continue;
    }
    if (d.state === 'CLOSED') continue; // never create an issue only to close it
    const fields = {
      project: { key: projectKey },
      issuetype: { name: issueTypeName },
      summary: decisionSummary(d, sessionsById),
      description: decisionDescription(d, sessionsById),
      labels: [DECISION_LABEL, idLabel(d.id), ...(d.state === 'STALE' ? [STALE_LABEL] : [])],
    };
    const { data } = await call('POST', '/rest/api/3/issue', { fields });
    const key = data?.key;
    if (!key) throw new Error(`syncDecisionIssues: Jira did not return a key for decision ${d.id}`);
    keys[d.id] = key;
    actions.push({ type: 'create', decisionId: d.id, issueKey: key });
    await linkRelates(d, key, { check: false });
    const owner = await routeOwner(d);
    if (owner) await assign(d, key, owner.accountId, owner.source);
  }

  // 2) Lifecycle events, in order, on the same issue.
  const staleDone = new Set();
  for (const e of events) {
    const d = byId.get(e.decisionId);
    const key = keys[e.decisionId];
    if (!d || !key) continue;
    if (e.type === 'stale' || e.type === 'reask') {
      if (staleDone.has(d.id)) continue;
      staleDone.add(d.id);
      await comment(d, key, 'Airspace: a pinned region changed after this was decided, please re-decide.', 'stale');
      await call('PUT', `/rest/api/3/issue/${enc(key)}`, { update: { labels: [{ add: STALE_LABEL }] } });
      actions.push({ type: 'label', decisionId: d.id, issueKey: key, add: STALE_LABEL });
    } else if (e.type === 'escalate') {
      await comment(d, key, 'Airspace: this decision went stale again within the hour; escalated to the project lead.', 'escalate');
      if (projectLead === undefined) {
        const { data } = await call('GET', `/rest/api/3/project/${enc(projectKey)}`);
        projectLead = data?.lead?.accountId ?? null;
      }
      if (projectLead) await assign(d, key, projectLead, 'project-lead');
    } else if (e.type === 'decided') {
      const note = d.note ? ` Note: ${d.note}` : '';
      await comment(d, key, `Airspace: decided — ${choiceText(d, sessionsById)}.${note}`, 'decided');
      await call('PUT', `/rest/api/3/issue/${enc(key)}`, { update: { labels: [{ remove: STALE_LABEL }] } });
    } else if (e.type === 'closed') {
      const { data } = await call('GET', `/rest/api/3/issue/${enc(key)}/transitions`);
      const t = (data?.transitions ?? []).find((x) => x?.to?.statusCategory?.key === 'done');
      if (!t) {
        actions.push({ type: 'transition-skipped', decisionId: d.id, issueKey: key });
        continue;
      }
      await call('POST', `/rest/api/3/issue/${enc(key)}/transitions`, { transition: { id: t.id } });
      actions.push({ type: 'transition', decisionId: d.id, issueKey: key, transitionId: t.id });
    }
  }

  return { issueKeyByDecisionId: keys, actions };
}
