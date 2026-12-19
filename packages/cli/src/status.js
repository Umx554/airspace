// status.js — `airspace status`: the radar for humans in a terminal.
// Pure rendering (radar + local state + now → text) so it can be snapshot-tested.
import { findOverlaps } from '@airspace/engine';

const RANK = { HIGH: 4, MED: 3, POSSIBLE: 2, LOW: 1 };

export function ago(ms, now) {
  if (ms == null) return 'never';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

const clip = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : (s ?? ''));
const short = (sha) => (sha ? sha.slice(0, 7) : '-');

function label(s) {
  if (!s) return '?';
  return `${s.kind === 'human' ? '👤 ' : '🤖 '}${s.label || s.id.slice(0, 8)}`;
}

function task(s) {
  const issue = s.issueKey ?? 'no issue';
  return s.intent ? `${issue} "${clip(s.intent, 50)}"` : issue;
}

function ranges(hunks) {
  const rs = hunks
    .slice(0, 4)
    .map((h) => (h.oldLen > 0 ? (h.oldLen === 1 ? `${h.oldStart}` : `${h.oldStart}–${h.oldStart + h.oldLen - 1}`) : `+${h.oldStart}`));
  return rs.join(',') + (hunks.length > 4 ? ',…' : '');
}

const filesOf = (hunks) => [...new Set((hunks ?? []).map((h) => h.path))];

/**
 * Overlaps between my current hunks and everyone else's, computed locally with
 * the engine (fresher than the server's view, which is as of the last sync).
 */
export function localOverlaps(me, myHunks, others) {
  if (!me) return [];
  const sessions = [{ ...me, hunks: myHunks }, ...others];
  return findOverlaps(sessions).filter((o) => o.a === me.id || o.b === me.id);
}

/**
 * @param {{radar:object|null, me:object|null, myHunks:object[], sync:object|null, repoId:string,
 *          now:number, configured:boolean}} o
 */
export function renderStatus({ radar, me, myHunks = [], sync, repoId, now, configured = true }) {
  const out = [];
  const head = radar ? `radar v${radar.version} (fetched ${ago(radar.fetchedAt, now)})` : 'no radar yet';
  out.push(`Airspace · ${repoId} · ${head}`);
  if (!configured) out.push('  ! No server/token for this repo: run `airspace init --server <url> --token-stdin`.');

  if (me) {
    const files = filesOf(myHunks);
    const synced = sync?.lastSyncAt ? `synced ${ago(sync.lastSyncAt, now)} at ${short(sync.headSha)}${sync.dirty ? '+dirty' : ''}` : 'not synced yet';
    out.push(`You: ${label(me)} on ${me.branch} · ${task(me)}`);
    out.push(`     ${myHunks.length} hunk${myHunks.length === 1 ? '' : 's'} in ${files.length} file${files.length === 1 ? '' : 's'} · ${synced}`);
    if (!me.intent) out.push('     tip: airspace intent "<one line: what you are changing and why>" --issue KEY');
  } else {
    out.push('You: no session on this branch yet (airspace intent "…" --issue KEY, or airspace sync)');
  }

  const sessions = radar?.sessions ?? [];
  const byId = Object.fromEntries(sessions.map((s) => [s.id, s]));
  const ownIds = new Set(me ? [me.id] : []);
  const others = sessions.filter((s) => !ownIds.has(s.id) && !['expired', 'merged', 'abandoned'].includes(s.status));

  const ovs = localOverlaps(me, myHunks, others).sort(
    (x, y) => RANK[y.severity] - RANK[x.severity] || (x.path < y.path ? -1 : x.path > y.path ? 1 : 0),
  );
  out.push('');
  if (!ovs.length) {
    out.push(`Overlaps with you: none${others.length ? '' : ' (nobody else is active)'}`);
  } else {
    out.push(`Overlaps with you (${ovs.length}):`);
    for (const o of ovs) {
      const mineA = o.a === me.id;
      const other = byId[mineA ? o.b : o.a];
      const theirIdx = mineA ? o.hunksB : o.hunksA;
      const theirHunks = theirIdx.map((i) => other.hunks[i]).filter(Boolean);
      const where = o.pathB ? `${mineA ? o.path : o.pathB} ↔ ${mineA ? o.pathB : o.path}` : o.path;
      const action = o.route?.action === 'decision' ? ' · decision' : o.route?.action === 'nudge' ? ' · nudge' : '';
      const word = theirHunks.length === 1 && theirHunks[0].oldLen <= 1 ? 'line' : 'lines';
      out.push(`  ${o.severity.padEnd(8)} ${where}  ${label(other)} (${task(other)}) ${word} ${ranges(theirHunks)}${action}`);
    }
  }

  out.push('');
  if (!others.length) {
    out.push('Others active: none');
  } else {
    out.push(`Others active (${others.length}):`);
    for (const s of [...others].sort((x, y) => (x.label < y.label ? -1 : x.label > y.label ? 1 : 0))) {
      const files = filesOf(s.hunks);
      const seen = s.heartbeat ?? s.lastSync;
      out.push(
        `  ${label(s)}  ${s.branch ?? '?'}  ${task(s)}  ${files.length} file${files.length === 1 ? '' : 's'}${seen ? ` · seen ${ago(seen, now)}` : ''}`,
      );
    }
  }

  const unknown = radar?.unknown ?? [];
  if (unknown.length) {
    out.push('');
    out.push(`Unknown activity (pushed branches without a session): ${unknown.map((u) => u.branch ?? u).join(', ')}`);
  }

  const decisions = (radar?.decisions ?? []).filter((d) => d.state !== 'CLOSED');
  if (decisions.length) {
    out.push('');
    out.push(`Decisions (${decisions.length}):`);
    for (const d of decisions) {
      const a = byId[d.a];
      const b = byId[d.b];
      const mine = me && (d.a === me.id || d.b === me.id || (d.members ?? []).includes(me.id)) ? ' ← you' : '';
      const ref = d.jiraKey ? `${d.jiraKey} ` : '';
      const what = d.reason === 'cycle' ? 'merge-order cycle' : (d.path ?? '');
      out.push(`  ${d.state.padEnd(8)} ${ref}${what}  ${label(a)} vs ${label(b)}${d.owner ? ` · owner ${d.owner}` : ''}${mine}`);
    }
  }

  const order = radar?.plan?.order ?? [];
  if (order.length > 1) {
    out.push('');
    const names = order.map((id) => (byId[id] ? `${byId[id].branch ?? byId[id].label}${me && id === me.id ? ' (you)' : ''}` : id.slice(0, 8)));
    out.push(`Merge plan: ${names.join(' → ')}`);
  }
  return out.join('\n') + '\n';
}
