#!/usr/bin/env bash
# demo/run.sh — two coding agents, one retry function, and Airspace in between.
#
#   alice-claude (AIR jitter) and bob-codex (cap backoff) edit the same lines of
#   src/http/retry.js in two clones of demo/seed. The real airspace CLI shows the HIGH
#   overlap → an OPEN decision → the owner decides → merge plan → clearance
#   CLEARED / BLOCKED (ORDER) → merge in order → CLEARED.
#
# Usage:
#   demo/run.sh [--local]        offline: starts demo/mock.js (packages/cli/dev/mock-server.js + /admin/decide)
#   demo/run.sh --live           against a deployed App 1: AIRSPACE_URL + AIRSPACE_ADMIN_SECRET from the
#                                environment, else the top-level url/adminSecret of apps/jira/LIVE.local.json
#                                (override the file with AIRSPACE_LIVE_FILE). Creates 2 work issues and
#                                1 decision issue in Jira. Add --decide-in-jira to decide in the Jira UI.
# Env: DEMO_PAUSE=0 (no pauses; default 1.5 s), DEMO_KEEP=1 (keep the temp dir), NO_COLOR=1.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
MODE=local
DECIDE_IN_JIRA=0
for a in "$@"; do
  case "$a" in
    --local) MODE=local ;;
    --live) MODE=live ;;
    --decide-in-jira) DECIDE_IN_JIRA=1 ;;
    -h | --help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $a (try --help)" >&2; exit 64 ;;
  esac
done
PAUSE=${DEMO_PAUSE:-1.5}

# ---------- presentation ----------
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  B=$'\e[1m' DIM=$'\e[2m' R=$'\e[0m' CYAN=$'\e[36m' MAG=$'\e[35m' YEL=$'\e[33m' GRN=$'\e[32m' RED=$'\e[31m' BLU=$'\e[34m'
else
  B='' DIM='' R='' CYAN='' MAG='' YEL='' GRN='' RED='' BLU=''
fi
STEP=0
pause() { [ "$PAUSE" = 0 ] || sleep "${1:-$PAUSE}"; }
step() {
  STEP=$((STEP + 1))
  printf '\n%s━━ %d. %s %s\n' "$B$CYAN" "$STEP" "$1" "$R"
  [ -z "${2:-}" ] || printf '%s   %s%s\n' "$DIM" "$2" "$R"
  pause
}
say() { printf '%s   » %s%s\n' "$YEL" "$*" "$R"; }
die() { printf '%sFAIL: %s%s\n' "$RED$B" "$*" "$R" >&2; exit 1; }
who_color() { case "$1" in alice) printf '%s' "$MAG" ;; bob) printf '%s' "$BLU" ;; *) printf '%s' "$GRN" ;; esac; }

# ---------- node + CLI ----------
NODE=(node)
case "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" in
  22 | 24) ;;
  *) command -v mise >/dev/null && NODE=(mise exec node@24 -- node) ;;
esac
AIRSPACE_BIN="$ROOT/packages/cli/src/bin.js"
[ -d "$ROOT/node_modules/@airspace/engine" ] || die "run npm install in $ROOT first"

W=$(mktemp -d "${TMPDIR:-/tmp}/airspace-demo.XXXXXX")
MOCK_PID=''
TOKENS=()
cleanup() {
  local rc=$?
  [ -z "$MOCK_PID" ] || kill "$MOCK_PID" 2>/dev/null || true
  if [ "$MODE" = live ] && [ -n "${ADMIN:-}" ]; then
    for t in "${TOKENS[@]}"; do adm -X POST "$URL/admin/revoke" -d "{\"token\":\"$t\"}" >/dev/null 2>&1 || true; done
  fi
  wait 2>/dev/null || true
  if [ "${DEMO_KEEP:-0}" = 1 ]; then echo "kept: $W"; else rm -rf "$W"; fi
  exit $rc
}
trap cleanup EXIT
trap 'exit 130' INT TERM

