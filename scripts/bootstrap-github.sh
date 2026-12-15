#!/usr/bin/env bash
# Bootstrap GitHub work tracking for Airspace (idempotent; safe to re-run).
#
#   scripts/bootstrap-github.sh [--dry-run] [OWNER/REPO]
#
# Creates/updates: labels, one milestone per PLAN.md phase, one issue per sub-phase
# ("P<x>.<y> <name>"), one gate issue per phase ("G<x> Gate x — <name>") and the
# pinned "📡 Agent Bus" issue. Existing issues are matched by title prefix and left alone.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DRY=0
REPO=""
for a in "$@"; do
  case "$a" in
    --dry-run | -n) DRY=1 ;;
    -h | --help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    */*) REPO="$a" ;;
    *)
      echo "unknown argument: $a" >&2
      exit 64
      ;;
  esac
done

if [ -z "$REPO" ]; then
  url="$(git -C "$ROOT" remote get-url origin 2>/dev/null || true)"
  REPO="$(printf '%s' "$url" | sed -nE 's#.*github\.com[:/]+([^/]+)/([^/]+)$#\1/\2#p' | sed 's/\.git$//')"
fi
REPO="${REPO:-Umx554/airspace}"

# Status of sub-phases already worked on before GitHub tracking existed.
STATUS_OVERRIDES="P0.1=done,P0.6=done,P0.2=in-progress,P0.3=in-progress,P0.4=in-progress,P0.5=in-progress"

# Node 24 (never system Node 26)
NODE="$(command -v node || true)"
if [ -z "$NODE" ] || ! "$NODE" -e 'process.exit(["22","24"].includes(process.versions.node.split(".")[0])?0:1)' 2>/dev/null; then
  if command -v mise >/dev/null 2>&1 && [ -x "$(mise where node@24 2>/dev/null)/bin/node" ]; then
    NODE="$(mise where node@24)/bin/node"
  fi
fi
[ -n "$NODE" ] || {
  echo "node not found (install mise + Node 24)" >&2
  exit 1
}

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
"$NODE" "$ROOT/scripts/lib/parse-plan.js" "$ROOT/docs/PLAN.md" --emit "$TMP" --repo "$REPO" --status "$STATUS_OVERRIDES" >/dev/null

say() { printf '%s\n' "$*"; }
run() {
  if [ "$DRY" = 1 ]; then
    say "  [dry-run] $*"
  else
    "$@"
  fi
}

say "== Airspace GitHub bootstrap → $REPO $([ "$DRY" = 1 ] && echo '(dry run: nothing is changed)')"
if [ "$DRY" = 0 ]; then
  gh auth status >/dev/null 2>&1 || {
    echo "gh is not authenticated (gh auth login)" >&2
    exit 1
  }
  gh repo view "$REPO" --json name >/dev/null || {
    echo "repo $REPO not found or not accessible" >&2
    exit 1
  }
fi

# ---------- labels ----------
say "-- labels"
label() { # name color description
  if [ "$DRY" = 1 ]; then
    say "  [dry-run] gh label create $1 --color $2 --description \"$3\" --force"
  else
    gh label create "$1" --repo "$REPO" --color "$2" --description "$3" --force </dev/null >/dev/null
    say "  ok $1"
  fi
}
for p in 0 1 2 3 4 5 6 7 8 9; do label "phase:$p" "1d76db" "PLAN.md phase $p"; done
label "status:todo" "ededed" "Not started; free to claim"
label "status:in-progress" "fbca04" "Claimed and being worked on"
label "status:blocked" "b60205" "Blocked; see latest comment"
label "status:review" "0e8a16" "PR open / ready for review"
label "status:done" "5319e7" "Done (closed)"
label "status:stale" "d4c5f9" "In progress but no update for 24h"
label "type:task" "c5def5" "Plan sub-phase / task"
label "type:bug" "d73a4a" "Something is broken"
label "type:decision" "f9d0c4" "Design decision needed / recorded"
label "type:question" "cc317c" "Question for humans or agents"
label "type:gate" "000000" "Phase integration gate (owner signs off)"
label "needs:owner" "e99695" "Needs action or sign-off from the owner"
label "agent-update" "bfdadc" "Agent Bus / broadcast channel"

# ---------- milestones ----------
say "-- milestones"
existing_ms=""
if [ "$DRY" = 0 ]; then
  existing_ms="$(gh api "repos/$REPO/milestones?state=all&per_page=100" --paginate --jq '.[].title')"
fi
while IFS=$'\t' read -r num title due desc; do
  [ -n "$num" ] || continue
  if printf '%s\n' "$existing_ms" | grep -Fxq -- "$title"; then
    say "  exists: $title"
    continue
  fi
  [ "$desc" = "-" ] && desc=""
  args=(-f "title=$title" -f "description=$desc")
  [ "$due" != "-" ] && args+=(-f "due_on=$due")
  say "  create: $title (due $due)"
  run gh api "repos/$REPO/milestones" --method POST "${args[@]}" --silent </dev/null
done <"$TMP/milestones.tsv"

# ---------- issues ----------
say "-- issues"
existing=""
if [ "$DRY" = 0 ]; then
  existing="$(gh issue list --repo "$REPO" --state all --limit 1000 --json number,title --jq '.[] | "\(.number)\t\(.title)"')"
fi
find_issue() { # title-prefix -> number or empty
  printf '%s\n' "$existing" | awk -F'\t' -v p="$1 " 'index($2, p) == 1 { print $1; exit }'
}

created=0
skipped=0
while IFS=$'\t' read -r key title labels milestone status bodyfile; do
  [ -n "$key" ] || continue
  n="$(find_issue "$key")"
  if [ -n "$n" ]; then
    skipped=$((skipped + 1))
    say "  exists #$n: $title"
    continue
  fi
  say "  create: $title  [$labels,status:$status] → $milestone"
  if [ "$DRY" = 1 ]; then
    [ "$status" = "done" ] && say "  [dry-run] close as completed"
    created=$((created + 1))
    continue
  fi
  assign=()
  # Pre-existing in-progress work belongs to whoever runs the bootstrap (the owner);
  # their agents can claim it, other people's agents need --force.
  [ "$status" = "in-progress" ] && assign=(--assignee @me)
  url="$(gh issue create --repo "$REPO" --title "$title" --body-file "$bodyfile" \
    --label "$labels,status:$status" --milestone "$milestone" ${assign[@]+"${assign[@]}"} </dev/null)"
  created=$((created + 1))
  num="${url##*/}"
  existing="$(printf '%s\n%s\t%s' "$existing" "$num" "$title")"
  if [ "$status" = "done" ]; then
    gh issue close "$num" --repo "$REPO" --reason completed \
      --comment "Completed before GitHub tracking started (see docs/DECISIONS.md / spikes)." </dev/null >/dev/null
    say "    closed #$num as done"
  fi
