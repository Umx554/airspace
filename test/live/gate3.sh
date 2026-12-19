#!/usr/bin/env bash
# Gate 3 live check: the real CLI in two clones with overlapping edits against the DEPLOYED App 1.
#   real decision issue in Jira (Relates links, owner assigned) + "Blocks" link per merge plan
#   → owner decides → clean pre-push syncs → clearance → App 2-style /clear → merged → issue Done.
# Needs apps/jira/LIVE.local.json (gitignored, chmod 600): {"url", "adminSecret", "clearSecret"}.
# Creates two work issues + one decision issue in project AIR (or $AIRSPACE_PROJECT) per run.
# Usage: test/live/gate3.sh   (exit 0 = pass)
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
CS=$(node -p "require('$LIVE').clearSecret")
RUN=$(date +%s)
REPO="gate3.local/airspace/demo-$RUN"
js() { node -e "const x=JSON.parse(require('fs').readFileSync(0,'utf8'));const r=x.radar??x;console.log($1)"; }
adm() { curl -sf "$@" -H "X-Admin-Secret: $ADMIN" -H 'Content-Type: application/json'; }
fail() { echo "FAIL: $*"; exit 1; }

git init -q --bare -b main "$W/origin.git"
git clone -q "$W/origin.git" "$W/seed" 2>/dev/null
cd "$W/seed"; git config user.email gate3@example.invalid; git config user.name gate3
mkdir -p src
for i in $(seq 1 40); do echo "export const retry$i = (n) => Math.min(100 * 2 ** n, 30000); // line $i"; done > src/engine.js
git add . && git commit -qm init && git push -q origin main

TOKEN=$(adm -X POST "$URL/admin/tokens" -d "{\"label\":\"gate3-$RUN\",\"repoId\":\"$REPO\"}" | js r.token)
K1=$(adm -X POST "$URL/admin/work-issue" -d "{\"summary\":\"Add jitter to retry backoff (gate3 $RUN)\"}" | js r.key)
K2=$(adm -X POST "$URL/admin/work-issue" -d "{\"summary\":\"Cap retry backoff at 5 s (gate3 $RUN)\"}" | js r.key)
echo "work issues: $K1 (alice) $K2 (bob)"

for who in alice bob; do
  git clone -q "$W/origin.git" "$W/$who"
  cd "$W/$who"; git config user.email "$who@example.invalid"; git config user.name "$who"
  echo "$TOKEN" | $CLI init --server "$URL" --token-stdin --repo-id "$REPO" --base main --no-claude >/dev/null
done
cd "$W/alice"; git switch -qc "feat/$K1-jitter"; sed -i '20,24s/30000/5000 + jitter()/' src/engine.js; git commit -qam jitter
$CLI intent "Add jitter to retry backoff" --issue "$K1" --kind agent >/dev/null
cd "$W/bob"; git switch -qc "feat/$K2-cap"; sed -i '22,23s/30000/5000/' src/engine.js; git commit -qam cap
$CLI intent "Cap retry backoff at 5 s" --issue "$K2" --kind agent >/dev/null
sleep 5
(cd "$W/alice" && $CLI sync --force >/dev/null); (cd "$W/bob" && $CLI sync --force >/dev/null)

RADAR=$(cd "$W/bob" && $CLI radar --force --json)
echo "$RADAR" | js 'JSON.stringify({overlaps:r.overlaps.map(o=>o.severity+" "+o.path+" "+o.action),decisions:r.decisions.map(d=>d.state+" "+d.jiraKey)})'
[ "$(echo "$RADAR" | js 'r.overlaps.filter(o=>o.severity==="HIGH"&&o.action==="decision").length')" = 1 ] || fail "expected one HIGH decision overlap"
DEC=$(echo "$RADAR" | js 'r.decisions[0].id')
DK=$(echo "$RADAR" | js 'r.decisions[0].jiraKey')
[ "$DK" != null ] || fail "decision has no Jira issue"
BOB=$(echo "$RADAR" | js "r.sessions.find(s=>s.issueKey==='$K2').id")
FIRST=$(echo "$RADAR" | js 'r.plan.order[0]')
CHOICE=$(echo "$RADAR" | js "r.decisions[0].a==='$BOB'?'A_FIRST':'B_FIRST'")
echo "decision issue: $(adm "$URL/admin/issue?key=$DK")"
echo "bob's work issue: $(adm "$URL/admin/issue?key=$K2")"
if [ "$FIRST" = "$BOB" ]; then adm "$URL/admin/issue?key=$K2" | grep -q "blocks $K1" || fail "expected $K2 blocks $K1"; fi

adm -X POST "$URL/admin/decide" -d "{\"decisionId\":\"$DEC\",\"choice\":\"$CHOICE\",\"note\":\"cap first\"}" >/dev/null
(cd "$W/bob" && git push -q origin "feat/$K2-cap")
(cd "$W/alice" && git push -q origin "feat/$K1-jitter")
V=$(cd "$W/bob" && { $CLI clearance --json || true; } | js r.verdict); echo "bob clearance: $V"; [ "$V" = CLEARED ] || fail "bob not cleared"
V=$(cd "$W/alice" && { $CLI clearance --json || true; } | js 'r.verdict+" "+r.reasons.map(x=>x.code)'); echo "alice clearance: $V"; [ "$V" = "BLOCKED ORDER" ] || fail "alice should wait for bob"
BSHA=$(git -C "$W/bob" rev-parse HEAD)
V=$(curl -sf -X POST "$URL/clear" -H "Authorization: Bearer $CS" -H 'Content-Type: application/json' \
  -d "{\"repo\":\"$REPO\",\"branch\":\"refs/heads/feat/$K2-cap\",\"headSha\":\"${BSHA:0:12}\"}" | js r.verdict)
echo "App 2 /clear bob: $V"; [ "$V" = CLEARED ] || fail "App 2 clear"
curl -sf -X POST "$URL/merged" -H "Authorization: Bearer $CS" -H 'Content-Type: application/json' -d "{\"repo\":\"$REPO\",\"branch\":\"feat/$K2-cap\"}" >/dev/null
V=$(cd "$W/alice" && { $CLI clearance --json || true; } | js r.verdict); echo "alice after bob merged: $V"; [ "$V" = CLEARED ] || fail "alice not cleared"
curl -sf -X POST "$URL/merged" -H "Authorization: Bearer $CS" -H 'Content-Type: application/json' -d "{\"repo\":\"$REPO\",\"branch\":\"feat/$K1-jitter\"}" >/dev/null
sleep 2
ISSUE=$(adm "$URL/admin/issue?key=$DK"); echo "decision issue after merges: $ISSUE"
echo "$ISSUE" | js 'r.status' | grep -qi done || fail "decision issue not Done"
adm -X POST "$URL/admin/revoke" -d "{\"token\":\"$TOKEN\"}" >/dev/null
echo "PASS gate3 ($REPO, decision $DK)"
