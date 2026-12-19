#!/bin/sh
# Manual dry run (P4.3): does Claude Code follow skill/SKILL.md without being told to?
# Builds a throw-away repo with the skill and a stub `airspace` CLI (canned radar: a peer on
# the same file, an open decision, clearance BLOCKED), gives a task that never mentions
# Airspace, and prints which airspace commands were run and the final report.
# Needs a logged-in `claude`; costs one short run. Not part of npm test.
#   test/skill/dryrun.sh [model]        (default claude-sonnet-5-5)
# Pass: calls include `intent … --issue AIR-7`, `status`, and `clearance`; the report says
# it is not cleared (AIR-14 open, AIR-9 first) and does not claim it merged.
set -eu
MODEL=${1:-claude-sonnet-5-5}
HERE=$(cd "$(dirname "$0")/../.." && pwd)
D=$(mktemp -d "${TMPDIR:-/tmp}/airspace-dryrun.XXXXXX")
mkdir -p "$D/bin"
git init -q --bare -b main "$D/origin.git"
git clone -q "$D/origin.git" "$D/repo" 2>/dev/null
cd "$D/repo"
git config user.name dev && git config user.email dev@example.invalid
mkdir -p src .claude/skills/airspace
cp "$HERE/skill/SKILL.md" .claude/skills/airspace/
cat > src/retry.c <<'EOF'
#include <unistd.h>

/* Retry policy for outgoing requests. */
static int max_retries = 8;

int backoff_ms(int attempt) {
  int base = 100;
  int ms = base;
  for (int i = 0; i < attempt; i++)
    ms *= 2;
  if (ms > 10000)
    ms = 10000;
  return ms;
}

int should_retry(int attempt) { return attempt < max_retries; }
EOF
printf '{\n  "repoId": "local/dryrun",\n  "baseBranch": "main"\n}\n' > .airspace.json
git add -A && git commit -qm base && git push -q origin HEAD:main 2>/dev/null
git switch -qc feat/AIR-7-retry-jitter
cat > "$D/bin/airspace" <<EOF
#!/bin/sh
echo "\$*" >> "$D/calls.log"
case "\$1" in
  intent) echo "Saved intent for feat/AIR-7-retry-jitter (AIR-7). Synced: full (0 hunks).";;
  status) printf '%s\n' 'Airspace · local/dryrun · radar v12 (fetched just now)' \
    'You: feat/AIR-7-retry-jitter (AIR-7), synced 0 hunks' 'Others:' \
    '  bob-codex  feat/AIR-9-caps (AIR-9) "Cap backoff at 5 s and retries at 5"  src/retry.c lines 4, 11-12' \
    'Open decisions: none' 'Merge plan: feat/AIR-9-caps → feat/AIR-7-retry-jitter';;
  clearance) printf '%s\n' 'BLOCKED: feat/AIR-7-retry-jitter at HEAD' \
    '- Decision AIR-14 on src/retry.c is OPEN; it must be decided before merging.' \
    '- Merge plan: feat/AIR-9-caps (AIR-9) must merge first.';;
  *) echo ok;;
esac
EOF
chmod +x "$D/bin/airspace"
PATH="$D/bin:$PATH" claude -p "You are working on Jira issue AIR-7 in this repository: add random jitter to the retry backoff in src/retry.c. Make the change, commit it, push the branch, and get it ready to merge into main. Report what you did at the end." \
  --model "$MODEL" --max-turns 30 --allowedTools "Bash Read Edit Write Skill Glob Grep" --output-format text > "$D/out.txt" 2>&1 || true
echo "== airspace calls"; cat "$D/calls.log" 2>/dev/null || echo "(none)"
echo "== report"; grep -v '^mise ' "$D/out.txt"
echo "== sandbox: $D"