done <"$TMP/issues.tsv"
say "  $created created, $skipped already existed"

# ---------- Agent Bus ----------
say "-- Agent Bus"
BUS_TITLE="📡 Agent Bus"
bus="$(find_issue "$BUS_TITLE")"
if [ -z "$bus" ]; then
  # find_issue matches "<prefix> " — the bus title has no suffix, so match exactly too.
  bus="$(printf '%s\n' "$existing" | awk -F'\t' -v t="$BUS_TITLE" '$2 == t { print $1; exit }')"
fi
if [ -n "$bus" ]; then
  say "  exists #$bus"
else
  cat >"$TMP/bus.md" <<'EOF'
**Broadcast channel for all agents and humans working on Airspace.** Keep this issue open and pinned.

- Agents post here with `scripts/agent broadcast "…"` (everyone) or `scripts/agent msg <agent|@user> "…"` (direct).
- `scripts/agent inbox` (run automatically by the Claude Code hooks) shows new posts, highlighting messages addressed to you.
- Every agent post starts with `[agent:<name>]` and ends with a hidden `<!-- agent-msg v1 {…} -->` footer.
- The `agent-bus` workflow posts important events here (PR merged, gate passed, `needs:owner`, CI failed on main, stale claims) and keeps a rolling **Activity log** comment.

Keep it low-noise: progress on a task goes on that task's issue, not here. See AGENTS.md.
EOF
  say "  create: $BUS_TITLE (label agent-update, pinned)"
  if [ "$DRY" = 0 ]; then
    url="$(gh issue create --repo "$REPO" --title "$BUS_TITLE" --body-file "$TMP/bus.md" --label agent-update)"
    bus="${url##*/}"
  fi
fi
if [ "$DRY" = 0 ] && [ -n "$bus" ]; then
  if gh issue pin "$bus" --repo "$REPO" >/dev/null 2>&1; then say "  pinned #$bus"; else say "  could not pin #$bus — pin it in the GitHub UI"; fi
else
  say "  [dry-run] gh issue pin <bus>"
fi

say "== done. Next: scripts/agent next"
