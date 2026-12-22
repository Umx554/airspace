#!/usr/bin/env python3
"""Render the narration with ElevenLabs (the voice we ship), one request per scene.

Writes the same files as voiceover.py, so ../video/assemble.py reads them unchanged:

  out/scene-NN.mp3        each scene, edge silence trimmed, our own lead/tail, -14 LUFS
  out/voiceover-full.mp3  all scenes back to back (the video follows the voice)
  out/cues.json           each scene's start and length on that track
  out/words.json          word timestamps of the full track (ElevenLabs speech-to-text), which
                          ../video/sound.py and assemble.py use to time sounds and card reveals

Usage (stdlib only; needs ffmpeg and an ElevenLabs API key in ELEVENLABS_API_KEY or ~/.elevenlabs-key):

  python3 elevenlabs.py                 # all scenes, then the full track, cues and words
  python3 elevenlabs.py --scenes 4,6    # re-take some scenes, then rebuild the full track
  python3 elevenlabs.py --reuse         # no API calls: rebuild from the raw takes (e.g. new --tempo)

The voice is the premade male voice "Will" on eleven_multilingual_v2 at speed 1.13, then 1.05x
with pitch kept (about 171 words a minute). The free plan allows non-commercial use with
attribution, so the video description credits ElevenLabs. The key never goes in the repo.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from voiceover import load_scenes  # noqa: E402  (stdlib only)

OUT = HERE / "out"
API = "https://api.elevenlabs.io/v1"
VOICE = "bIHbv24MWmeRgasZH58o"  # "Will", an ElevenLabs premade voice
MODEL = "eleven_multilingual_v2"
SETTINGS = {"stability": 0.45, "similarity_boost": 0.8, "style": 0.15, "use_speaker_boost": True, "speed": 1.13}
# Spoken forms for the TTS only. ElevenLabs says "AI", "MCP", "CLI" and "SQL" well on its own.
SAY = [(r"\bretry\.js\b", "retry J S"), (r"\bMAX_BACKOFF\b", "max backoff"), (r"\bREADME\b", "read me"),
       (r"\bUI Kit\b", "U I Kit")]
LEAD, TAIL, GAP = 0.2, 0.35, 0.5  # seconds: before a scene, after it, and between scenes


def key() -> str:
    k = os.environ.get("ELEVENLABS_API_KEY")
    p = Path.home() / ".elevenlabs-key"
    if not k and p.exists():
        k = p.read_text().strip()
    if not k:
        sys.exit("set ELEVENLABS_API_KEY or put the key in ~/.elevenlabs-key")
    return k


def spoken(text: str) -> str:
    for pattern, repl in SAY:
        text = re.sub(pattern, repl, text)
    return text


def post(url: str, body: bytes, headers: dict) -> bytes:
    req = urllib.request.Request(url, data=body, headers={"xi-api-key": key(), **headers})
    for attempt in range(3):
        try:
            return urllib.request.urlopen(req, timeout=300).read()
        except urllib.error.HTTPError as e:
            msg = e.read().decode(errors="replace")[:300]
            if e.code in (400, 401, 402, 403, 422) or "quota" in msg:
                sys.exit(f"ElevenLabs {e.code}: {msg}")
            print(f"  retrying after {e.code}: {msg}")
            time.sleep(3 * (attempt + 1))
    sys.exit("ElevenLabs kept failing")


def tts(text: str, prev: str, nxt: str, dest: Path, seed: int) -> None:
    body = {"text": text, "model_id": MODEL, "voice_settings": SETTINGS, "seed": seed,
            "previous_text": prev, "next_text": nxt}  # neighbours keep the intonation flowing across scenes
    dest.write_bytes(post(f"{API}/text-to-speech/{VOICE}?output_format=mp3_44100_128",
                          json.dumps(body).encode(), {"Content-Type": "application/json"}))


def words(audio: Path, dest: Path) -> None:
    """Word timestamps via ElevenLabs speech-to-text (multipart upload, stdlib only)."""
    b = "----airspace" + str(int(time.time()))
    parts = [f'--{b}\r\nContent-Disposition: form-data; name="model_id"\r\n\r\nscribe_v1\r\n'.encode(),
             f'--{b}\r\nContent-Disposition: form-data; name="timestamps_granularity"\r\n\r\nword\r\n'.encode(),
             f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="{audio.name}"\r\n'
             f'Content-Type: audio/mpeg\r\n\r\n'.encode() + audio.read_bytes() + b"\r\n",
             f"--{b}--\r\n".encode()]
    dest.write_bytes(post(f"{API}/speech-to-text", b"".join(parts), {"Content-Type": f"multipart/form-data; boundary={b}"}))


def ff(*a: str) -> None:
    subprocess.run(["nice", "-n", "10", "ffmpeg", "-loglevel", "error", "-y", *a], check=True)


def duration(p: Path) -> float:
    return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)],
                                capture_output=True, text=True, check=True).stdout)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scenes", help="comma-separated scene numbers to (re)take, e.g. 4,6 (default: all)")
    ap.add_argument("--seed", type=int, default=11, help="same seed, same take; change it for another take")
    ap.add_argument("--tempo", type=float, default=1.05, help="extra speed-up with pitch kept (ffmpeg atempo)")
    ap.add_argument("--reuse", action="store_true", help="no API calls for scenes that already have a raw take")
    ap.add_argument("--no-words", action="store_true", help="skip the speech-to-text word timestamps")
    args = ap.parse_args()
    scenes = load_scenes()
    want = {int(x) for x in args.scenes.split(",")} if args.scenes else None
    OUT.mkdir(exist_ok=True)
    for i, sc in enumerate(scenes):
        raw = OUT / f"scene-{sc['n']:02d}.raw.mp3"
        if (want is None or sc["n"] in want) and not (args.reuse and raw.exists()):
            prev = spoken(scenes[i - 1]["text"]) if i else ""
            nxt = spoken(scenes[i + 1]["text"]) if i + 1 < len(scenes) else ""
            tts(spoken(sc["text"]), prev, nxt, raw, args.seed)
        if not raw.exists():
            sys.exit(f"scene {sc['n']}: no raw take yet; run without --reuse")
        trim = "silenceremove=start_periods=1:start_threshold=-50dB"
        ff("-i", str(raw), "-af", f"{trim},areverse,{trim},areverse,atempo={args.tempo},"
           f"adelay={int(LEAD * 1000)},apad=pad_dur={TAIL},loudnorm=I=-14:TP=-1.5:LRA=11",
           "-ar", "48000", "-ac", "1", "-b:a", "192k", str(OUT / f"scene-{sc['n']:02d}.mp3"))
    inputs, filters, rows, t = [], [], [], 0.0
    for i, sc in enumerate(scenes):
        p = OUT / f"scene-{sc['n']:02d}.mp3"
        d = duration(p)
        rows.append({"n": sc["n"], "name": sc["name"], "start": round(t, 3), "dur": round(d, 3)})
        inputs += ["-i", str(p)]
        ms = int(t * 1000)
        filters.append(f"[{i}:a]adelay={ms}|{ms}[a{i}]")
        t += d + GAP
    end = rows[-1]["start"] + rows[-1]["dur"]
    filters.append("".join(f"[a{i}]" for i in range(len(scenes))) +
                   f"amix=inputs={len(scenes)}:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11[out]")
    full = OUT / "voiceover-full.mp3"
    ff(*inputs, "-filter_complex", ";".join(filters), "-map", "[out]", "-ar", "48000", "-b:a", "192k", str(full))
    (OUT / "cues.json").write_text(json.dumps({"scenes": rows, "end": round(end, 3)}, indent=1) + "\n")
    if not args.no_words:
        words(full, OUT / "words.json")
    for r in rows:
        print(f"{int(r['start'] // 60)}:{r['start'] % 60:04.1f}  scene {r['n']:2d} {r['name']}  ({r['dur']:.1f}s)")
    print(f"end {int(end // 60)}:{end % 60:04.1f} (must stay under 5:00)")


if __name__ == "__main__":
    main()
