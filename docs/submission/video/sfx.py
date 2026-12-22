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
    a = ap.parse_args()
    if a.demo:
        demo(a.demo)
        print(f"wrote {a.demo}")
