#!/usr/bin/env node
// airspace CLI entry. The pre-edit hook runs on every Read/Edit an agent makes, so it
// loads only hook.js (no engine, no git, no network) to keep startup minimal (D20).
const argv = process.argv.slice(2);

if (argv[0] === 'hook-pre-edit') {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (buf += c));
  process.stdin.on('error', () => process.exit(0));
  process.stdin.on('end', async () => {
    try {
      const { preEdit } = await import('./hook.js');
      const out = preEdit(JSON.parse(buf || '{}'), {
        now: process.env.AIRSPACE_NOW ? Number(process.env.AIRSPACE_NOW) : Date.now(),
      });
      if (out) process.stdout.write(out + '\n');
    } catch {
      /* never block the tool call */
    }
    process.exit(0);
  });
} else {
  const { main } = await import('./index.js');
  process.exitCode = await main(argv);
}
