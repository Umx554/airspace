# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["kokoro-onnx==0.4.9", "soundfile", "numpy"]
# ///
"""Render the demo-video voiceover with Kokoro (open-source TTS, Apache 2.0), on CPU.

Same input and output as voiceover.py (Chatterbox), but needs no GPU and no PyTorch:
Kokoro-82M runs through onnxruntime faster than real time on a laptop CPU, and uses one
of its built-in voices, so no reference clip is needed.

Model files (once, ~350 MB), from the kokoro-onnx releases:
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
Put them in ~/.cache/airspace-voice/ or pass --models DIR.

Usage:
  uv run voiceover_kokoro.py                       # all scenes, voice af_heart
  uv run voiceover_kokoro.py --scenes 1 --voice am_michael
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parent))
import voiceover as vo  # noqa: E402  (scenes, spoken forms, pauses, levelling and joining)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--voice", default="af_heart", help="Kokoro voice id, e.g. af_heart, am_michael, bm_george")
    ap.add_argument("--speed", type=float, default=1.0, help="1.0 = natural; 0.9 slower, 1.1 faster")
    ap.add_argument("--scenes", help="comma-separated scene numbers (default: all)")
    ap.add_argument("--models", type=Path, default=Path.home() / ".cache" / "airspace-voice")
    args = ap.parse_args()

    from kokoro_onnx import Kokoro

    kokoro = Kokoro(str(args.models / "kokoro-v1.0.onnx"), str(args.models / "voices-v1.0.bin"))
    scenes = vo.load_scenes()
    todo = scenes
    if args.scenes:
        wanted = {int(x) for x in args.scenes.split(",")}
        todo = [sc for sc in scenes if sc["n"] in wanted]

    out = vo.HERE / "out"
    out.mkdir(exist_ok=True)
    for sc in todo:
        parts, sr = [], 24000
        for i, s in enumerate(vo.sentences(sc["text"])):
            samples, sr = kokoro.create(vo.spoken(s), voice=args.voice, speed=args.speed, lang="en-us")
            if i:
                parts.append(np.zeros(int(sr * vo.PAUSE_SENTENCE), dtype=np.float32))
            parts.append(samples.astype(np.float32))
        audio = np.concatenate([np.zeros(int(sr * vo.PAUSE_LEAD), dtype=np.float32), *parts,
                                np.zeros(int(sr * vo.PAUSE_TAIL), dtype=np.float32)])
        path = out / f"scene-{sc['n']:02d}.wav"
        sf.write(str(path), audio, sr)
        dur = len(audio) / sr
        flag = "" if dur <= sc["slot"] + 2 else "   <-- over its slot"
        print(f"scene {sc['n']:2d}: {dur:5.1f}s (slot {sc['slot']}s){flag}")
    vo.level_and_join(scenes)


if __name__ == "__main__":
    main()
