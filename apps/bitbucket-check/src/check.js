// check.js — Airspace App 2: the Bitbucket custom merge check (ARCHITECTURE §7, D21, D41, D60–D62).
//
// Flow for one merge-check run:
//   event {workspace.uuid, repository.uuid, pullrequest.id, trigger.type}
//   → GET the pull request (source branch, abbreviated head hash, target branch, repo name)
//   → GET the commit to expand the abbreviated hash to the full 40-char SHA
//   → POST {repo, branch, headSha, target, fork?} to App 1's /clear with `Authorization: Bearer <secret>`
//     (fork: the source branch is in another repo, so App 1 matches the session by commit only, #74)
//   → map {verdict, allowed, reasons:[{code, message, …}]} to {success, message}
//
// Everything platform-specific (Bitbucket API, outbound fetch, env, logging) is injected, so the
// whole flow is tested without Forge. src/index.js wires in @forge/api.
//
// Forge variables (forge variables set [--encrypt] -e <env> NAME value; redeploy to apply):
//   CLEARANCE_URL         App 1 web trigger URL. "/clear" is appended unless the URL already ends with it.
//   CLEARANCE_SECRET      App 1's CLEAR_SECRET, sent as a bearer token (set with --encrypt).
//   UNKNOWN_POLICY        allow | block — what a branch with no Airspace session (NO_SESSION) turns into.
//                         Unset: follow App 1's `allowed` (its own UNKNOWN_POLICY), else allow.
//   ERROR_POLICY          allow (default) | block — what happens when Airspace can't answer
//                         (unconfigured, timeout, network error, HTTP error, bad response). D61.
//   CLEARANCE_TIMEOUT_MS  timeout for the /clear call, default 10000.
//   JIRA_BASE_URL         optional, e.g. https://your-site.atlassian.net — decision keys become links.

export const MAX_MESSAGE = 500; // the docs give no limit; keep the PR checks panel readable
const VERDICTS = new Set(['CLEARED', 'BLOCKED', 'UNKNOWN']);
const policyOf = (v, fallback) => {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'block' || s === 'allow' ? s : fallback;
};

/** Read the Forge variables into a config object. Never logs or returns the secret elsewhere. */
export function configFrom(env = {}) {
  let url = String(env.CLEARANCE_URL ?? '').trim();
  if (url) url = url.replace(/\/+$/, '').replace(/(\/clear)?$/, '/clear');
  const timeout = Number(env.CLEARANCE_TIMEOUT_MS);
  return {
    url,
    secret: String(env.CLEARANCE_SECRET ?? '').trim(),
    unknownPolicy: policyOf(env.UNKNOWN_POLICY, null), // null = follow App 1's `allowed`
    errorPolicy: policyOf(env.ERROR_POLICY, 'allow'),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 10000,
    jiraBaseUrl: String(env.JIRA_BASE_URL ?? '').trim().replace(/\/+$/, ''),
  };
}

/**
 * The Bitbucket repo as App 1 knows it: `workspace/repo`, lowercase (D41/D62). The CLI derives
 * `bitbucket.org/<workspace>/<repo>` from the clone URL; App 1 matches `workspace/repo` as a suffix.
 * Prefer the slug path of the repo's web link (full_name can carry a display name).
 */
