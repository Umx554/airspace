#!/usr/bin/env bash
# Gate 4 live check (handler level): an agent with NO CLI declares, reports hunks, gets briefed,
# checks paths and asks for clearance through the DEPLOYED MCP tool handlers, next to a real CLI
# session in a temp clone. The tools run through `POST /admin/mcp` (same handler functions the
# rovo:mcp actions call, as a given accountId); the MCP gateway itself is checked separately
# from an MCP client (see docs/DECISIONS.md, Gate 4).
# Needs apps/jira/LIVE.local.json (gitignored, chmod 600): {"url", "adminSecret"}.
# May create one decision issue in project AIR (or $AIRSPACE_PROJECT) per run.
# Usage: test/live/gate4.sh   (exit 0 = pass)
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
LIVE=$ROOT/apps/jira/LIVE.local.json
CLI="mise exec node@24 -- node $ROOT/packages/cli/src/bin.js"
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
mkdir -p "$W/cfg"
export AIRSPACE_CONFIG_DIR="$W/cfg" AIRSPACE_SYNC_INTERVAL_MS=0
URL=$(node -p "require('$LIVE').url")
ADMIN=$(node -p "require('$LIVE').adminSecret")
ACCOUNT=${AIRSPACE_MCP_ACCOUNT:-gate4:mcp-agent}
RUN=$(date +%s)
REPO="gate4.local/airspace/demo-$RUN"
js() { node -e "const x=JSON.parse(require('fs').readFileSync(0,'utf8'));const r=x;console.log($1)"; }
adm() { curl -sf "$@" -H "X-Admin-Secret: $ADMIN" -H 'Content-Type: application/json'; }
# mcp <tool> <inputs-json> → the tool's raw string output
mcp() { adm -X POST "$URL/admin/mcp" -d "{\"tool\":\"$1\",\"accountId\":\"$ACCOUNT\",\"inputs\":$2}" | js r.out; }
fail() { echo "FAIL: $*"; exit 1; }

git init -q --bare -b main "$W/origin.git"
git clone -q "$W/origin.git" "$W/human" 2>/dev/null
cd "$W/human"; git config user.email gate4@example.invalid; git config user.name gate4
mkdir -p src
for i in $(seq 1 40); do echo "export const retry$i = (n) => Math.min(100 * 2 ** n, 30000); // line $i"; done > src/engine.js
git add . && git commit -qm init && git push -q origin main
BASE=$(git rev-parse HEAD)

# 1. A CLI session (a person, with the CLI) changes src/engine.js lines 20-24.
TOKEN=$(adm -X POST "$URL/admin/tokens" -d "{\"label\":\"gate4-$RUN\",\"repoId\":\"$REPO\"}" | js r.token)
echo "$TOKEN" | $CLI init --server "$URL" --token-stdin --repo-id "$REPO" --base main --no-claude >/dev/null
git switch -qc feat/jitter; sed -i '20,24s/30000/5000 + jitter()/' src/engine.js; git commit -qam jitter
$CLI intent "Add jitter to retry backoff" --kind human >/dev/null
$CLI sync --force >/dev/null
echo "CLI session synced on feat/jitter (lines 20-24)"

# 2. The MCP-only agent: declare → report → brief → check → clearance.
D=$(mcp airspace-declare "{\"repo\":\"$REPO\",\"branch\":\"feat/cap\",\"intent\":\"Cap retry backoff at 5 s\",\"label\":\"mcp-agent\"}")
echo "declare: $D"
SID=$(echo "$D" | js r.sessionId); [[ "$SID" == mcp-* ]] || fail "declare"
HEAD=$(printf '%040x' "$RUN")
R=$(mcp airspace-report "{\"repo\":\"$REPO\",\"sessionId\":\"$SID\",\"hunks\":\"src/engine.js:22-2\",\"headSha\":\"$HEAD\"}")
echo "report: $R"
[ "$(echo "$R" | js 'r.overlaps.HIGH')" = 1 ] || fail "expected one HIGH overlap after report"
B=$(mcp airspace-brief "{\"repo\":\"$REPO\",\"sessionId\":\"$SID\"}")
echo "brief:"; echo "$B" | sed 's/^/  /'
echo "$B" | grep -q 'feat/jitter' || fail "brief does not name the CLI neighbour"
C=$(mcp airspace-check "{\"repo\":\"$REPO\",\"sessionId\":\"$SID\",\"paths\":\"src/engine.js\"}")
echo "check: $C"
[ "$(echo "$C" | js 'r.overlaps[0].theirLines')" = 20-24 ] || fail "check: neighbour lines"
V=$(mcp airspace-clearance "{\"repo\":\"$REPO\",\"branch\":\"feat/cap\"}")
echo "clearance: $V"
echo "$V" | js r.verdict | grep -qE 'CLEARED|BLOCKED' || fail "clearance verdict"

# 3. The CLI sees the MCP agent on its radar.
RAD=$($CLI radar --force --json)
[ "$(echo "$RAD" | js "(r.radar??r).sessions.find(s=>s.id==='$SID')?.kind")" = agent ] || fail "CLI radar lacks the MCP session"
echo "CLI radar shows the MCP session: $SID (agent)"
adm -X POST "$URL/admin/revoke" -d "{\"token\":\"$TOKEN\"}" >/dev/null
echo "PASS gate4 handlers ($REPO, base $BASE)"
