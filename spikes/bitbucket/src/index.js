// Airspace spike 0.5: Bitbucket custom merge check that asks the Jira-side app for clearance.
//
// Flow: merge-check event {workspace.uuid, repository.uuid, pullrequest.id, trigger.type}
//   -> GET PR (source branch, abbreviated head hash, target branch, repo full_name)
//   -> GET commit to expand the abbreviated hash to the full 40-char SHA
//   -> POST {repo, branch, headSha, target} to CLEARANCE_URL with "Authorization: Bearer <CLEARANCE_SECRET>"
//   -> map {verdict: CLEARED|BLOCKED|UNKNOWN, reasons[]} to {success, message}
//
// Forge environment variables (forge variables set [--encrypt] -e <env> NAME value):
//   CLEARANCE_URL     Jira app web trigger URL (+ route). Unset = MOCK mode: branch name containing
//                     "blocked" -> BLOCKED, anything else -> CLEARED. Lets the merge-check mechanics be
//                     validated before the Jira side is live.
//   CLEARANCE_SECRET  shared secret, sent as a bearer token (set with --encrypt).
//   UNKNOWN_POLICY    "allow" (default) or "block": what UNKNOWN, and any error reaching the
//                     clearance service, turns into.
//   CLEARANCE_TIMEOUT_MS  default 10000.
import api, { fetch, route } from '@forge/api';

const VERDICTS = new Set(['CLEARED', 'BLOCKED', 'UNKNOWN']);
const MAX_MESSAGE = 500; // docs give no limit; keep the PR UI readable

const cfg = () => ({
  url: (process.env.CLEARANCE_URL || '').trim(),
  secret: process.env.CLEARANCE_SECRET || '',
  unknownPolicy: (process.env.UNKNOWN_POLICY || 'allow').trim().toLowerCase() === 'block' ? 'block' : 'allow',
  timeoutMs: Number(process.env.CLEARANCE_TIMEOUT_MS) || 10000,
});

const bb = async (r) => {
  const res = await api.asApp().requestBitbucket(r, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Bitbucket API ${res.status}`);
  return res.json();
};

// Everything the clearance request needs, read from Bitbucket.
export const readPullRequest = async (event) => {
  const ws = event?.workspace?.uuid;
  const repo = event?.repository?.uuid;
  const id = event?.pullrequest?.id;
  if (!ws || !repo || id == null) throw new Error('merge-check event lacks workspace/repository/pullrequest');

  const pr = await bb(route`/2.0/repositories/${ws}/${repo}/pullrequests/${id}`);
  const branch = pr?.source?.branch?.name;
  const shortSha = pr?.source?.commit?.hash;
  const target = pr?.destination?.branch?.name;
  const repoName = pr?.destination?.repository?.full_name || repo;
  if (!branch || !shortSha || !target) throw new Error('pull request lacks source branch / commit / target');

  // The PR payload carries an abbreviated (12-char) hash; clients sync the full SHA.
  // Source repo can differ from the target repo for fork PRs.
  let headSha = shortSha;
  let headShaFull = shortSha.length === 40;
  if (!headShaFull) {
    const srcRepo = pr?.source?.repository?.uuid || repo;
    try {
      const commit = await bb(route`/2.0/repositories/${ws}/${srcRepo}/commit/${shortSha}`);
      if (typeof commit?.hash === 'string' && commit.hash.startsWith(shortSha)) {
        headSha = commit.hash;
        headShaFull = true;
      }
    } catch {
      // keep the abbreviated hash; the clearance side can prefix-match
    }
  }
  return { repo: repoName, branch, headSha, headShaFull, target, prId: id };
};

const mockClearance = ({ branch }) =>
  /blocked/i.test(branch)
    ? { verdict: 'BLOCKED', reasons: [`mock: branch name "${branch}" contains "blocked"`], mock: true }
    : { verdict: 'CLEARED', reasons: ['mock: no CLEARANCE_URL configured'], mock: true };

const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout after ${ms} ms`)), ms).unref?.())]);

// Never throws: transport/protocol problems come back as UNKNOWN with a reason.
export const askClearance = async (input, c = cfg()) => {
  if (!c.url) return mockClearance(input);
  const body = JSON.stringify({ repo: input.repo, branch: input.branch, headSha: input.headSha, target: input.target });
  let res;
  try {
    res = await withTimeout(
      fetch(c.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(c.secret ? { Authorization: `Bearer ${c.secret}` } : {}),
        },
        body,
      }),
      c.timeoutMs,
    );
  } catch (e) {
    return { verdict: 'UNKNOWN', reasons: [`clearance service unreachable (${e.message})`], error: true };
  }
  if (!res.ok) {
    const why = res.status === 401 || res.status === 403 ? 'rejected the shared secret' : 'failed';
    return { verdict: 'UNKNOWN', reasons: [`clearance service ${why} (HTTP ${res.status})`], error: true };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return { verdict: 'UNKNOWN', reasons: ['clearance service returned non-JSON'], error: true };
  }
  const verdict = typeof data?.verdict === 'string' ? data.verdict.toUpperCase() : undefined;
  if (!VERDICTS.has(verdict)) {
    return { verdict: 'UNKNOWN', reasons: ['clearance service returned no verdict'], error: true };
  }
  const reasons = Array.isArray(data.reasons) ? data.reasons.filter((r) => typeof r === 'string') : [];
  return { verdict, reasons };
};

const clip = (s) => (s.length > MAX_MESSAGE ? `${s.slice(0, MAX_MESSAGE - 1)}…` : s);

export const toMergeCheckResult = (result, input, c = cfg()) => {
  const sha = input?.headSha ? ` @ ${input.headSha.slice(0, 7)}` : '';
  const tag = result.mock ? ' [mock]' : '';
  const why = result.reasons?.length ? `: ${result.reasons.join('; ')}` : '';
  switch (result.verdict) {
    case 'CLEARED':
      return { success: true, message: clip(`Airspace: cleared${sha}${tag}`) };
    case 'BLOCKED':
      return { success: false, message: clip(`Airspace: blocked${sha}${tag}${why}`) };
    default: {
      const allow = c.unknownPolicy !== 'block';
      return {
        success: allow,
        message: clip(`Airspace: unknown${sha}${why} (${allow ? 'merge allowed' : 'merge blocked'} by UNKNOWN_POLICY=${c.unknownPolicy})`),
      };
    }
  }
};

// bitbucket:mergeCheck handler
export const check = async (event) => {
  const c = cfg();
  const t0 = Date.now();
  let input;
  try {
    input = await readPullRequest(event);
  } catch (e) {
    const out = toMergeCheckResult({ verdict: 'UNKNOWN', reasons: [`could not read pull request (${e.message})`] }, undefined, c);
    console.log(JSON.stringify({ trigger: event?.trigger?.type, error: e.message, success: out.success }));
    return out;
  }
  const result = await askClearance(input, c);
  const out = toMergeCheckResult(result, input, c);
  // No secrets, no payloads: ids, verdict, timing only.
  console.log(JSON.stringify({
    trigger: event?.trigger?.type, pr: input.prId, branch: input.branch, headShaFull: input.headShaFull,
    verdict: result.verdict, mock: !!result.mock, success: out.success, ms: Date.now() - t0,
  }));
  return out;
};