export function repoNameOf(repository) {
  const href = repository?.links?.html?.href;
  if (typeof href === 'string') {
    const m = /^https?:\/\/[^/]+\/([^/]+\/[^/?#]+)/.exec(href);
    if (m) return m[1].toLowerCase();
  }
  const full = repository?.full_name;
  return typeof full === 'string' && full.includes('/') ? full.toLowerCase() : null;
}

/**
 * Everything the clearance request needs, read from Bitbucket.
 * @param {(path:string) => Promise<object>} bbGet  GET a Bitbucket API path, resolves JSON or throws
 * @param {(strings:TemplateStringsArray, ...v:any[]) => any} route  @forge/api `route` (encodes values)
 */
export async function readPullRequest(event, { bbGet, route }) {
  const ws = event?.workspace?.uuid;
  const repo = event?.repository?.uuid;
  const id = event?.pullrequest?.id;
  if (!ws || !repo || id == null) throw new Error('merge-check event lacks workspace/repository/pullrequest');

  const pr = await bbGet(route`/2.0/repositories/${ws}/${repo}/pullrequests/${id}`);
  const branch = pr?.source?.branch?.name;
  const shortSha = pr?.source?.commit?.hash;
  const target = pr?.destination?.branch?.name;
  if (!branch || !shortSha || !target) throw new Error('pull request lacks source branch, commit or target');
  const repoName = repoNameOf(pr?.destination?.repository);
  if (!repoName) throw new Error('pull request lacks the repository name');

  // A fork PR's source branch lives in another repo: its name says nothing about this repo's
  // sessions, so App 1 matches it by commit only (#74).
  const srcUuid = pr?.source?.repository?.uuid;
  const dstUuid = pr?.destination?.repository?.uuid || repo;
  const fork = Boolean(srcUuid && dstUuid && srcUuid !== dstUuid);

  // The PR payload carries an abbreviated (12-char) hash; the CLI syncs full SHAs. For a fork the
  // commit is in the source repo. If the lookup fails App 1 prefix-matches the short hash.
  let headSha = shortSha.toLowerCase();
  let headShaFull = headSha.length === 40;
  if (!headShaFull) {
    const srcName = fork ? repoNameOf(pr?.source?.repository) : null;
    const [srcWs, srcSlug] = srcName ? srcName.split('/') : [ws, srcUuid || repo];
    try {
      const commit = await bbGet(route`/2.0/repositories/${srcWs}/${srcSlug}/commit/${shortSha}`);
      if (typeof commit?.hash === 'string' && commit.hash.toLowerCase().startsWith(headSha)) {
        headSha = commit.hash.toLowerCase();
        headShaFull = true;
      }
    } catch {
      // keep the abbreviated hash
    }
  }
  return { repo: repoName, branch, headSha, headShaFull, target, prId: id, ...(fork ? { fork: true } : {}) };
}

/** What App 1 is told about the PR: the same fields for /clear and /merged (#74). */
const wireBody = (input) => ({
  repo: input.repo,
  branch: input.branch,
  headSha: input.headSha,
  target: input.target,
  ...(input.fork ? { fork: true } : {}),
});

/**
 * A network failure, safe to show on the PR and to log: fetch errors often quote the request URL,
 * and the web-trigger URL is a capability (#74). Only our own timeout text or an error code passes.
 */
export function netError(e) {
  const msg = typeof e?.message === 'string' ? e.message : '';
  if (/^timeout after \d+ ms$/.test(msg)) return msg;
  if (typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(e.code)) return e.code;
  if (/^[A-Z][A-Z0-9_]{1,40}$/.test(msg)) return msg;
  if (typeof e?.name === 'string' && e.name !== 'Error' && /^[A-Za-z]{1,40}$/.test(e.name)) return e.name;
  return 'network error';
}

const withTimeout = (p, ms) => {
  let timer;
  const t = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`timeout after ${ms} ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
};

/**
 * Ask App 1 for the verdict. Never throws: anything that is not a well-formed answer comes back as
 * `{verdict:'UNKNOWN', error:'…'}` and ERROR_POLICY decides.
 */
export async function askClearance(input, cfg, { fetch }) {
  if (!cfg.url || !cfg.secret) {
    return { verdict: 'UNKNOWN', error: 'not configured (set the CLEARANCE_URL and CLEARANCE_SECRET Forge variables)' };
  }
  let res;
  try {
    res = await withTimeout(
      fetch(cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${cfg.secret}` },
        body: JSON.stringify(wireBody(input)),
      }),
      cfg.timeoutMs,
    );
  } catch (e) {
    return { verdict: 'UNKNOWN', error: `clearance service unreachable (${netError(e)})` };
  }
  if (!res.ok) {
    const why = res.status === 401 || res.status === 403 ? 'rejected the shared secret' : 'failed';
    return { verdict: 'UNKNOWN', error: `clearance service ${why} (HTTP ${res.status})`, status: res.status };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return { verdict: 'UNKNOWN', error: 'clearance service returned a response that is not JSON' };
  }
  const verdict = typeof data?.verdict === 'string' ? data.verdict.toUpperCase() : undefined;
  if (!VERDICTS.has(verdict)) return { verdict: 'UNKNOWN', error: 'clearance service returned no verdict' };
  const reasons = Array.isArray(data.reasons)
    ? data.reasons
        .map((r) => (typeof r === 'string' ? { code: 'OTHER', message: r } : r))
        .filter((r) => r && typeof r === 'object')
    : [];
  return {
    verdict,
    allowed: typeof data.allowed === 'boolean' ? data.allowed : undefined,
    reasons,
    headSha: typeof data.headSha === 'string' ? data.headSha : undefined,
  };
}

