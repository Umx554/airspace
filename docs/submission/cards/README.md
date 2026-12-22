# Video cards

The title and graphic cards for the demo video ([../VIDEO.md](../VIDEO.md)), as one self-contained HTML page: no external fonts, scripts or images, so it works offline. The same cards, exported as PNGs, can go into the Devpost image gallery.

| # | File | Video scene | Shows |
|---|---|---|---|
| 1 | `png/01-title.png` | 1. Hook | Title and "Git sees your code after you're done. Airspace sees it while you work." |
| 2 | `png/02-stat.png` | 1. Hook | 27.7% of ~107k agent PRs had merge conflicts (AgenticFlict) |
| 3 | `png/03-problem.png` | 2. The problem | Late · wrong person · invisible · noise (revealed one line at a time) |
| 4 | `png/04-recap.png` | 9. Recap | radar → decision → merge order → clearance |
| 5 | `png/05-architecture.png` | 10. How it's built | Two Forge apps, one pure engine |
| 6 | `png/06-privacy.png` | 11. Privacy | The demo's real `retry.js` edit next to the metadata that leaves the machine |
| 7 | `png/07-end.png` | 13. Try it | Install link in the README, repo, categories |

## Record with the deck

1. Open `index.html` in Chrome and press **F** for full screen. The cards keep a 1920×1080 layout at any window size.
2. **→**, Space or a click goes to the next card; **←** goes back. On card 3, each press reveals the next problem line.
3. `index.html?card=5` opens a single card, and `?card=3&step=4` opens card 3 with all four lines shown.

## Re-export the PNGs

After changing a card:

```sh
docs/submission/cards/export.sh        # needs Google Chrome or Chromium (CHROME=... to override)
```

It writes the seven PNGs to `png/` at 1920×1080. Check each one before you commit it: nothing may overflow its box.

## Animated cards (for the video)

`index.html?anim&card=N` plays card N with motion: the radar sweeps and lights each blip, the 27.7% counts up with its bar, the problem lines and recap steps enter one by one, the architecture builds and its arrows draw in with metadata flowing along them, the privacy lock snaps shut, and the end card settles. The intro finishes by about 3.5 s, then a slow push-in and a drifting background keep a card alive for as long as it is on screen. Without `?anim` the deck and the PNGs are unchanged.

`render-anim.mjs` renders the cards to MP4 frame by frame: it pauses every animation at each frame's exact time, so the video is smooth and identical on every run. It needs Node 22+, Chrome or Chromium, and ffmpeg, and no npm packages. On Linux, install the Inter font first, because the cards are designed for SF Pro.

```sh
cd docs/submission/cards
nice -n 10 node render-anim.mjs                         # all seven cards, 8 s each, into anim/ (gitignored)
nice -n 10 node render-anim.mjs --len 11.4 01-title     # one card, matched to its voice slot
nice -n 10 node render-anim.mjs --len 14 03-problem --query "reveal=0.6,3.1,6.0,9.2"   # problem lines on cue
```

Options: `--len` in seconds, `--fps` (30), `--crf` (16), `--out DIR`. A card renders at about 8 frames a second on a laptop.

## Facts on the cards

Every fact on the cards comes from the repo: the README (problem, the four steps, "never locks a file", the architecture, privacy), docs/PRD.md (the AgenticFlict figure) and `demo/run.sh` plus `demo/seed/src/http/retry.js` (the code on card 6, with the real line numbers). The fields on card 6 are a subset of the engine's `METADATA_FIELDS`. The hash values on it are illustrative, and the card says so. If the product changes, update the card and re-export.
