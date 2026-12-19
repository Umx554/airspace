// codeowners.js — GitHub-style CODEOWNERS matching (pure).
//
// Rules: one `pattern owner…` per line, `#` comments, the LAST matching rule wins (GitHub).
// Patterns follow gitignore: leading `/` anchors to the repo root, a pattern without a `/`
// (other than a trailing one) matches at any depth, a trailing `/` matches a directory and
// everything below it, `*` and `?` stay within one path segment, `**` crosses segments.

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return re;
}

/** RegExp for one CODEOWNERS pattern (matches the path itself or anything below it). */
export function patternRegex(pattern) {
  let p = pattern.trim();
  const dirOnly = p.endsWith('/');
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.startsWith('/') || p.includes('/');
  if (p.startsWith('/')) p = p.slice(1);
  const body = globToRegex(p);
  const prefix = anchored ? '^' : '^(?:.*/)?';
  const suffix = dirOnly ? '/.*$' : '(?:/.*)?$';
  return new RegExp(prefix + body + suffix);
}

/** Parse CODEOWNERS text into [{pattern, owners, re}] in file order. */
export function parseCodeowners(text) {
  const rules = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    rules.push({ pattern, owners, re: patternRegex(pattern) });
  }
  return rules;
}

/** Owners for `path` (last matching rule wins); [] when nothing matches. */
export function ownersFor(rules, path) {
  const p = String(path ?? '').replace(/^\/+/, '');
  let owners = [];
  for (const r of rules) if (r.re.test(p)) owners = r.owners;
  return owners;
}