const short = (sha) => (typeof sha === 'string' && sha ? sha.slice(0, 7) : '');
const browse = (key, cfg) => (cfg.jiraBaseUrl ? `${key} (${cfg.jiraBaseUrl}/browse/${key})` : key);

/** One reason as a sentence a PR author can act on. */
export function describeReason(r, input = {}, cfg = {}) {
  const msg = typeof r?.message === 'string' ? r.message : '';
  switch (r?.code) {
    case 'DECISION': {
      // App 1 adds jiraKey/path/state (D60); older App 1 versions only send the message.
      const m = /^Decision (\S+) on (.+) is (\w+)/.exec(msg);
      const key = r.jiraKey || null;
      const path = r.path || m?.[2];
      const state = (r.state || m?.[3] || 'OPEN').toUpperCase();
      const id = key ? browse(key, cfg) : r.ref || m?.[1] || '?';
      const stale = state === 'STALE' ? ' (stale: the edits changed since it was decided, so it needs a fresh answer)' : '';
      return `Decision ${id}${path ? ` on ${path}` : ''} is ${state}${stale}: the owner must decide it in Jira first.`;
    }
    case 'ORDER': {
      const m = /^Merge plan: (.+) must merge first/.exec(msg);
      let who;
      if (r.branch) who = `branch ${r.branch}${r.issueKey ? ` (${r.issueKey})` : ''}`;
      else if (r.issueKey) who = r.issueKey;
      else who = m?.[1] || r.ref || 'another branch';
      return `Merge order: ${who} must merge first (or the decision owner overrides the order).`;
    }
    case 'RESYNC':
      return `Airspace has not seen commit ${short(input.headSha) || 'HEAD'}: run \`airspace sync\` in the branch's clone, or push again (the pre-push hook syncs), then re-run the check.`;
    case 'NO_SESSION':
      return `No Airspace session for branch ${input.branch ?? '?'} (nobody ran the Airspace CLI on it).`;
    default:
      return msg || String(r?.code ?? 'unknown reason');
  }
}

const clip = (s) => (s.length > MAX_MESSAGE ? `${s.slice(0, MAX_MESSAGE - 1)}…` : s);

/** Map the clearance answer to the merge-check result Bitbucket expects. */
export function toMergeCheckResult(result, input = {}, cfg = configFrom()) {
  const at = input.headSha ? ` at ${short(result.headSha || input.headSha)}` : '';
  if (result.error) {
    const allow = cfg.errorPolicy !== 'block';
    return {
      success: allow,
      message: clip(
        `Airspace${at}: ${result.error}. Merge ${allow ? 'allowed' : 'blocked'} by ERROR_POLICY=${cfg.errorPolicy}; re-run the check once Airspace is reachable.`,
      ),
    };
  }
  const reasons = result.reasons ?? [];
  const lines = reasons.map((r) => describeReason(r, input, cfg));
  const numbered = lines.length > 1 ? lines.map((l, i) => `${i + 1}) ${l}`).join(' ') : (lines[0] ?? '');
  switch (result.verdict) {
    case 'CLEARED':
      return { success: true, message: clip(`Airspace: cleared${at}. No open decisions, merge order satisfied.`) };
    case 'BLOCKED':
      return {
        success: false,
        message: clip(`Airspace: blocked${at}. ${numbered || 'Reason not given; see the Airspace page in Jira.'}`),
      };
    default: {
      let allow;
      let by;
      if (cfg.unknownPolicy) {
        allow = cfg.unknownPolicy === 'allow';
        by = `UNKNOWN_POLICY=${cfg.unknownPolicy}`;
      } else if (typeof result.allowed === 'boolean') {
        allow = result.allowed;
        by = 'the Airspace policy';
      } else {
        allow = true;
        by = 'default policy';
      }
      const why = numbered || `No Airspace session for branch ${input.branch ?? '?'}.`;
      return { success: allow, message: clip(`Airspace: unknown${at}. ${why} Merge ${allow ? 'allowed' : 'blocked'} by ${by}.`) };
    }
  }
}

