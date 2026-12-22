"""Sound effects for the demo video: a small timeline mixer and a human typing model.

Stdlib only. The sounds in sfx/ are CC0 (see sfx/SOURCES.md), 48 kHz mono 16-bit WAV.

  from sfx import Mix, typing_times
  m = Mix(seconds=10)
  m.add("whoosh", 1.2)                    # name of sfx/<name>.wav, start time, optional gain_db
  for t in typing_times("airspace sync", start=3.0):
      m.key(t)
  m.write("out/sfx.wav")

python3 sfx.py --demo out/sfx-demo.wav   writes a short reel of every sound, for review.
"""
from __future__ import annotations

import argparse
import array
import math
import random
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
SFX = HERE / "sfx"
RATE = 48000
_cache: dict[str, array.array] = {}


def load(name: str) -> array.array:
    if name not in _cache:
        with wave.open(str(SFX / f"{name}.wav")) as w:
            if (w.getnchannels(), w.getsampwidth(), w.getframerate()) != (1, 2, RATE):
                raise ValueError(f"{name}: expected 48 kHz mono 16-bit")
            _cache[name] = array.array("h", w.readframes(w.getnframes()))
    return _cache[name]


def typing_times(text: str, start: float, seed: int = 1, wpm: float = 95) -> list[float]:
    """Keystroke times for typing `text` like a person: irregular, slower around spaces and
    punctuation, the odd hesitation. 95 wpm ~ a developer typing a command they know. Returns one time per key."""
    rng = random.Random(seed)
    base = 60 / (wpm * 5)          # seconds per character at that speed
    t, times = start, []
    for i, ch in enumerate(text):
        times.append(t)
        gap = base * math.exp(rng.gauss(0, 0.28))           # log-normal spread around the base
        if ch == " ":
            gap *= 1.35
        if ch in ".,:;-/_=":
            gap *= 1.6
        if i + 1 < len(text) and text[i + 1] in "-_./":
            gap *= 1.25                                      # reaching for a symbol
        if rng.random() < 0.06:
            gap += rng.uniform(0.15, 0.35)                   # a short hesitation
        t += min(max(gap, 0.045), 0.6)
    return times


def typing_duration(text: str, seed: int = 1, wpm: float = 95) -> float:
    ts = typing_times(text, 0.0, seed, wpm)
    return ts[-1] + 0.1 if ts else 0.0


class Mix:
    """A mono timeline at 48 kHz; sounds are summed in, then soft-limited on write."""

    def __init__(self, seconds: float, seed: int = 7):
        self.buf = [0.0] * int(seconds * RATE)
        self.rng = random.Random(seed)
        self._last_key = -1

    def add(self, name: str, at: float, gain_db: float = 0.0) -> None:
        self._place(load(name), at, 10 ** (gain_db / 20))

    def key(self, at: float, gain_db: float = 0.0) -> None:
        """One keystroke: a random one of the 32 recorded keys (never the same twice in a row)."""
        n = self.rng.randrange(32)
        if n == self._last_key:
            n = (n + 1) % 32
        self._last_key = n
        self._place(load(f"keys/key-{n + 1:02d}"), at, 10 ** ((gain_db + self.rng.uniform(-2.5, 1.0)) / 20))

    def _place(self, samples: array.array, at: float, gain: float) -> None:
        start = int(at * RATE)
        buf = self.buf
        end = min(len(buf), start + len(samples))
        for i in range(max(0, start), end):
            buf[i] += samples[i - start] * gain

    def write(self, path: str | Path) -> None:
        peak = max((abs(x) for x in self.buf), default=0.0) or 1.0
        drive = 30000 / peak if peak > 30000 else 1.0
        out = array.array("h", (int(math.tanh(x * drive / 32767 * 1.2) / math.tanh(1.2) * 32767) for x in self.buf))
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes(out.tobytes())


def make_bed(seconds: float, path: str | Path) -> None:
    """The background texture: soft, slowly moving air with no notes, beat or melody (not music).

    Stereo pink-noise body that breathes at 0.07/0.083 Hz under a slow phaser, a quiet airy
    shimmer at 0.11 Hz, and warm low noise at 0.045 Hz; seeded, so every build is identical.
    Mix it about 10 dB under the voice with sidechain ducking (see assemble.py)."""
    import subprocess

    d = f"{seconds:.3f}"
    lfo = lambda base, depth, hz, phase: f"volume='{base}+{depth}*sin(2*PI*t*{hz}+{phase})':eval=frame"
    graph = ";".join([
        f"[0]highpass=f=90,lowpass=f=1100,lowpass=f=1100,{lfo(0.75, 0.25, 0.07, 0)}[l]",
        f"[1]highpass=f=90,lowpass=f=1000,lowpass=f=1000,{lfo(0.75, 0.25, 0.083, 1.7)}[r]",
        "[l][r]join=inputs=2:channel_layout=stereo,aphaser=in_gain=0.6:out_gain=0.9:delay=4:decay=0.5:speed=0.1:type=s[body]",
        f"[2]highpass=f=6500,lowpass=f=11000,{lfo(0.5, 0.5, 0.11, 0.6)},volume=-30dB,aformat=channel_layouts=stereo,extrastereo=m=1.5[air]",
        f"[3]lowpass=f=140,lowpass=f=140,{lfo(0.8, 0.2, 0.045, 2.4)},volume=-4dB,aformat=channel_layouts=stereo[warm]",
        f"[body][air][warm]amix=inputs=3:normalize=0,afade=t=in:d=2,afade=t=out:st={max(0.0, seconds - 3):.3f}:d=3,"
        "loudnorm=I=-26:TP=-6:LRA=6[out]",
    ])
    srcs = []
    for color, seed in (("pink", 11), ("pink", 23), ("white", 37), ("brown", 41)):
        srcs += ["-f", "lavfi", "-i", f"anoisesrc=d={d}:c={color}:r={RATE}:s={seed}:a=0.5"]
    subprocess.run(["nice", "-n", "10", "ffmpeg", "-loglevel", "error", "-y", *srcs, "-filter_complex", graph,
                    "-map", "[out]", "-ar", str(RATE), str(path)], check=True)


def demo(path: Path) -> None:
    """Every sound in the order it is used in the video, ~9 s."""
    m = Mix(9.5)
    m.add("swell", 0.0, -3)
    m.add("reveal", 0.35)
    m.add("whoosh", 1.7)
    m.add("ping", 2.6)
    for i, t in enumerate((3.15, 3.38, 3.61)):
        m.add("pop", t, -2 - i)
    for t in typing_times("airspace sync", 4.0, seed=3):
        m.key(t)
    m.add("click", 6.2)
    m.add("blocked", 6.6)
    m.add("decide", 7.5)
    m.add("cleared", 8.3)
    m.write(path)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--demo", type=Path, help="write the review reel to this WAV")
    ap.add_argument("--bed", type=Path, help="write a 25 s sample of the background texture to this WAV")
    a = ap.parse_args()
    if a.bed:
        make_bed(25, a.bed)
        print(f"wrote {a.bed}")
    if a.demo:
        demo(a.demo)
        print(f"wrote {a.demo}")
