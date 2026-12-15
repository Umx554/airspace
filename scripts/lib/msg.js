// Agent message format: every post made by scripts/agent is
//
//   [agent:<name>] <text…>
//
//   <!-- agent-msg v1 {"agent":"<name>","type":"<type>","issue":N,"ts":"<iso>", …} -->
//
// The footer is invisible in the GitHub UI and machine-readable for other agents.
// '>' and '--' are escaped inside the JSON so the HTML comment can never end early.

export const MSG_TYPES = [
  'claim', 'update', 'block', 'unblock', 'review', 'release', 'handoff', 'broadcast', 'msg',
  // posted by workflows:
  'stale', 'merged', 'gate', 'needs-owner', 'ci-failed', 'activity-log',
];

const FOOTER_RE = /<!--\s*agent-msg\s+v1\s+(\{[^>]*\})\s*-->/g;
const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function sanitizeAgentName(name) {
  const s = String(name || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64);
  return s || 'agent';
}

export function isValidAgentName(name) {
  return AGENT_RE.test(name);
}

export function formatFooter(meta) {
  const json = JSON.stringify(meta).replace(/--/g, '-\\u002d').replace(/>/g, '\\u003e');
  return `<!-- agent-msg v1 ${json} -->`;
}

/** Return the LAST footer's metadata in body (quoted replies may contain older ones), or null. */
export function parseFooter(body) {
  if (!body) return null;
  let last = null;
  for (const m of String(body).matchAll(FOOTER_RE)) {
    try {
      const v = JSON.parse(m[1]);
      if (v && typeof v === 'object' && typeof v.agent === 'string' && typeof v.type === 'string') last = v;
    } catch {
      /* ignore malformed footer */
    }
  }
  return last;
}

export function stripFooter(body) {
  return String(body || '').replace(FOOTER_RE, '').trimEnd();
}

/** Build a post body. meta: { type, issue?, to?, ...extra }. */
export function formatPost(agent, text, meta = {}, now = new Date()) {
  const footer = formatFooter({ agent, ...meta, ts: meta.ts || now.toISOString() });
  return `[agent:${agent}] ${String(text).trim()}\n\n${footer}`;
}

/** One-line human summary of a post (no prefix, no footer, whitespace collapsed). */
export function summarize(body, max = 140) {
  const s = stripFooter(body)
    .replace(/^\[agent:[^\]]+\]\s*/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** Agent prefix from the visible text, for human-written or legacy posts. */
export function agentFromPrefix(body) {
  const m = String(body || '').match(/^\[agent:([^\]]+)\]/);
  return m ? m[1] : null;
}

/** Is this post addressed to me (by agent name or GitHub login)? */
export function isAddressedTo(body, meta, me, ghUser) {
  const text = stripFooter(body);
  const targets = [];
  if (meta && meta.to) targets.push(...[].concat(meta.to));
  for (const t of targets) {
    const v = String(t).replace(/^@/, '').replace(/^agent:/, '');
    if (v && (v === me || (ghUser && v.toLowerCase() === ghUser.toLowerCase()))) return true;
  }
  if (me && text.includes(`@agent:${me}`)) return true;
  if (ghUser) {
    const re = new RegExp(`(^|[^A-Za-z0-9-])@${ghUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9-])`, 'i');
    if (re.test(text)) return true;
  }
  return false;
}