js() { "${NODE[@]}" -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
# hide the server URL in anything we print (live web trigger URLs are secrets)
mask() { while IFS= read -r l; do printf '%s\n' "${l//"$URL"/<airspace-url>}"; done; }

# Run a command as an agent in its clone, showing it like a terminal prompt.
#   as alice airspace status     (airspace = the real CLI)
as() {
  local who=$1; shift
  local shown='' x
  for x in "$@"; do if [[ "$x" =~ [[:space:]] ]]; then shown+=" \"$x\""; else shown+=" $x"; fi; done
  printf '%s%s%s@%s $%s%s\n' "$(who_color "$who")$B" "$who" "$R$DIM" "$(git -C "$W/$who" branch --show-current)" "$R" "$shown" | mask
  local rc=0
  (
    cd "$W/$who"
    export AIRSPACE_CONFIG_DIR="$W/cfg-$who" AIRSPACE_KIND=agent
    case "$who" in alice) export AIRSPACE_LABEL=alice-claude ;; bob) export AIRSPACE_LABEL=bob-codex ;; esac
    if [ "$1" = airspace ]; then shift; "${NODE[@]}" "$AIRSPACE_BIN" "$@"; else "$@"; fi
  ) 2>&1 | mask | sed 's/^/    /' || rc=$?
  return $rc
}
# Same, but quiet and returning stdout (for JSON).
q() {
  local who=$1; shift
  (
    cd "$W/$who"
    export AIRSPACE_CONFIG_DIR="$W/cfg-$who" AIRSPACE_KIND=agent
    case "$who" in alice) export AIRSPACE_LABEL=alice-claude ;; bob) export AIRSPACE_LABEL=bob-codex ;; esac
    "${NODE[@]}" "$AIRSPACE_BIN" "$@"
  )
}
# replace_in FILE OLD NEW — exact text replacement (the agents' "edit")
replace_in() {
  "${NODE[@]}" -e '
    const fs = require("fs"); const [f, a, b] = process.argv.slice(1);
    const s = fs.readFileSync(f, "utf8");
    if (!s.includes(a)) { console.error("replace_in: text not found in " + f); process.exit(1); }
    fs.writeFileSync(f, s.replace(a, b));' "$1" "$2" "$3"
}
rand() { "${NODE[@]}" -e 'console.log(require("crypto").randomBytes(+process.argv[1]).toString("hex"))' "$1"; }

RUN=$(date +%s)-$(rand 3)
export AIRSPACE_SYNC_INTERVAL_MS=0
# Reproducible git: ignore the user's global config (aliases, rerere, hooksPath, signing…).
printf '[init]\n\tdefaultBranch = main\n[advice]\n\tmergeConflict = false\n\tdetachedHead = false\n[core]\n\tpager = cat\n' >"$W/gitconfig"
export GIT_CONFIG_GLOBAL="$W/gitconfig" GIT_CONFIG_NOSYSTEM=1

# ---------- server ----------
step "Start Airspace ($MODE)" "$([ "$MODE" = local ] && echo 'offline mock of the Jira app: same wire contract, real engine' || echo 'the deployed Forge app in Jira')"
if [ "$MODE" = local ]; then
  ADMIN=$(rand 16)
  TOKENS=("demo-alice-$(rand 8)" "demo-bob-$(rand 8)")
  DEMO_TOKENS="${TOKENS[0]},${TOKENS[1]}" DEMO_ADMIN_SECRET="$ADMIN" "${NODE[@]}" "$ROOT/demo/mock.js" >"$W/mock.out" 2>&1 &
  MOCK_PID=$!
  for _ in $(seq 1 100); do [ -s "$W/mock.out" ] && break; sleep 0.1; done
  URL=$(head -1 "$W/mock.out")
  [[ "$URL" == http* ]] || die "mock server did not start: $(cat "$W/mock.out")"
  REPO="demo.local/airspace/tiny-http-$RUN"
  K_ALICE=AIR-101 K_BOB=AIR-102
  say "mock server up at $URL"
