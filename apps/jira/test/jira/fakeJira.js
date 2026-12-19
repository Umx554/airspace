// fakeJira.js — tiny in-memory Jira Cloud REST v3 for unit tests. Records every call.

export function fakeJira({
  projectLead = 'lead-1',
  linkTypes = [
    { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
    { id: '10003', name: 'Relates', inward: 'relates to', outward: 'relates to' },
  ],
  transitions = [
    { id: '11', name: 'To Do', to: { statusCategory: { key: 'new' } } },
    { id: '31', name: 'Done', to: { statusCategory: { key: 'done' } } },
  ],
  users = {},
} = {}) {
  const calls = [];
  const issues = new Map(); // key → {key, fields:{labels, summary, description, reporter, components, assignee}, comments:[]}
  const links = new Map(); // id → {id, typeId, source, dest}
  const overrides = []; // [{match(method,path), respond()}] consumed in order
  let nextIssue = 100;
  let nextLink = 5000;

  const typeById = (id) => linkTypes.find((t) => String(t.id) === String(id));
  const typeByName = (n) => linkTypes.find((t) => t.name === n);

  function addIssue(key, fields = {}) {
    issues.set(key, { key, fields: { labels: [], components: [], ...fields }, comments: [] });
    return issues.get(key);
  }
  function addLink(typeName, source, dest) {
    const id = String(nextLink++);
    links.set(id, { id, typeId: typeByName(typeName).id, source, dest });
    return id;
  }
  function issueLinks(key) {
    const out = [];
    for (const l of links.values()) {
      const type = typeById(l.typeId);
      if (l.source === key) out.push({ id: l.id, type, outwardIssue: { key: l.dest } });
      if (l.dest === key) out.push({ id: l.id, type, inwardIssue: { key: l.source } });
    }
    return out;
  }

  const res = (status, body, headers) => ({
    status,
    ok: status >= 200 && status < 300,
    headers: headers ? { get: (h) => headers[h] } : undefined,
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return body;
    },
  });

  function route(method, path, body) {
    const [p, qs] = path.split('?');
    const q = new URLSearchParams(qs ?? '');
    let m;
    if (method === 'POST' && p === '/rest/api/3/issue') {
      const key = `${body.fields.project.key}-${nextIssue++}`;
      addIssue(key, { ...body.fields, reporter: { accountId: 'app' } });
      return res(201, { id: String(nextIssue), key });
    }
    if (method === 'POST' && p === '/rest/api/3/search/jql') {
      const want = [...body.jql.matchAll(/labels = "([^"]+)"/g)].map((x) => x[1]);
      const hits = [...issues.values()].filter((i) => want.every((l) => i.fields.labels.includes(l)));
      return res(200, { issues: hits.slice(0, body.maxResults ?? 50).map((i) => ({ id: '1', key: i.key })) });
    }
    if ((m = p.match(/^\/rest\/api\/3\/issue\/([^/]+)$/))) {
      const key = decodeURIComponent(m[1]);
      const issue = issues.get(key);
      if (!issue) return res(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
      if (method === 'GET') {
        const fields = { ...issue.fields, issuelinks: issueLinks(key) };
        const only = q.get('fields')?.split(',');
        return res(200, { key, fields: only ? Object.fromEntries(only.map((f) => [f, fields[f]])) : fields });
      }
      if (method === 'PUT') {
        for (const op of body.update?.labels ?? []) {
          if (op.add && !issue.fields.labels.includes(op.add)) issue.fields.labels.push(op.add);
          if (op.remove) issue.fields.labels = issue.fields.labels.filter((l) => l !== op.remove);
        }
        return res(204);
      }
    }
    if ((m = p.match(/^\/rest\/api\/3\/issue\/([^/]+)\/(assignee|comment|transitions)$/))) {
      const issue = issues.get(decodeURIComponent(m[1]));
      if (!issue) return res(404, { errorMessages: ['Issue does not exist'] });
      if (m[2] === 'assignee') {
        issue.fields.assignee = { accountId: body.accountId };
        return res(204);
      }
      if (m[2] === 'comment') {
        issue.comments.push(body.body);
        return res(201, { id: String(issue.comments.length) });
      }
      if (method === 'GET') return res(200, { transitions });
      issue.fields.status = transitions.find((t) => t.id === body.transition.id).name;
      return res(204);
    }
    if (method === 'POST' && p === '/rest/api/3/issueLink') {
      const type = body.type.id ? typeById(body.type.id) : typeByName(body.type.name);
      if (!issues.has(body.inwardIssue.key) || !issues.has(body.outwardIssue.key)) return res(404, { errorMessages: ['Issue not found'] });
      addLink(type.name, body.inwardIssue.key, body.outwardIssue.key);
      return res(201);
    }
    if ((m = p.match(/^\/rest\/api\/3\/issueLink\/([^/]+)$/)) && method === 'DELETE') {
      const id = decodeURIComponent(m[1]);
      if (!links.delete(id)) return res(404, { errorMessages: ['No issue link with id'] });
      return res(204);
    }
    if (method === 'GET' && p === '/rest/api/3/issueLinkType') return res(200, { issueLinkTypes: linkTypes });
    if ((m = p.match(/^\/rest\/api\/3\/project\/([^/]+)$/))) return res(200, { key: m[1], lead: projectLead ? { accountId: projectLead } : undefined });
    if ((m = p.match(/^\/rest\/api\/3\/component\/([^/]+)$/))) {
      const lead = { c1: 'comp-lead-1' }[decodeURIComponent(m[1])];
      return lead ? res(200, { id: m[1], lead: { accountId: lead } }) : res(404, { errorMessages: ['nope'] });
    }
    if (method === 'GET' && p === '/rest/api/3/user/search') {
      const id = users[q.get('query')];
      return res(200, id ? [{ accountId: id, active: true }] : []);
    }
    return res(500, { errorMessages: [`fake: no route ${method} ${p}`] });
  }

  async function requestJira(path, { method = 'GET', body } = {}) {
    const parsed = body ? JSON.parse(body) : undefined;
    calls.push({ method, path, body: parsed });
    const o = overrides.findIndex((x) => x.match(method, path));
    if (o >= 0) {
      const [x] = overrides.splice(o, 1);
      return x.respond(res);
    }
    return route(method, path, parsed);
  }

  const writes = () => calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/rest/api/3/search'));
  return { requestJira, calls, issues, links, addIssue, addLink, issueLinks, overrides, writes, reset: () => (calls.length = 0) };
}
