#!/usr/bin/env node
// Render the animated cards (index.html?anim) to MP4, one exact frame at a time.
//
//   node render-anim.mjs                       # all seven cards, 8 s each, into anim/
//   node render-anim.mjs --len 11.4 01-title   # one card, 11.4 s long
//   node render-anim.mjs --len 9 03-problem --query "reveal=0.6,2.4,4.1,5.9"
//
// For every frame the page pauses all of its Web Animations at the same time and Chrome takes a
// screenshot, so the output is smooth at any speed and identical on every run. It drives headless
// Chrome directly over the DevTools protocol (Node 22+ has WebSocket built in), so it needs no npm
// packages: only Google Chrome or Chromium (CHROME=... to override) and ffmpeg on PATH.
// A faint static grain dithers the soft background glows, which band in 8-bit video.
// Options: --len S (default 8), --fps N (default 30), --crf N (default 16), --out DIR (default
// anim/), --query "k=v&k2=v2" (extra page parameters). Run it under `nice` on a laptop.
//
//   node render-anim.mjs --page terminal.html --name scene-06 --len 27.2 --query "s=<json>" --out ../video/clips
//
// --page renders another page with the same contract (window.__ready, window.__seek(ms)), with
// ?export&len=S and --query passed through, to <name>.mp4 (--name, or the first card/scene argument).
//   node render-anim.mjs --page guided.html --len 11 --query "scene=4" scene-04
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CARDS = ['01-title', '02-stat', '03-problem', '04-recap', '05-architecture', '06-privacy', '07-end'];

function args(argv) {
  const o = { len: 8, fps: 30, crf: 16, out: join(HERE, 'anim'), query: '', cards: [], page: '', name: '' };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    const val = () => { if (k + 1 >= argv.length) die(`${a} needs a value`); return argv[++k]; };
    if (a === '--len') o.len = Number(val());
    else if (a === '--fps') o.fps = Number(val());
    else if (a === '--crf') o.crf = Number(val());
    else if (a === '--out') o.out = resolve(val());
    else if (a === '--query') o.query = val().replace(/^[?&]/, '');
    else if (a === '--page') o.page = val();
    else if (a === '--name') o.name = val();
    else if (a === '-h' || a === '--help') { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\nimport')[0]); process.exit(0); }
    else if (a.startsWith('-')) die(`unknown option ${a}`);
    else o.cards.push(a.replace(/\.mp4$/, ''));
  }
  if (!(o.len > 0 && o.len <= 120)) die('--len must be between 0 and 120 seconds');
  if (!(o.fps >= 1 && o.fps <= 120)) die('--fps must be between 1 and 120');
  if (o.page) {
    if (!existsSync(resolve(HERE, o.page))) die(`no page ${o.page}`);
    o.cards = [o.name || o.cards[0] || o.page.replace(/\.html$/, '')];  // output: <name>.mp4
    return o;
  }
  if (!o.cards.length) o.cards = CARDS;
  for (const c of o.cards) if (!CARDS.includes(c)) die(`unknown card ${c} (one of: ${CARDS.join(', ')})`);
  return o;
}

function die(msg) { console.error(`render-anim: ${msg}`); process.exit(1); }

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const names = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser'];
  for (const n of names) {
    if (n.startsWith('/')) { if (existsSync(n)) return n; continue; }
    for (const dir of (process.env.PATH || '').split(':')) if (dir && existsSync(join(dir, n))) return join(dir, n);
  }
  die('Chrome/Chromium not found (set CHROME=...)');
}

const sleep = (t) => new Promise((r) => setTimeout(r, t));

async function launch(chrome) {
  const profile = mkdtempSync(join(tmpdir(), 'airspace-anim-'));
  const proc = spawn(chrome, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--mute-audio',
    '--force-device-scale-factor=1', '--window-size=1920,1080', '--disable-gpu', 'about:blank',
  ], { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  for (let k = 0; k < 150 && !existsSync(portFile); k++) await sleep(100);
  if (!existsSync(portFile)) { proc.kill(); die('Chrome did not start'); }
  await sleep(100);
  const port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) { proc.kill(); die('no page target in Chrome'); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('DevTools connection failed')); });
  let id = 0;
  const pending = new Map(), waiters = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { ok, fail } = pending.get(m.id); pending.delete(m.id);
      m.error ? fail(new Error(`${m.error.message} ${m.error.data || ''}`)) : ok(m.result);
    } else if (m.method && waiters.has(m.method)) { waiters.get(m.method)(m.params); waiters.delete(m.method); }
  };
  const send = (method, params = {}) => new Promise((ok, fail) => {
    pending.set(++id, { ok, fail }); ws.send(JSON.stringify({ id, method, params }));
  });
  const once = (method) => new Promise((ok) => waiters.set(method, ok));
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  const close = async () => {
    try { ws.close(); } catch {}
    if (proc.exitCode === null) { const gone = new Promise((r) => proc.once('exit', r)); proc.kill(); await gone; }
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  };
  return { send, once, evaluate, close };
}

function encoder(file, fps, crf) {
  const ff = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-c:v', 'png', '-framerate', String(fps), '-i', '-',
    '-vf', 'noise=alls=3:allf=u,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', 'libx264', '-preset', 'medium',
    '-crf', String(crf), '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-r', String(fps), '-movflags', '+faststart', file,
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((ok, fail) => ff.on('close', (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg exited ${code}`)))));
  const write = (buf) => new Promise((ok) => (ff.stdin.write(buf) ? ok() : ff.stdin.once('drain', ok)));
  return { write, end: () => { ff.stdin.end(); return done; } };
}

const o = args(process.argv.slice(2));
mkdirSync(o.out, { recursive: true });
const cdp = await launch(findChrome());
try {
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  for (const name of o.cards) {
    const n = CARDS.indexOf(name) + 1;
    const url = o.page
      ? `${pathToFileURL(resolve(HERE, o.page)).href}?export&len=${o.len}${o.query ? `&${o.query}` : ''}`
      : `${pathToFileURL(join(HERE, 'index.html')).href}?export&anim&card=${n}&len=${o.len}${o.query ? `&${o.query}` : ''}`;
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url });
    await loaded;
    if (!(await cdp.evaluate('window.__ready'))) die(`${name}: the page has no motion layer`);
    const file = join(o.out, `${name}.mp4`);
    const enc = encoder(file, o.fps, o.crf);
    const frames = Math.round(o.len * o.fps);
    const t0 = Date.now();
    for (let f = 0; f < frames; f++) {
      await cdp.evaluate(`__seek(${(f * 1000) / o.fps})`);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
      await enc.write(Buffer.from(data, 'base64'));
    }
    await enc.end();
    console.log(`${file}  ${o.len}s  ${frames} frames  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
} finally {
  await cdp.close();
}
