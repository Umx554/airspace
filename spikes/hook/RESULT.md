# Spike 0.6: Claude Code PreToolUse hook adds a context line

Date: 2026-12-16. Claude Code 2.1.337, Node 26.14.0, Surface Pro 2017 (4 cores, powersave governor).
Architecture reference: docs/ARCHITECTURE.md §9.3.

## Summary

| # | Criterion | Result |
|---|---|---|
| 1 | Find the hooks spec: stdin JSON and a supported non-blocking way to add context | **PASS** |
| 2 | `pre-edit.js` prints the line only on a match, always exits 0, runs in < 50 ms | **PASS** on behaviour. **FAIL** on the < 50 ms budget. Median is about 77 ms, and Node startup alone takes about 77 ms on this machine (see Timing). |
| 3 | Sandbox with project `.claude/settings.json` and engine.c, plus a headless run that shows the line reached the model | **PASS**. One headless run, cost $0.0033. |
| 4 | The hook never blocks the edit | **PASS** |

## 1. Spec (source: https://code.claude.com/docs/en/hooks, raw markdown at https://code.claude.com/docs/en/hooks.md)

**PreToolUse input**
> In addition to the common input fields, PreToolUse hooks receive `tool_name`, `tool_input`, and `tool_use_id`.

> For the file tools `Write`, `Edit`, and `Read`, `tool_input.file_path` is always absolute

Edit `tool_input`: `file_path` ("Absolute path to the file to edit"), `old_string` ("Text to find and replace"), `new_string` ("Replacement text"), `replace_all` (boolean).
Write `tool_input`: `file_path`, `content`.
The common fields are `session_id`, `prompt_id`, `transcript_path`, `cwd`, `scratchpad_dir`, `permission_mode`, `effort` and `hook_event_name`. They arrive on stdin for command hooks.

**MultiEdit does not exist any more.** The current docs never mention it. The `init` tool list in the headless run contained `Edit`, `NotebookEdit` and `Write`, and no `MultiEdit`. Keeping `MultiEdit` in the matcher does no harm, because the docs treat a `|` list of plain names as exact names.

**Adding context without blocking: `hookSpecificOutput.additionalContext`**
From "PreToolUse decision control":
> | `additionalContext` | String added to Claude's context alongside the tool result. See Add context for Claude |

```json
{ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "allow", "permissionDecisionReason": "My reason here", "updatedInput": { "field_to_modify": "new value" }, "additionalContext": "Current environment: production. Proceed with caution." } }
```
From "Add context for Claude":
> The `additionalContext` field passes a string from your hook into Claude's context window. Claude Code wraps the string in a system reminder and inserts it into the conversation at the point where the hook fired. Claude reads the reminder on the next model request, but it doesn't appear as a chat message in the interface.
>
> * PreToolUse, PostToolUse, PostToolUseFailure, and PostToolBatch: next to the tool result

> Write the text as factual statements rather than imperative system instructions. [...] Text framed as out-of-band system commands can trigger Claude's prompt-injection defenses

The hook leaves out `permissionDecision`, so the call goes through the normal permission flow:
> Exit code 0 with no output means the hook has no decision to report, so the tool call continues through the normal permission flow. The hook can deny the call, but staying silent doesn't approve it.

**Plain stdout does NOT work for PreToolUse.** The docs list where plain stdout reaches Claude, and PreToolUse is not on the list:
> On these events, your plain-text stdout reaches Claude or the compaction summary: `UserPromptSubmit`, `UserPromptExpansion`, `SessionStart`, and `PostModelSwitch` [...] `PreCompact`
> Claude never sees stderr from a hook that exits 0.

Other spec points:
- `additionalContext` is capped at 10,000 characters.
- The default timeout for a command hook is 600 s.
- From the docs: "On `PreToolUse`, a timed-out `command` [...] hook doesn't block the tool call" unless `onFailure: "block"` is set.
- Only exit 2 or `permissionDecision: "deny"` blocks a call.

**What this means for Airspace:** the docs say the reminder is placed "next to the tool result". So for Edit, Claude reads the notice in the same model request in which it first sees the edit's result, which is after that edit was applied. A nudge can therefore steer only the agent's later edits, not the edit that triggered it. That matches the "never blocks" design in §9.3.

