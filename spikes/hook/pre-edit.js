#!/usr/bin/env node
// Airspace spike 0.6: Claude Code PreToolUse hook that ADDS a context line, never blocks.
// Reads hook JSON on stdin; if tool_input.file_path matches the test pattern, prints
// { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } } on stdout.
// No permissionDecision is set, so the normal permission flow is untouched. Always exit 0.
'use strict';
const PATTERN = /(^|[\\/])engine\.c$/;
const LINE = 'Airspace: Agent-B (PAY-14) is editing lines 200\u2013340 of engine.c';

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { buf += c; });
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(buf || '{}');
    const ti = input.tool_input || {};
    // Edit/Write: tool_input.file_path. MultiEdit (legacy) also uses file_path.
    const fp = String(ti.file_path || '').replace(/\\/g, '/');
    if (PATTERN.test(fp)) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: LINE },
      }));
    }
  } catch (_) { /* never block: swallow everything */ }
  process.exit(0);
});
process.stdin.on('error', () => process.exit(0));