/**
 * Build the merge-check handler.
 * @param {{bbGet:Function, route:Function, fetch:Function, env?:object, log?:Function, now?:Function}} deps
 */
export function createCheck({ bbGet, route, fetch, env = process.env, log = console.log, now = Date.now }) {
  return async function check(event) {
    const cfg = configFrom(env);
    const t0 = now();
    let input;
    try {
      input = await readPullRequest(event, { bbGet, route });
    } catch (e) {
      const out = toMergeCheckResult({ verdict: 'UNKNOWN', error: `could not read the pull request (${e?.message ?? e})` }, {}, cfg);
      log(JSON.stringify({ trigger: event?.trigger?.type, error: e?.message ?? String(e), success: out.success }));
      return out;
    }
    let result;
    try {
      result = await askClearance(input, cfg, { fetch });
    } catch (e) {
      result = { verdict: 'UNKNOWN', error: `clearance service unreachable (${netError(e)})` };
    }
    const out = toMergeCheckResult(result, input, cfg);
    // No secret, no payload: ids, verdict, codes and timing only.
    log(
      JSON.stringify({
        trigger: event?.trigger?.type,
        pr: input.prId,
        repo: input.repo,
        branch: input.branch,
        headShaFull: input.headShaFull,
        verdict: result.verdict,
        codes: (result.reasons ?? []).map((r) => r.code),
        error: result.error ?? undefined,
        success: out.success,
        ms: now() - t0,
      }),
    );
    return out;
  };
}

/**
 * Build the pull-request-merged handler (trigger on avi:bitbucket:fulfilled:pullrequest, D63): tells
 * App 1 the branch merged (POST /merged, same body as /clear), so its decisions close and the merge
 * plan moves on (FR10). App 1 ignores merges into a branch other than the session's base (#74).
 * Best effort: never throws; a branch Airspace never saw (404) is fine.
 */
export function createMerged({ bbGet, route, fetch, env = process.env, log = console.log }) {
  return async function merged(event) {
    const cfg = configFrom(env);
    let input;
    try {
      input = await readPullRequest(event, { bbGet, route });
    } catch (e) {
      log(JSON.stringify({ event: 'merged', error: e?.message ?? String(e), keys: Object.keys(event ?? {}) }));
      return { ok: false };
    }
    if (!cfg.url || !cfg.secret) {
      log(JSON.stringify({ event: 'merged', pr: input.prId, error: 'not configured' }));
      return { ok: false };
    }
    const url = cfg.url.replace(/\/clear$/, '/merged');
    let status = 0;
    try {
      const res = await withTimeout(
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${cfg.secret}` },
          body: JSON.stringify(wireBody(input)),
        }),
        cfg.timeoutMs,
      );
      status = res.status;
    } catch (e) {
      log(JSON.stringify({ event: 'merged', pr: input.prId, branch: input.branch, error: netError(e) }));
      return { ok: false };
    }
    log(JSON.stringify({ event: 'merged', pr: input.prId, repo: input.repo, branch: input.branch, status }));
    return { ok: status >= 200 && status < 300, status };
  };
}