## 2. Script: `pre-edit.js`

See `spikes/hook/pre-edit.js`. It:
1. reads stdin JSON,
2. turns `\` into `/` in `tool_input.file_path`,
3. tests the path against `/(^|[\\/])engine\.c$/`,
4. on a match, prints `{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"Airspace: Agent-B (PAY-14) is editing lines 200–340 of engine.c"}}`,
5. otherwise prints nothing.

Every error is swallowed and it always calls `process.exit(0)`.

Unit checks, all exiting 0:
- Edit on `.../engine.c` prints the JSON.
- Write on `other.c` prints nothing.
- Garbage stdin prints nothing.
- Empty stdin prints nothing.
- A Windows path `C:\p\engine.c` prints the JSON.

### Timing (20 runs each, wall clock including the pipe)
| Command | min | median | p95 | max |
|---|---|---|---|---|
| `node pre-edit.js` | 46 ms | 77 ms | 111 ms | 116 ms |
| `node -e ''` (bare Node startup) | 45 ms | 78 ms | 97 ms | 104 ms |
| `node --jitless pre-edit.js` | 49 ms | 80 ms | 97 ms | 127 ms |
| Inside Claude Code (debug log) | n/a | 68 ms | n/a | n/a |

The script's own work adds nothing measurable. The < 50 ms budget fails because Node takes about 45–80 ms just to start on this Surface, which runs the powersave governor. The `--jitless` row shows that cutting V8 compilation work does not help, since the time is spent starting Node itself. To get under 50 ms, the real `airspace hook-pre-edit` needs a lighter runtime: a compiled binary (Go, Rust or C), or a Node single-executable or startup snapshot (not measured). A shell pre-filter does not get under the budget: any edit on a matching path still has to start Node.

## 3. Sandbox and headless run

`sandbox/.claude/settings.json`:
```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit",
        "hooks": [
          { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/../pre-edit.js\"", "timeout": 5 }
        ]
      }
    ]
  }
}
```
`sandbox/engine.c` is a 10-line C file. It was put back to its original content after the run.

The command, run in `sandbox/`. `--setting-sources project` keeps the user's global settings out of the run.
```
claude -p "Add a comment line at the top of engine.c saying hello. After the edit, repeat verbatim any notice or system reminder starting with 'Airspace:' that you saw during this task, or say NONE." \
  --allowedTools Edit Read --setting-sources project --model haiku --max-budget-usd 0.5 \
  --output-format stream-json --verbose --debug-file <scratch>/run1.debug
```
What came out:
- **Debug log:** `Hook PreToolUse:Edit [node "$CLAUDE_PROJECT_DIR/../pre-edit.js"] finished with status 0 (68ms)`, followed by `Hook PreToolUse (...) provided additionalContext (63 chars)`.
- **Session transcript:** it has an attachment rendered as `<system-reminder>\nPreToolUse:Edit hook additional context: Airspace: Agent-B (PAY-14) is editing lines 200–340 of engine.c\n</system-reminder>`.
- **The model's final answer:** "The edit hook returned this notice, repeated verbatim as you asked: Airspace: Agent-B (PAY-14) is editing lines 200–340 of engine.c". It also noted that the range did not match the 11-line file, and it did not act on the notice.
- **Format:** the model receives the text as `PreToolUse:Edit hook additional context: <text>` inside a system reminder.

## 4. Non-blocking

- The Edit tool result was "has been updated successfully". engine.c got `// Hello` as line 1.
- `permission_denials: []`, and the process exited 0.
- The hook never sets `permissionDecision` and never exits 2, so by the spec it cannot deny the call.
- If the hook crashes or times out on PreToolUse, the call still goes ahead, because `onFailure: "block"` is not set.

## Notes
- The headless run left its session transcript in `~/.claude/projects/-home-umx-Projects-airspace-spikes-hook-sandbox/`. Claude Code writes that for every run, and it is outside the spike folder.
- `$CLAUDE_PROJECT_DIR` resolved to `sandbox/` even though the sandbox sits inside the airspace repo.