else
  LIVE_FILE=${AIRSPACE_LIVE_FILE:-$ROOT/apps/jira/LIVE.local.json}
  if [ ! -f "$LIVE_FILE" ]; then # a git worktree: look in the main checkout
    MAIN=$(cd "$(git -C "$ROOT" rev-parse --git-common-dir)/.." && pwd)
    LIVE_FILE=$MAIN/apps/jira/LIVE.local.json
  fi
  live_key() { "${NODE[@]}" -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(x[process.argv[2]]??""))' "$LIVE_FILE" "$1"; }
  URL=${AIRSPACE_URL:-}
  ADMIN=${AIRSPACE_ADMIN_SECRET:-}
  if [ -z "$URL" ] || [ -z "$ADMIN" ]; then
    [ -f "$LIVE_FILE" ] || die "set AIRSPACE_URL and AIRSPACE_ADMIN_SECRET, or create apps/jira/LIVE.local.json"
    [ -n "$URL" ] || URL=$(live_key url)
    [ -n "$ADMIN" ] || ADMIN=$(live_key adminSecret)
  fi
  [ -n "$URL" ] && [ -n "$ADMIN" ] || die "no server URL / admin secret"
  REPO="demo.live/airspace/tiny-http-$RUN"
  say "live server: Forge web trigger (URL hidden) · repo id $REPO"
fi
adm() { curl -sSf "$@" -H "X-Admin-Secret: $ADMIN" -H 'Content-Type: application/json'; }

