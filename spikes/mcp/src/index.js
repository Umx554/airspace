import api, { route } from '@forge/api';

// Log everything the runtime hands us so `forge logs` reveals the shape.
function dump(tag, args) {
  try {
    console.log(`[${tag}] argc=${args.length}`);
    args.forEach((a, i) => {
      console.log(`[${tag}] arg${i} keys=${a && typeof a === 'object' ? Object.keys(a).join(',') : typeof a}`);
      console.log(`[${tag}] arg${i}=${JSON.stringify(a)}`);
    });
  } catch (e) {
    console.log(`[${tag}] dump failed: ${e}`);
  }
}

export async function echo(payload, context, ...rest) {
  dump('echo', [payload, context, ...rest]);
  return {
    ok: true,
    echoed: payload?.message ?? null,
    payloadKeys: payload ? Object.keys(payload) : [],
    payloadContext: payload?.context ?? null,
    secondArg: context ?? null,
    at: new Date().toISOString(),
  };
}

export async function comment(payload, context, ...rest) {
  dump('comment', [payload, context, ...rest]);
  const issueKey = payload?.issueKey;
  const text = payload?.text;
  if (!issueKey || !text) return { ok: false, error: 'issueKey and text are required' };
  const body = {
    body: {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: `[airspace-spike] ${text}` }] }],
    },
  };
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const out = await res.text();
  console.log(`[comment] status=${res.status} body=${out.slice(0, 500)}`);
  if (!res.ok) return { ok: false, status: res.status, error: out.slice(0, 500) };
  const j = JSON.parse(out);
  return { ok: true, issueKey, commentId: j.id, self: j.self };
}
