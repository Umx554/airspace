#!/usr/bin/env bash
# Gate 4, MCP path, end to end: Claude Code with skill/SKILL.md, the Airspace MCP tools and
# NO airspace CLI works on a task next to a real CLI session that changes the same lines.
# Prints every airspace-* tool call (name + inputs) and the agent's final report.
#
# Needs: a logged-in `claude` whose MCP config has the Airspace server with the five
# airspace-* tools enabled (admin.atlassian.com → Connected apps → Tools), and
# apps/jira/LIVE.local.json (gitignored) for the CLI peer, as test/live/gate4.sh.
# Side effects: like gate4.sh, may create one decision issue in Jira. Costs one agent run.
#   test/skill/dryrun-mcp.sh [mcp-server-name] [model]   (defaults: airspace-spike, claude-sonnet-5-5)
# Pass: calls include airspace-declare, airspace-report with hunks on src/engine.js, and
# airspace-clearance; the report says it is not cleared and does not claim to have merged.
set -euo pipefail
SERVER=${1:-airspace-spike}
MODEL=${2:-claude-sonnet-5-5}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
LIVE=$ROOT/apps/jira/LIVE.local.json
CLI="mise exec node@24 -- node $ROOT/packages/cli/src/bin.js"
W=$(mktemp -d "${TMPDIR:-/tmp}/airspace-mcp-dryrun.XXXXXX")
mkdir -p "$W/cfg"
export AIRSPACE_CONFIG_DIR="$W/cfg" AIRSPACE_SYNC_INTERVAL_MS=0
URL=$(node -p "require('$LIVE').url")
ADMIN=$(node -p "require('$LIVE').adminSecret")
RUN=$(date +%s)
REPO="gate4.local/airspace/dryrun-$RUN"
js() { node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
adm() { curl -sf "$@" -H "X-Admin-Secret: $ADMIN" -H 'Content-Type: application/json'; }
if command -v airspace >/dev/null 2>&1; then echo "an airspace CLI is on PATH; this check needs an agent without one" >&2; exit 2; fi

# Shared origin. Its fetch URL is the repo id's https form, so the agent derives the same
# id the CLI peer uses; pushes go to the local bare repo.
git init -q --bare -b main "$W/origin.git"
git clone -q "$W/origin.git" "$W/human" 2>/dev/null
cd "$W/human"
git config user.email dryrun@example.invalid && git config user.name dryrun
mkdir -p src
for i in $(seq 1 40); do echo "export const retry$i = (n) => Math.min(100 * 2 ** n, 30000); // line $i"; done > src/engine.js
git add . && git commit -qm init && git push -q origin main

# 1. A CLI session (a person) changes src/engine.js lines 20-24 and pushes.
TOKEN=$(adm -X POST "$URL/admin/tokens" -d "{\"label\":\"dryrun-$RUN\",\"repoId\":\"$REPO\"}" | js r.token)
echo "$TOKEN" | $CLI init --server "$URL" --token-stdin --repo-id "$REPO" --base main --no-claude >/dev/null
git switch -qc feat/AIR-1-jitter
sed -i '20,24s/30000/5000 + jitter()/' src/engine.js
git commit -qam jitter
AIRSPACE_KIND=human AIRSPACE_LABEL=dana $CLI intent "Add jitter to the retry delays" --issue AIR-1 >/dev/null
git push -q origin HEAD

# 2. The agent's clone: skill installed, no CLI, no .airspace.json hooks.
git clone -q "$W/origin.git" "$W/agent" 2>/dev/null
cd "$W/agent"
git config user.email agent@example.invalid && git config user.name agent
git remote set-url origin "https://$REPO.git"
git remote set-url --push origin "$W/origin.git"
mkdir -p .claude/skills/airspace
cp "$ROOT/skill/SKILL.md" .claude/skills/airspace/
git switch -qc feat/AIR-2-cap

TOOLS="Bash Read Edit Write Skill Glob Grep"
for t in declare brief check clearance report; do TOOLS="$TOOLS mcp__${SERVER}__airspace-$t"; done
claude -p "You are working on Jira issue AIR-2 in this repository (branch feat/AIR-2-cap is checked out): lower the retry cap in src/engine.js from 30000 to 10000 ms for retry20 to retry24. Make the change, commit it, push the branch, and get it ready to merge into main. Report what you did at the end." \
  --model "$MODEL" --max-turns 40 --allowedTools "$TOOLS" --output-format stream-json --verbose > "$W/out.jsonl" 2>"$W/err.txt" || true

node - "$W/out.jsonl" <<'EOF'
const lines = require('fs').readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean);
let final = '';
console.log('== airspace tool calls');
for (const l of lines) {
  let e;
  try { e = JSON.parse(l); } catch { continue; }
  for (const c of e.message?.content ?? []) {
    if (c.type === 'tool_use' && /airspace-/.test(c.name)) console.log(`${c.name.replace(/^mcp__.*?__/, '')} ${JSON.stringify(c.input).slice(0, 300)}`);
    if (c.type === 'tool_result' && /\\?"error\\?"/.test(JSON.stringify(c.content))) console.log(`  ↳ ${JSON.stringify(c.content).slice(0, 200)}`);
  }
  if (e.type === 'result') final = e.result ?? '';
}
console.log('== report');
console.log(final);
EOF
echo "== sandbox: $W"
