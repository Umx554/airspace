// Parse docs/PLAN.md into phases, sub-phases, gates and schedule.
// Used by scripts/bootstrap-github.sh (via the CLI at the bottom) to create
// one GitHub issue per sub-phase, one gate issue per phase and one milestone
// per phase. Pure functions, no dependencies; tested in test/scripts/.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** GitHub-style heading anchor (lowercase, drop punctuation, spaces -> '-'). */
export function githubAnchor(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/ /g, '-');
}

function splitRow(line) {
  // "| a | b | c |" -> ["a","b","c"]; tolerate missing outer pipes.
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

const isSeparatorRow = (cells) => cells.every((c) => /^:?-{2,}:?$/.test(c));
const clean = (s) => s.replace(/\*\*/g, '').trim();

export function parsePlan(md) {
  const lines = md.split(/\r?\n/);
  const plan = { start: null, deadline: null, phases: [], schedule: [] };

  const startM = md.match(/\*\*Start:\*\*\s*(\d{4}-\d{2}-\d{2})/);
  if (startM) plan.start = startM[1];
  const dlM = md.match(/\*\*Hard deadline:\*\*\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?/);
  if (dlM) plan.deadline = dlM[2] ? `${dlM[1]}T${dlM[2]}:00Z` : `${dlM[1]}T23:59:59Z`;
  const year = Number((plan.start || plan.deadline || '').slice(0, 4)) || new Date().getUTCFullYear();

  let phase = null;
  let section = null; // 'phase' | 'schedule' | other
  let table = null; // { header: [], rows: [] }

  const flushTable = () => {
    if (!table) return;
    if (section === 'phase' && phase) phase.tables.push(table);
    if (section === 'schedule') plan.scheduleTable = table;
    table = null;
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    const h2 = line.match(/^##\s+(.*)$/);
    if (h2) {
      flushTable();
      const heading = h2[1];
      const pm = heading.match(/^Phase\s+(\d+)\s+[—–-]+\s+(.+?)(?:\s{2,}\(([^)]*)\))?\s*$/);
      if (pm) {
        phase = {
          num: Number(pm[1]),
          name: clean(pm[2]),
          window: pm[3] || null,
          heading,
          anchor: githubAnchor(heading),
          notes: [],
          gate: null,
          tables: [],
          subphases: [],
        };
        plan.phases.push(phase);
        section = 'phase';
      } else if (/^Schedule/i.test(heading)) {
        phase = null;
        section = 'schedule';
      } else {
        phase = null;
        section = 'other';
      }
      continue;
    }
    if (line.startsWith('|')) {
      const cells = splitRow(line);
      if (!table) table = { header: cells, rows: [] };
      else if (!isSeparatorRow(cells)) table.rows.push(cells);
      continue;
    }
    flushTable();
    if (section === 'phase' && phase && line.trim()) {
      const gm = line.match(/^\*\*Gate\s+(\d+):\*\*\s*(.*)$/);
      if (gm) phase.gate = { num: Number(gm[1]), text: gm[2].trim() };
      else if (line.trim() !== '---') phase.notes.push(line.trim());
    }
  }
  flushTable();

  for (const p of plan.phases) {
    for (const t of p.tables) {
      const idx = { id: 0, name: 1, est: -1, exit: t.header.length - 1 };
      t.header.forEach((h, i) => {
        if (h.includes('⏱')) idx.est = i;
        if (/sub-phase/i.test(h)) idx.name = i;
      });
      for (const r of t.rows) {
        const id = r[idx.id];
        if (!/^\d+\.\d+$/.test(id)) continue;
        p.subphases.push({
          id,
          phase: p.num,
          name: clean(r[idx.name] || ''),
          estimate: idx.est >= 0 ? r[idx.est] || null : null,
          exitLabel: clean(t.header[idx.exit] || ''),
          exit: r[idx.exit] || '',
        });
      }
    }
    delete p.tables;
  }

  // Schedule: | Tue 15 Dec | P0.1–0.3 | -> due date per phase = last day it appears.
  if (plan.scheduleTable) {
    for (const r of plan.scheduleTable.rows) {
      const dm = (r[0] || '').match(/(\d{1,2})\s+([A-Za-z]{3})/);
      if (!dm) continue;
      const month = MONTHS[dm[2].toLowerCase()];
      if (!month) continue;
      const date = `${year}-${String(month).padStart(2, '0')}-${String(dm[1]).padStart(2, '0')}`;
      const phases = [...new Set([...(r[1] || '').matchAll(/P(\d+)/g)].map((m) => Number(m[1])))];
      plan.schedule.push({ date, phases, text: r[1] || '' });
    }
    delete plan.scheduleTable;
  }
  for (const p of plan.phases) {
    const dates = plan.schedule.filter((s) => s.phases.includes(p.num)).map((s) => s.date).sort();
    let due = dates.length ? dates[dates.length - 1] : null;
    const dlDate = plan.deadline ? plan.deadline.slice(0, 10) : null;
    if (dlDate && (!due || due > dlDate)) due = dlDate;
    p.due = due;
  }
  return plan;
}

export function milestoneTitle(p) {
  return `Phase ${p.num} — ${p.name}`;
}

/**
 * Turn a parsed plan into issue specs.
 * Phases without a sub-phase table (e.g. Phase 8 stretch) get one "P<n>.0" issue.
 * Phases with a gate line get one "G<n>" gate issue.
 */
export function planToIssues(plan, { repo = 'OWNER/REPO', status = {} } = {}) {
  const planUrl = `https://github.com/${repo}/blob/HEAD/docs/PLAN.md`;
  const out = [];
  for (const p of plan.phases) {
    const link = `${planUrl}#${p.anchor}`;
    const gateLine = p.gate ? `**Gate ${p.gate.num}:** ${p.gate.text}` : '_No gate line in PLAN.md for this phase._';
    const subs = p.subphases.length
      ? p.subphases
      : [{ id: `${p.num}.0`, phase: p.num, name: p.name, estimate: null, exitLabel: 'Exit criteria', exit: p.notes.join(' ') }];
    for (const s of subs) {
      const key = `P${s.id}`;
      const body = [
        `**Sub-phase ${s.id}** of [${milestoneTitle(p)}](${link})${p.window ? ` · planned ${p.window}` : ''}`,
        '',
        `- **Estimate:** ${s.estimate || 'n/a'}`,
        `- **${s.exitLabel || 'Exit criteria / tests'}:** ${s.exit || 'see PLAN.md'}`,
        '',
        `**Phase gate (signed off only by the owner):** ${gateLine}`,
        '',
        '### Working on this',
        '```sh',
        `scripts/agent claim <this issue number> "your plan"   # branch: p${s.id}-<slug>`,
        'scripts/agent update <n> "progress"',
        '# finish: open a PR whose body contains "Closes #<n>"; tests must pass',
        '```',
        'Protocol: see AGENTS.md. Done = exit criteria above met and `npm test` green.',
      ].join('\n');
      out.push({
        key,
        title: `${key} ${s.name}`,
        phase: p.num,
        labels: [`phase:${p.num}`, 'type:task'],
        milestone: milestoneTitle(p),
        status: status[key] || 'todo',
        body,
      });
    }
    if (p.gate) {
      const key = `G${p.num}`;
      const body = [
        `**Integration gate for [${milestoneTitle(p)}](${link}).**`,
        '',
        gateLine,
        '',
        '### Rules',
        '- Agents run the gate checks once all sub-phases of this phase are done, post the evidence here',
        '  (commands + output), then add the `needs:owner` label (`scripts/agent block <n> "gate ready" --owner`).',
        '- **Only the owner (@Umx554) closes this issue.** Closing it = gate signed off. The agent-bus workflow',
        '  reopens it if anyone else closes it.',
        '- Record the result in docs/DECISIONS.md → "Phase gate results".',
      ].join('\n');
      out.push({
        key,
        title: `${key} Gate ${p.num} — ${p.name}`,
        phase: p.num,
        labels: [`phase:${p.num}`, 'type:gate'],
        milestone: milestoneTitle(p),
        status: status[key] || 'todo',
        body,
      });
    }
  }
  return out;
}

const tsv = (s) => String(s ?? '').replace(/[\t\r\n]+/g, ' ').trim() || '-';

/** Write issues.tsv, milestones.tsv and bodies/<key>.md into dir (consumed by bootstrap-github.sh). */
export function emit(plan, dir, opts) {
  mkdirSync(join(dir, 'bodies'), { recursive: true });
  const issues = planToIssues(plan, opts);
  const iLines = issues.map((i) => {
    const bodyFile = join(dir, 'bodies', `${i.key}.md`);
    writeFileSync(bodyFile, i.body + '\n');
    return [i.key, i.title, i.labels.join(','), i.milestone, i.status, bodyFile].map(tsv).join('\t');
  });
  writeFileSync(join(dir, 'issues.tsv'), iLines.join('\n') + '\n');
  const mLines = plan.phases.map((p) => {
    const desc = `${p.notes[0] || ''} ${p.gate ? `Gate ${p.gate.num}: ${p.gate.text}` : ''}`.slice(0, 250);
    const due = !p.due ? '-' : plan.deadline && plan.deadline.startsWith(p.due) ? plan.deadline : `${p.due}T23:59:59Z`;
    return [p.num, milestoneTitle(p), due, desc].map(tsv).join('\t');
  });
  writeFileSync(join(dir, 'milestones.tsv'), mLines.join('\n') + '\n');
  return { issues, milestones: plan.phases.length };
}

export function parseStatusArg(s) {
  const out = {};
  for (const part of (s || '').split(',').filter(Boolean)) {
    const [k, v] = part.split('=');
    if (k && v) out[k.trim()] = v.trim();
  }
  return out;
}

// CLI: node scripts/lib/parse-plan.js docs/PLAN.md [--emit DIR] [--repo O/R] [--status P0.1=done,...]
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--')) || 'docs/PLAN.md';
  const opt = (n) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const plan = parsePlan(readFileSync(file, 'utf8'));
  const dir = opt('--emit');
  const o = { repo: opt('--repo'), status: parseStatusArg(opt('--status')) };
  if (dir) {
    const r = emit(plan, dir, o);
    process.stdout.write(`${r.issues.length} issues, ${r.milestones} milestones -> ${dir}\n`);
  } else {
    process.stdout.write(JSON.stringify({ ...plan, issues: planToIssues(plan, o) }, null, 2) + '\n');
  }
}
