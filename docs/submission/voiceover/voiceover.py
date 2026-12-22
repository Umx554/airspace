# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = ["chatterbox-tts==0.1.7"]
# ///
"""Render the demo-video voiceover with Chatterbox (open-source TTS, MIT).

Reads the narration from ../VIDEO-transcript.txt (one paragraph per scene) and the
scene time slots from ../VIDEO.md, then writes into out/:

  scene-01.wav ... scene-13.wav   one file per scene, natural pauses between sentences
  scene-01.mp3 ... scene-13.mp3   the same, levelled to -14 LUFS (YouTube) with ffmpeg
  voiceover-full.mp3              all scenes in order, each at its VIDEO.md start time or
                                  right after the previous one, never overlapping
  cues.txt                        the real start time of every scene, for the video edit
  cues.json                       the same, read by ../video/assemble.py

Usage (on a machine with an NVIDIA GPU, or any machine with patience):

  uv run voiceover.py --ref my-voice-10s.wav             # all scenes
  uv run voiceover.py --ref my-voice-10s.wav --scenes 1,6
  python3 voiceover.py --dry-run                         # check text + timing, no model

The reference clip sets the voice: about 10 s of one male speaker talking normally, in
a quiet room. Use only a voice you have the right to use (your own, a teammate's with
their OK, or a public-domain recording). Never commit it: .gitignore excludes audio.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SUBMISSION = HERE.parent
TRANSCRIPT = SUBMISSION / "VIDEO-transcript.txt"
SCRIPT = SUBMISSION / "VIDEO.md"

# Spoken forms for the TTS only; the transcript and captions keep the written forms.
SAY = [
    (r"\bretry\.js\b", "retry J S"),
    (r"\bMAX_BACKOFF\b", "max backoff"),
    (r"\bMCP\b", "M C P"),
    (r"\bCLI\b", "C L I"),
    (r"\bSQL\b", "S Q L"),
    (r"\bUI Kit\b", "U I Kit"),
    (r"\bREADME\b", "read me"),
    (r"\bAI\b", "A I"),
]

PAUSE_SENTENCE = 0.32   # seconds of silence between sentences
PAUSE_LEAD = 0.25       # before the first sentence of a scene
PAUSE_TAIL = 0.55       # after the last sentence of a scene
GAP_BETWEEN_SCENES = 0.4  # minimum gap when a scene is pushed back by a long one


def load_scenes() -> list[dict]:
    """Scenes from VIDEO.md (number, name, start, end) joined with the transcript paragraphs."""
    rows = re.findall(r"^\| (\d+):(\d\d)–(\d+):(\d\d) \| \*\*(\d+)\. ([^*]+)\*\*", SCRIPT.read_text(), re.M)
    texts = [p.strip() for p in TRANSCRIPT.read_text().split("\n\n") if p.strip()]
    if len(rows) != len(texts):
        sys.exit(f"VIDEO.md has {len(rows)} scenes but VIDEO-transcript.txt has {len(texts)} paragraphs")
    scenes = []
    for (m1, s1, m2, s2, num, name), text in zip(rows, texts):
        start, end = int(m1) * 60 + int(s1), int(m2) * 60 + int(s2)
        scenes.append({"n": int(num), "name": name.strip(), "start": start, "slot": end - start, "text": text})
    return scenes


def spoken(text: str) -> str:
    for pattern, repl in SAY:
        text = re.sub(pattern, repl, text)
    return text


def sentences(text: str) -> list[str]:
    """Split on . ! ? followed by a space and a capital letter, so 'retry.js' stays whole."""
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z])", text.strip())
    return [p.strip() for p in parts if p.strip()]


def dry_run(scenes: list[dict]) -> None:
    total = 0
    for sc in scenes:
        words = len(sc["text"].split())
        est = words / 150 * 60 + PAUSE_LEAD + PAUSE_TAIL + PAUSE_SENTENCE * (len(sentences(sc["text"])) - 1)
        total += est
        flag = "" if est <= sc["slot"] + 2 else "   <-- likely over its slot"
        print(f"scene {sc['n']:2d} {sc['name']:<34} slot {sc['slot']:3d}s  ~{est:4.1f}s  {words:3d} words{flag}")
        for s in sentences(sc["text"]):
            print(f"      | {spoken(s)}")
    print(f"total ~{total / 60:.2f} min of speech (at 150 words a minute)")


def pick_device(want: str) -> str:
    import torch
    if want != "auto":
        return want
    if torch.cuda.is_available():
        return "cuda"
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def render(scenes: list[dict], args: argparse.Namespace) -> None:
    import torch
    import torchaudio as ta

    device = pick_device(args.device)
    print(f"device: {device}  model: {args.model}")
    torch.manual_seed(args.seed)
    if args.model == "turbo":
        from chatterbox.tts_turbo import ChatterboxTurboTTS
        model = ChatterboxTurboTTS.from_pretrained(device=device)
        gen = lambda t: model.generate(t, audio_prompt_path=str(args.ref))
    else:
        from chatterbox.tts import ChatterboxTTS
        model = ChatterboxTTS.from_pretrained(device=device)
        gen = lambda t: model.generate(t, audio_prompt_path=str(args.ref),
                                       exaggeration=args.exaggeration, cfg_weight=args.cfg)
    sr = model.sr
    silence = lambda sec: torch.zeros(1, int(sr * sec))

    out = HERE / "out"
    out.mkdir(exist_ok=True)
    for sc in scenes:
        parts = [silence(PAUSE_LEAD)]
        for i, s in enumerate(sentences(sc["text"])):
            wav = gen(spoken(s)).detach().cpu()
            if wav.dim() == 1:
                wav = wav.unsqueeze(0)
            if i:
                parts.append(silence(PAUSE_SENTENCE))
            parts.append(wav)
        parts.append(silence(PAUSE_TAIL))
        audio = torch.cat(parts, dim=1)
        path = out / f"scene-{sc['n']:02d}.wav"
        ta.save(str(path), audio, sr)
        dur = audio.shape[1] / sr
        flag = "" if dur <= sc["slot"] + 2 else "   <-- over its slot: re-edit the video timing or trim the text"
        print(f"scene {sc['n']:2d}: {dur:5.1f}s (slot {sc['slot']}s){flag}")


def level_and_join(scenes: list[dict]) -> None:
    """-14 LUFS per scene, then one track with every scene at its VIDEO.md start time."""
    if not shutil.which("ffmpeg"):
        print("ffmpeg not found: skipped levelling and the full track (the .wav files are ready)")
        return
    out = HERE / "out"
    have = [sc for sc in scenes if (out / f"scene-{sc['n']:02d}.wav").exists()]
    for sc in have:
        src = out / f"scene-{sc['n']:02d}.wav"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(src),
                        "-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", "48000", "-b:a", "192k",
                        str(src.with_suffix(".mp3"))], check=True)
    if len(have) != len(scenes):
        print("full track skipped: render all scenes first")
        return
    # Each scene starts at its VIDEO.md time, or right after the previous scene if that one ran
    # long, so scenes never overlap. cues.txt lists the real start times for the video edit.
    inputs, filters, cues, cue_rows, t = [], [], [], [], 0.0
    for i, sc in enumerate(have):
        src = out / f"scene-{sc['n']:02d}.mp3"
        dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                    "-of", "csv=p=0", str(src)], capture_output=True, text=True, check=True).stdout)
        start = max(float(sc["start"]), t)
        t = start + dur + GAP_BETWEEN_SCENES
        inputs += ["-i", str(src)]
        ms = int(start * 1000)
        filters.append(f"[{i}:a]adelay={ms}|{ms}[a{i}]")
        cue_rows.append({"n": sc["n"], "name": sc["name"], "start": round(start, 3), "dur": round(dur, 3)})
        cues.append(f"{int(start // 60)}:{start % 60:04.1f}  scene {sc['n']:2d} {sc['name']}  ({dur:.1f}s, planned {sc['start'] // 60}:{sc['start'] % 60:02d})")
    mix = "".join(f"[a{i}]" for i in range(len(have)))
    filters.append(f"{mix}amix=inputs={len(have)}:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11[out]")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *inputs, "-filter_complex", ";".join(filters),
                    "-map", "[out]", "-ar", "48000", "-b:a", "192k", str(out / "voiceover-full.mp3")], check=True)
    (out / "cues.txt").write_text("\n".join(cues) + f"\nend {int(t // 60)}:{t % 60:04.1f}\n")
    (out / "cues.json").write_text(json.dumps({"scenes": cue_rows, "end": round(t, 3)}, indent=1) + "\n")
    print("\n".join(cues))
    print(f"total {int(t // 60)}:{t % 60:04.1f} (must stay under 5:00)")
    print(f"wrote {out / 'voiceover-full.mp3'}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ref", type=Path, help="reference clip (~10 s, one male speaker) that sets the voice")
    ap.add_argument("--scenes", help="comma-separated scene numbers, e.g. 1,6 (default: all)")
    ap.add_argument("--model", choices=["standard", "turbo"], default="standard",
                    help="standard (500M, tunable) or turbo (350M, faster)")
    ap.add_argument("--device", default="auto", help="auto, cuda, mps or cpu")
    ap.add_argument("--exaggeration", type=float, default=0.5, help="standard model only (README default 0.5)")
    ap.add_argument("--cfg", type=float, default=0.5, help="standard model only; ~0.3 slows a fast speaker")
    ap.add_argument("--seed", type=int, default=7, help="same seed, same take; change it for another take")
    ap.add_argument("--dry-run", action="store_true", help="check text, splitting and timing without the model")
    args = ap.parse_args()

    scenes = load_scenes()
    if args.scenes:
        wanted = {int(x) for x in args.scenes.split(",")}
        scenes_to_render = [sc for sc in scenes if sc["n"] in wanted]
    else:
        scenes_to_render = scenes
    if args.dry_run:
        dry_run(scenes_to_render)
        return
    if not args.ref or not args.ref.is_file():
        sys.exit("--ref <clip.wav> is required: a ~10 s clip of the male voice to use (see the docstring)")
    render(scenes_to_render, args)
    level_and_join(scenes)


if __name__ == "__main__":
    main()