if [ "$MODE" = live ]; then
  for who in alice bob; do
    TOKENS+=("$(adm -X POST "$URL/admin/tokens" -d "{\"label\":\"demo-$who-$RUN\",\"repoId\":\"$REPO\"}" | js r.token)")
  done
  K_ALICE=$(adm -X POST "$URL/admin/work-issue" -d '{"summary":"Add jitter to retry backoff"}' | js r.key)
  K_BOB=$(adm -X POST "$URL/admin/work-issue" -d '{"summary":"Cap retry backoff at 5 s"}' | js r.key)
  say "issued one client token per agent (not shown) · work issues $K_ALICE (alice) and $K_BOB (bob)"
fi

# ---------- repo ----------
step "A small project: tiny-http" "bare origin + two clones, one per agent"
git init -q --bare -b main "$W/origin.git"
git clone -q "$W/origin.git" "$W/seed" 2>/dev/null
cp -R "$ROOT/demo/seed/." "$W/seed/"
git -C "$W/seed" -c user.name=demo -c user.email=demo@example.invalid add -A
git -C "$W/seed" -c user.name=demo -c user.email=demo@example.invalid commit -qm "tiny-http: HTTP client with retries"
git -C "$W/seed" push -q origin main
for who in alice bob; do
  git clone -q "$W/origin.git" "$W/$who"
  git -C "$W/$who" config user.name "$who"
  git -C "$W/$who" config user.email "$who@example.invalid"
  mkdir -p "$W/cfg-$who"
done
say "src/http/retry.js — backoffDelay() is where both agents will work:"
sed -n '15,19p' "$W/seed/src/http/retry.js" | sed 's/^/      /'

step "Each agent connects its clone to Airspace" "airspace init: repo config + git hooks + Claude Code hooks; the token comes from Jira"
printf '%s\n' "${TOKENS[0]}" | as alice airspace init --server "$URL" --token-stdin --repo-id "$REPO" --base main
as alice git add .airspace.json
as alice git commit -qm "Add Airspace config"
as alice git push -q origin main
git -C "$W/bob" pull -q --ff-only
printf '%s\n' "${TOKENS[1]}" | q bob init --server "$URL" --token-stdin >/dev/null
say "bob-codex pulled .airspace.json and ran init with its own token"

# ---------- work ----------
step "alice-claude: add jitter to the retry backoff ($K_ALICE)"
as alice git switch -qc "feat/$K_ALICE-jitter"
as alice airspace intent "Add jitter to retry backoff" --issue "$K_ALICE"
replace_in "$W/alice/src/http/retry.js" '  return exp;' '  const jitter = Math.random() * exp * 0.2; // spread out retry storms
  return exp + jitter;'
as alice git commit -qam "Add jitter to retry backoff"
as alice git --no-pager show --stat --format='%h %s' HEAD

step "bob-codex: cap the retry backoff at 5 s ($K_BOB)" "same function, same lines — and neither agent knows about the other"
as bob git switch -qc "feat/$K_BOB-cap"
as bob airspace intent "Cap retry backoff at 5 s" --issue "$K_BOB"
replace_in "$W/bob/src/http/retry.js" '  factor: 2,' '  factor: 2,
  maxDelayMs: 5000,'
replace_in "$W/bob/src/http/retry.js" '  return exp;' '  return Math.min(exp, opts.maxDelayMs ?? 5000);'
as bob git commit -qam "Cap retry backoff at 5 s"
as bob git --no-pager show --stat --format='%h %s' HEAD

step "Both sync: only metadata leaves the machine" "line ranges, fingerprints and salted identifier hashes; never source lines"
as alice airspace sync --force
as bob airspace sync --force

# ---------- radar ----------
step "The radar: a HIGH overlap, before anyone opens a pull request"
as alice airspace radar --force
as bob airspace status
RADAR=$(q bob radar --force --json)
HIGH=$(echo "$RADAR" | js 'r.overlaps.filter(o=>o.severity==="HIGH"&&o.action==="decision").length')
[ "$HIGH" -ge 1 ] || die "expected a HIGH overlap that needs a decision"
DEC=$(echo "$RADAR" | js 'r.decisions[0]?.id ?? ""')
[ -n "$DEC" ] && [ "$(echo "$RADAR" | js 'r.decisions[0].state')" = OPEN ] || die "expected an OPEN decision"
DK=$(echo "$RADAR" | js 'r.decisions[0].jiraKey ?? ""')
say "decision ${DEC:0:12} is OPEN${DK:+ — Jira issue $DK, assigned to the owner}"

step "An agent is about to edit those lines: Airspace nudges it" "the Claude Code PreToolUse hook that init installed (≤ 2 lines, only when it applies)"
HOOK_IN=$(printf '{"hook_event_name":"PreToolUse","tool_name":"Edit","cwd":"%s","tool_input":{"file_path":"%s","old_string":"  return exp + jitter;","new_string":"x"}}' "$W/alice" "$W/alice/src/http/retry.js")
printf '%s%s%s@%s%s $ %s\n' "$(who_color alice)$B" alice "$R$DIM" "feat/$K_ALICE-jitter" "$R" "(Claude Code: Edit src/http/retry.js)"
(cd "$W/alice" && AIRSPACE_CONFIG_DIR="$W/cfg-alice" "${NODE[@]}" "$AIRSPACE_BIN" hook-pre-edit <<<"$HOOK_IN") >"$W/nudge.json"
NUDGE=$("${NODE[@]}" -e 'const s=require("fs").readFileSync(process.argv[1],"utf8").trim();console.log(s?JSON.parse(s).hookSpecificOutput.additionalContext:"")' "$W/nudge.json")
[ -n "$NUDGE" ] || die "expected a nudge for alice"
printf '%s\n' "$NUDGE" | sed 's/^/    /'

step "Before the decision, nobody may merge" "clearance is what the Bitbucket merge check (App 2) asks for"
as bob airspace clearance || true

# ---------- decide ----------
BOB_ID=$(echo "$RADAR" | js "r.sessions.find(s=>s.issueKey==='$K_BOB').id")
CHOICE=$(echo "$RADAR" | js "r.decisions[0].a==='$BOB_ID'?'A_FIRST':'B_FIRST'")
# decide "<step title>" "<note>": the owner's choice (bob's cap first), in Jira or through the admin API
decide() {
  if [ "$MODE" = live ] && [ "$DECIDE_IN_JIRA" = 1 ]; then
    step "$1" "in Jira: open ${DK:-the decision issue} → choose \"$K_BOB merges first\""
    read -r -p "   Decide in Jira now, then press Enter… " _
  else
    step "$1" "in the video this is the click in Jira; here it is the same call through the admin API"
    adm -X POST "$URL/admin/decide" -d "{\"decisionId\":\"$DEC\",\"choice\":\"$CHOICE\",\"note\":\"$2\"}" |
      js '"decision "+r.decision.id.slice(0,12)+" → "+r.decision.state+" ("+r.decision.choice+")"' | sed 's/^/    /'
  fi
}
decide "The owner decides: the cap merges first, jitter goes on top" "Cap first; jitter rebases on top of the cap."

# ---------- plan + clearance ----------
step "Merge plan + clearance" "pushing runs the pre-push hook: an exact sync of the pushed commit"
as bob git push -q origin "feat/$K_BOB-cap"
as alice git push -q origin "feat/$K_ALICE-jitter"
as alice airspace status
as bob airspace clearance || die "bob should be CLEARED"
rc=0; as alice airspace clearance || rc=$?
[ $rc -ne 0 ] || die "alice should be BLOCKED until bob merges"
V=$(q alice clearance --json || true)
[ "$(echo "$V" | js 'r.verdict+" "+r.reasons.map(x=>x.code).join(",")')" = "BLOCKED ORDER" ] || die "expected BLOCKED (ORDER) for alice, got: $(echo "$V" | js 'r.verdict')"

# ---------- merge in order ----------
step "Merge in order — first bob-codex's cap"
as bob git switch -q main
as bob git pull -q --ff-only
as bob git merge -q --no-ff --no-edit "feat/$K_BOB-cap"
as bob git push -q origin main
curl -sSf -X POST "$URL/merged" -H "Authorization: Bearer ${TOKENS[1]}" -H 'Content-Type: application/json' \
  -d "{\"repoId\":\"$REPO\",\"branch\":\"feat/$K_BOB-cap\"}" >/dev/null
say "reported merged (Bitbucket's on-merge event does this for real)"

step "Then alice-claude rebases onto the cap and keeps both changes" "the conflict was decided up front, so resolving it is mechanical"
as alice git fetch -q origin
as alice git rebase -q origin/main || true
git -C "$W/alice" checkout -q --ours src/http/retry.js # during a rebase "ours" is main (with bob's cap)
replace_in "$W/alice/src/http/retry.js" '  return Math.min(exp, opts.maxDelayMs ?? 5000);' '  const jitter = Math.random() * exp * 0.2; // spread out retry storms
  return Math.min(exp + jitter, opts.maxDelayMs ?? 5000);'
git -C "$W/alice" add src/http/retry.js
say "alice-claude resolves it as decided: keep bob's cap, put the jitter inside it"
as alice env GIT_EDITOR=true git rebase --continue >/dev/null
as alice git --no-pager diff origin/main -- src/http/retry.js
as alice npm test --silent -- --test-reporter=dot
as alice git push -q --force-with-lease origin "feat/$K_ALICE-jitter"
as alice airspace sync --force

step "alice-claude asks again"
rc=0; as alice airspace clearance || rc=$?
if [ $rc -ne 0 ]; then
  V=$(q alice clearance --json || true)
  [ "$(echo "$V" | js 'r.reasons.map(x=>x.code).join(",")')" = DECISION ] || die "alice blocked for an unexpected reason"
  say "alice's lines changed since the decision (the rebase), so Airspace re-asks the owner: decisions are pinned to the code"
  decide "The owner confirms: same call, on the code as it is now" "Confirmed after the rebase."
  as alice airspace clearance || die "alice should be CLEARED after the owner confirmed"
fi
V=$(q alice clearance --json | js r.verdict)
[ "$V" = CLEARED ] || die "expected CLEARED, got $V"
as alice git switch -q main
as alice git pull -q --ff-only
as alice git merge -q --no-ff --no-edit "feat/$K_ALICE-jitter"
as alice git push -q origin main
curl -sSf -X POST "$URL/merged" -H "Authorization: Bearer ${TOKENS[0]}" -H 'Content-Type: application/json' \
  -d "{\"repoId\":\"$REPO\",\"branch\":\"feat/$K_ALICE-jitter\"}" >/dev/null
as alice git --no-pager log --oneline --graph -6

printf '\n%s━━ Done: CLEARED — both changes merged in the decided order. The conflict was a decision, not a surprise. %s\n' "$B$GRN" "$R"
[ "$MODE" = local ] || printf '%s   Jira: work issues %s, %s%s%s\n' "$DIM" "$K_ALICE" "$K_BOB" "${DK:+, decision issue $DK}" "$R"
