# Voiceover (generated)

**The published video uses Kokoro** (`voiceover_kokoro.py`, Apache 2.0, voice `af_heart`). It runs on a laptop CPU with no GPU, no PyTorch and no reference clip: `uv run voiceover_kokoro.py` (model files and usage are in the script's header). It reads the same transcript and writes the same `out/` files as the Chatterbox script below, which we keep as the alternative.

Nobody on the team narrates, so the voiceover is generated with **Chatterbox** (Resemble AI, MIT license, open source; no account, the text stays on the machine). `voiceover.py` renders the narration from [`../VIDEO-transcript.txt`](../VIDEO-transcript.txt), scene by scene, with natural pauses, levelled for YouTube.

Chatterbox was archived by its authors in August 2026 (no more updates), but it still installs and runs. Every file it writes carries Resemble AI's inaudible Perth watermark, so say in the Devpost text that the narration is AI-generated.

## Where to run it

On a machine with an NVIDIA GPU (the Asus Zephyrus, or Umar's machine). It also runs on CPU or Apple's MPS, but slowly, and it needs about 3–4 GB of free memory: **not on the 8 GB MacBook Air.**

Needs: [uv](https://docs.astral.sh/uv/) (it installs Python 3.11 and Chatterbox by itself) and `ffmpeg` on PATH.

## 1. A reference clip (sets the voice)

Chatterbox copies the voice of a short reference clip. Record **about 10 seconds** of one male speaker talking normally (not reading the script) in a quiet room, saved as WAV. Use **only a voice you have the right to use**: your own, a teammate's with their OK, or a public-domain recording. Never someone else's voice. The clip stays out of git (`.gitignore` excludes audio files).

## 2. Check the text and timing (no model, seconds)

```sh
python3 docs/submission/voiceover/voiceover.py --dry-run
```

It shows every sentence as the voice will say it ("retry J S", "max backoff", "M C P") and flags scenes likely to run over their slot in [`../VIDEO.md`](../VIDEO.md).

## 3. Render

```sh
cd docs/submission/voiceover
uv run voiceover.py --ref ~/my-voice-10s.wav --scenes 1      # one scene first: listen to it
uv run voiceover.py --ref ~/my-voice-10s.wav                 # then all 13
```

Output in `out/`: `scene-01.wav` … `scene-13.wav`, the same as levelled `.mp3`, `voiceover-full.mp3` (scenes in order, never overlapping) and `cues.txt` (the real start time of every scene, for lining up the screen recording in the edit).

## If it sounds off

| Problem | Try |
|---|---|
| Flat, robotic | `--exaggeration 0.6` (0.5 is the default; higher is livelier and a bit faster) |
| Too fast | `--cfg 0.3` |
| One sentence garbled | re-render that scene with another take: `--scenes 4 --seed 11` |
| A word said wrong | add it to `SAY` at the top of `voiceover.py` (spoken form only; captions keep the written form) |
| Still not natural enough | `--model turbo` (Chatterbox Turbo, 350M), or a better reference clip: clearer, more relaxed, no background noise |

Check the total in the output stays under **5:00**.
