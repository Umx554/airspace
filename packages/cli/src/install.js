// install.js — idempotent installation of git hooks and Claude Code hooks.
// Hooks never block: every command ends in `|| true` / always exits 0.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './config.js';

export const BEGIN = '# >>> airspace >>>';
export const END = '# <<< airspace <<<';
export const GIT_HOOKS = Object.freeze(['post-commit', 'post-checkout', 'post-merge', 'post-rewrite', 'pre-push']);
export const CLAUDE_MARK = 'airspace-hook';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin.js');

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Shell command that runs this CLI: the current Node + this bin.js, or `override` (e.g. "airspace"). */
export function cliCommand(override) {
  if (override) return override;
  return `${shq(process.execPath)} ${shq(BIN)}`;
}

function hookBlock(name, cmd) {
  // pre-push runs in the foreground (the server must have the pushed SHA before a merge
  // check asks), with stdin passed through; the others sync in the background.
  const line =
    name === 'pre-push'
      ? `${cmd} hook-git pre-push "$@" || true`
      : `${cmd} hook-git ${name} "$@" </dev/null >/dev/null 2>&1 || true`;
  return `${BEGIN}\n# Installed by \`airspace init\`. Never blocks git; remove this block to uninstall.\n${line}\n${END}\n`;
}

/** Replace our block in a hook script, or append it; returns the new content. */
export function mergeHookScript(existing, block) {
  if (!existing) return `#!/bin/sh\n${block}`;
  const re = new RegExp(`${BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`);
  if (re.test(existing)) return existing.replace(re, block);
  return existing.endsWith('\n') ? `${existing}${block}` : `${existing}\n${block}`;
}

/**
 * @returns {{dir:string, changed:string[], unchanged:string[]}}
 */
export function installGitHooks(dir, cmd) {
  fs.mkdirSync(dir, { recursive: true });
  const changed = [];
  const unchanged = [];
  for (const name of GIT_HOOKS) {
    const file = path.join(dir, name);
    let existing = null;
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch {
      existing = null;
    }
    const next = mergeHookScript(existing, hookBlock(name, cmd));
    if (next === existing) {
      unchanged.push(name);
    } else {
      fs.writeFileSync(file, next);
      changed.push(name);
    }
    fs.chmodSync(file, 0o755);
  }
  return { dir, changed, unchanged };
}

function claudeEntries(cmd) {
  return {
    PreToolUse: {
      matcher: 'Read|Edit|Write|MultiEdit|NotebookEdit',
      hooks: [{ type: 'command', command: `${cmd} hook-pre-edit # ${CLAUDE_MARK}`, timeout: 5 }],
    },
    PostToolUse: {
      matcher: 'Edit|Write|MultiEdit|NotebookEdit',
      hooks: [{ type: 'command', command: `${cmd} hook-post-edit # ${CLAUDE_MARK}`, timeout: 5 }],
    },
  };
}

const isOurs = (entry) => (entry?.hooks ?? []).some((h) => String(h.command ?? '').includes(CLAUDE_MARK));

/** Merge our entries into a Claude Code settings object (other hooks are kept untouched). */
export function mergeClaudeSettings(settings, cmd) {
  const out = structuredClone(settings ?? {});
  out.hooks ??= {};
  for (const [event, entry] of Object.entries(claudeEntries(cmd))) {
    const list = Array.isArray(out.hooks[event]) ? out.hooks[event] : [];
    const idx = list.findIndex(isOurs);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    out.hooks[event] = list;
  }
  return out;
}

/**
 * Write the hooks into `<root>/.claude/settings.local.json` (per user, gitignored by
 * Claude Code convention): the commands carry this machine's absolute paths.
 */
export function installClaudeHooks(root, cmd, { file = path.join(root, '.claude', 'settings.local.json') } = {}) {
  const before = readJson(file, null);
  const after = mergeClaudeSettings(before, cmd);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (changed) writeJson(file, after);
  return { file, changed };
}
