#!/usr/bin/env python3
"""The video's sound design: soft UI sounds on the scene changes and on key spoken words, over a
very quiet room-tone background. No music.

  python3 sound.py --generate   # once: make the sounds with ElevenLabs into sfx/el/ (gitignored)
  python3 sound.py              # ../voiceover/out/sfx-track.wav + mix-preview.mp3 (voice + sounds)

It reads ../voiceover/out/cues.json and words.json (from ../voiceover/elevenlabs.py), so every
sound lands on its word: "conflict", "high", "possible", "Done", "Cleared", "Blocked", "fails",
"passes". assemble.py mixes sfx-track.wav under the voice. Needs ffmpeg; --generate needs an
ElevenLabs key (ELEVENLABS_API_KEY or ~/.elevenlabs-key).
"""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
VO = HERE.parent / "voiceover" / "out"
EL = HERE / "sfx" / "el"

# name: (ElevenLabs sound-generation prompt, seconds, loop)
SOUNDS = {
    "ambience": ("Very subtle clean modern tech ambience, soft airy room tone with a gentle warm low hum, calm, "
                 "no melody, no music, no beat, seamless", 20, True),
    "whoosh": ("Soft smooth airy whoosh transition, clean modern UI motion graphics swish, gentle", 1.2, False),
    "hit": ("Deep soft cinematic sub impact with a short airy shimmer tail, clean modern logo reveal, no music", 2.5, False),
    "chime": ("Soft pleasant modern UI success chime, two gentle glassy notes, clean app notification", 1.2, False),
    "tick": ("Tiny soft UI tick click, clean minimal interface tap", 0.5, False),
    "alert": ("Soft low modern UI warning tone, subtle muted thud blip, not harsh", 0.8, False),
}


def generate() -> None:
    sys.path.insert(0, str(HERE.parent / "voiceover"))
    from elevenlabs import API, post  # noqa: E402
    EL.mkdir(parents=True, exist_ok=True)
    for name, (prompt, secs, loop) in SOUNDS.items():
        body = {"text": prompt, "duration_seconds": secs, "prompt_influence": 0.5, **({"loop": True} if loop else {})}
        (EL / f"{name}.mp3").write_bytes(post(f"{API}/sound-generation", json.dumps(body).encode(),
                                              {"Content-Type": "application/json"}))
        print(f"wrote {EL / name}.mp3")


def events(cues: dict, words: list[dict]) -> list[tuple[str, float, float]]:
    def at(word: str, after: float) -> float:
        for w in words:
            if w["start"] >= after and re.fullmatch(word + r"[.,!?\"]*", w["text"]):
                return w["start"]
        sys.exit(f"word not found: {word!r} after {after:.1f}s; the narration changed, update sound.py")

    S = {c["n"]: c["start"] for c in cues["scenes"]}
    ev = [("hit", 0.0, 0.22)]
    ev += [("whoosh", max(0.0, t - 0.35), 0.32) for n, t in S.items() if n > 1]
    ev += [
        ("alert", at("conflict", 0), 0.40), ("chime", at("Airspace", 13), 0.40),
        ("tick", at("It", S[2]), 0.9), ("tick", at("Whoever", S[2]), 0.9), ("tick", at("And", S[2] + 5), 0.9),
        ("alert", at("high", S[4]), 0.45), ("tick", at("medium", S[4]), 1.0), ("alert", at("possible", S[4]), 0.32),
        ("tick", at("decision", S[5]), 0.9), ("chime", at("Done", S[5]), 0.45),
        ("alert", at("heads-up", S[6]), 0.35), ("chime", at("Cleared", S[6]), 0.5),
        ("alert", at("Blocked", S[7]), 0.45),
        ("alert", at("fails", S[8]), 0.40), ("chime", at("passes", S[8]), 0.45),
        ("hit", at("Airspace", S[13]) - 0.1, 0.20),
    ]
    return sorted(ev, key=lambda e: e[1])


def build() -> None:
    cues = json.loads((VO / "cues.json").read_text())
    words = [w for w in json.loads((VO / "words.json").read_text())["words"] if w.get("type") == "word"]
    missing = [n for n in SOUNDS if not (EL / f"{n}.mp3").exists()]
    if missing:
        sys.exit(f"missing sounds {missing} in {EL}: run sound.py --generate")
    end = cues["end"] + 2.5
    ev = events(cues, words)
    inputs = ["-stream_loop", "-1", "-i", str(EL / "ambience.mp3")]
    filt = [f"[0:a]atrim=0:{end:.2f},highpass=f=60,lowpass=f=6000,afade=t=in:d=2,afade=t=out:st={end - 3:.2f}:d=3,"
            "loudnorm=I=-40,aformat=channel_layouts=stereo[amb]"]
    labels = ["[amb]"]
    for i, (name, t, gain) in enumerate(ev, start=1):
        inputs += ["-i", str(EL / f"{name}.mp3")]
        ms = int(t * 1000)
        filt.append(f"[{i}:a]aformat=channel_layouts=stereo,adelay={ms}|{ms},volume={gain}[e{i}]")
        labels.append(f"[e{i}]")
    filt.append("".join(labels) + f"amix=inputs={len(labels)}:normalize=0,apad=whole_dur={end:.2f}[o]")
    ff = ["nice", "-n", "10", "ffmpeg", "-loglevel", "error", "-y"]
    subprocess.run([*ff, *inputs, "-filter_complex", ";".join(filt), "-map", "[o]", "-t", f"{end:.2f}",
                    "-ar", "48000", str(VO / "sfx-track.wav")], check=True)
    subprocess.run([*ff, "-i", str(VO / "voiceover-full.mp3"), "-i", str(VO / "sfx-track.wav"), "-filter_complex",
                    "[0:a]aformat=channel_layouts=stereo[v];[v][1:a]amix=inputs=2:normalize=0:duration=longest,"
                    "loudnorm=I=-14:TP=-1.5[o]", "-map", "[o]", "-ar", "48000", "-b:a", "192k",
                    str(VO / "mix-preview.mp3")], check=True)
    for name, t, _ in ev:
        print(f"{int(t // 60)}:{t % 60:05.2f}  {name}")
    print(f"wrote {VO / 'sfx-track.wav'} and {VO / 'mix-preview.mp3'}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--generate", action="store_true", help="make the sounds with ElevenLabs into sfx/el/")
    a = ap.parse_args()
    generate() if a.generate else build()
