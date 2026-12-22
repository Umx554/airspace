"""Assemble the demo video: title cards + screen recordings + voiceover → one MP4.

The voice is the backbone. Every scene gets the time slot the voiceover gives it (from
../voiceover/out/cues.json), and its picture is fitted to that slot:

  card scenes 1, 2, 9, 10, 11, 13   the PNGs in ../cards/png (no recording needed)
  recorded scenes 3-8, 12           clips/scene-03.mp4 ... (.mp4, .mov, .mkv or .webm)

A clip shorter than its slot holds its last frame; a longer one is sped up to fit (up to
MAX_SPEED, then the end is cut and you are warned). A clip in clips/ also replaces a card
scene, if you want to record one. Clip audio is dropped: only the voice is heard. The
captions from VIDEO.md's shot list are drawn over the recordings (via headless Chrome, like
the cards); card scenes carry their message on the card itself.

Usage (Python 3.9+, ffmpeg; Chrome for captions and placeholders):

  python3 assemble.py --plan                       # show slots and sources, encode nothing
  python3 assemble.py --preview --placeholders     # quick 640x360 build, slates for missing clips
  python3 assemble.py                              # final 1920x1080 → out/airspace-demo.mp4
  python3 assemble.py --no-voice                   # before the voice exists: VIDEO.md times, silent

Upload out/airspace-demo.mp4 to YouTube as Public (VIDEO.md, recording checklist).
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import urllib.parse
from pathlib import Path

HERE = Path(__file__).resolve().parent
SUBMISSION = HERE.parent
sys.path.insert(0, str(SUBMISSION / "voiceover"))
from voiceover import load_scenes  # noqa: E402  (stdlib only at import time)

CARDS = SUBMISSION / "cards"
PNG = CARDS / "png"
VO_OUT = SUBMISSION / "voiceover" / "out"
OUT = HERE / "out"

FPS = 30
MAX_SPEED = 1.6          # speed a long clip up to this factor before cutting its end
END_HOLD = 2.0           # seconds the end card stays after the last word
CAPTION_IN = 0.6         # a scene's first caption appears this long after the scene starts
CAPTION_LEN = 6.5        # and stays this long (or until the scene ends)
BG = "0x0b1220"          # the cards' background, used to pad clips of another aspect ratio

# Card scenes: scene number → card PNGs shown one after another (shares of the slot).
CARD_SCENES = {
    1: [("01-title", 0.45), ("02-stat", 0.55)],
    2: [("03-problem-1", 0.25), ("03-problem-2", 0.25), ("03-problem-3", 0.25), ("03-problem", 0.25)],
    9: [("04-recap", 1.0)],
    10: [("05-architecture", 1.0)],
    11: [("06-privacy", 1.0)],
    13: [("07-end", 1.0)],
}
# Animated cards (../cards/render-anim.mjs), rendered at each scene's exact length. The problem
# card is one animated card whose lines appear on the spoken sentences (words.json, if present).
ANIM_SCENES = {
    1: ["01-title", "02-stat"],
    2: ["03-problem"],
    9: ["04-recap"],
    10: ["05-architecture"],
    11: ["06-privacy"],
    13: ["07-end"],
}
ANIM_SPLIT = {1: "Across"}  # scene 1: the stat card comes in on this word (else 45/55)
PROBLEM_CUES = ["late", "Whoever", "some"]  # scene 2: Late / wrong person / invisible; Noise 2.5 s later
RENDER_ANIM = CARDS / "render-anim.mjs"
CLIP_EXT = (".mp4", ".mov", ".mkv", ".webm")


def run(cmd: list[str]) -> None:
    subprocess.run(["nice", "-n", "10", *cmd], check=True)


def duration(path: Path) -> float:
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                       capture_output=True, text=True, check=True)
    return float(r.stdout.strip())


def captions_of(scene_n: int) -> list[str]:
    """The *Caption: ...* texts in a scene's on-screen column of VIDEO.md, in order."""
    row = re.search(rf"^\| [0-9:–]+ \| \*\*{scene_n}\. [^|]*\| ([^|]*)\|", (SUBMISSION / "VIDEO.md").read_text(), re.M)
    return re.findall(r"[Cc]aption[^*:]*:? \*([^*]+)\*", row.group(1)) if row else []


def find_chrome() -> str | None:
    for c in ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "google-chrome", "chromium",
              "chromium-browser", "/Applications/Chromium.app/Contents/MacOS/Chromium"]:
        if shutil.which(c) or Path(c).is_file():
            return c
    return None


def overlay_png(chrome: str, dest: Path, **params: str) -> Path:
    """Render caption.html with the given query as a transparent 1920x1080 PNG."""
    if not dest.exists():
        url = (CARDS / "caption.html").as_uri() + "?" + urllib.parse.urlencode(params)
        subprocess.run([chrome, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
                        "--default-background-color=00000000", "--window-size=1920,1080", f"--screenshot={dest}", url],
                       capture_output=True, check=True)
        if not dest.exists():
            sys.exit(f"Chrome did not write {dest}")
    return dest


def spoken_at(words: list[dict], word: str, after: float) -> float | None:
    """When `word` is first said after `after` (seconds on the voice track), from words.json."""
    for w in words:
        if w["start"] >= after and w["text"].strip(".,!?\"'") == word:
            return w["start"]
    return None


def anim_parts(n: int, t0: float, slot: float, words: list[dict]) -> list[tuple[str, float, str]]:
    """(card, seconds, extra page query) for an animated card scene."""
    names = ANIM_SCENES[n]
    if len(names) == 2:
        cut = spoken_at(words, ANIM_SPLIT.get(n, ""), t0) if words else None
        first = (cut - t0 - 0.3) if cut and 3 < cut - t0 < slot - 3 else slot * 0.45
        return [(names[0], first, ""), (names[1], slot - first, "")]
    query = ""
    if names[0] == "03-problem" and words:
        at = [spoken_at(words, w, t0) for w in PROBLEM_CUES]
        if all(at):
            rel = [max(0.3, a - t0) for a in at]
            query = "reveal=" + ",".join(f"{x:.2f}" for x in rel + [min(slot - 1.0, rel[-1] + 2.5)])
    return [(names[0], slot, query)]


def plan(args: argparse.Namespace) -> tuple[list[dict], float, Path | None]:
    """Slots from the voice (or VIDEO.md), and each scene's picture source."""
    scenes = load_scenes()
    voice = None
    if args.no_voice:
        starts = {sc["n"]: float(sc["start"]) for sc in scenes}
        end = float(scenes[-1]["start"] + scenes[-1]["slot"])
    else:
        cues_path = args.voice_dir / "cues.json"
        voice = args.voice_dir / "voiceover-full.mp3"
        if not cues_path.exists() or not voice.exists():
            sys.exit(f"no voiceover in {args.voice_dir}: run ../voiceover/voiceover.py first, or pass --no-voice")
        cues = json.loads(cues_path.read_text())
        starts = {c["n"]: float(c["start"]) for c in cues["scenes"]}
        last = cues["scenes"][-1]
        end = last["start"] + last["dur"]
        if sorted(starts) != [sc["n"] for sc in scenes]:
            sys.exit("cues.json and VIDEO.md list different scenes: re-render the voiceover")
    total = end + END_HOLD
    words_path = args.voice_dir / "words.json"
    words = ([w for w in json.loads(words_path.read_text())["words"] if w.get("type") == "word"]
             if voice and words_path.exists() else [])
    order = [sc["n"] for sc in scenes]
    rows = []
    for i, sc in enumerate(scenes):
        n = sc["n"]
        t0 = 0.0 if i == 0 else starts[n]
        t1 = starts[order[i + 1]] if i + 1 < len(order) else total
        clip = next((p for ext in CLIP_EXT for p in [args.clips / f"scene-{n:02d}{ext}"] if p.exists()), None)
        row = {"n": n, "name": sc["name"], "t0": t0, "slot": t1 - t0, "captions": captions_of(n)}
        if clip:
            d = duration(clip)
            speed = min(max(d / row["slot"], 1.0), MAX_SPEED)
            row.update(kind="clip", src=clip, clip_dur=d, speed=speed)
            shown = d / speed
            row["fit"] = (f"hold last frame {row['slot'] - shown:.1f}s" if shown < row["slot"] - 0.05
                          else f"speed {speed:.2f}x" if speed > 1.0 else "exact")
            if d / row["slot"] > MAX_SPEED:
                row["fit"] = f"!! {d:.0f}s clip > {MAX_SPEED}x slot: end cut by {shown - row['slot']:.1f}s, trim it"
        elif n in ANIM_SCENES and args.anim:
            parts = anim_parts(n, t0, row["slot"], words)
            row.update(kind="anim", src=parts, captions=[],
                       fit="animated: " + " + ".join(f"{c} {d:.1f}s" for c, d, _ in parts))
        elif n in CARD_SCENES:
            cards = [(PNG / f"{name}.png", share) for name, share in CARD_SCENES[n]]
            if not all(p.exists() for p, _ in cards):  # e.g. step PNGs not exported: use the full card
                cards = [(p, s) for p, s in cards if p.exists()]
                tot = sum(s for _, s in cards) or 1
                cards = [(p, s / tot) for p, s in cards]
            if not cards:
                sys.exit(f"scene {n}: card PNGs missing in {PNG}; run ../cards/export.sh")
            # The cards carry their own message; a caption bar would cover their content.
            row.update(kind="cards", src=cards, fit="cards", captions=[])
        else:
            row.update(kind="missing", src=None, fit="MISSING: record clips/" + f"scene-{n:02d}.mp4")
        rows.append(row)
    return rows, total, voice


def encode_scene(row: dict, i: int, args: argparse.Namespace, chrome: str | None, seg: Path, last: bool) -> None:
    W, H = args.size
    slot = row["slot"]
    fit = f"scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color={BG},setsar=1"
    inputs, chains = [], []
    if row["kind"] == "missing":
        slate = overlay_png(chrome, OUT / "overlays" / f"slate-{row['n']:02d}.png", slate="1", scene=str(row["n"]), text=row["name"])
        row = {**row, "kind": "cards", "src": [(slate, 1.0)]}
    if row["kind"] == "anim":
        for j, (card, secs, query) in enumerate(row["src"]):
            mp4 = render_anim(card, secs, query)
            inputs += ["-i", str(mp4)]
            chains.append(f"[{j}:v]{fit},fps={FPS},tpad=stop_mode=clone:stop_duration=1,trim=duration={secs:.3f},"
                          f"setpts=PTS-STARTPTS,format=yuv420p[c{j}]")
        k = len(row["src"])
        chains.append("".join(f"[c{j}]" for j in range(k)) + f"concat=n={k}:v=1:a=0[base]")
    elif row["kind"] == "cards":
        for j, (png, share) in enumerate(row["src"]):
            inputs += ["-loop", "1", "-framerate", str(FPS), "-t", f"{slot * share:.3f}", "-i", str(png)]
            chains.append(f"[{j}:v]{fit},fps={FPS},format=yuv420p[c{j}]")
        k = len(row["src"])
        chains.append("".join(f"[c{j}]" for j in range(k)) + f"concat=n={k}:v=1:a=0[base]")
    else:
        inputs += ["-i", str(row["src"])]
        chains.append(f"[0:v]setpts=PTS/{row['speed']:.4f},{fit},fps={FPS},"
                      f"tpad=stop_mode=clone:stop_duration={slot:.3f},trim=duration={slot:.3f},setpts=PTS-STARTPTS,format=yuv420p[base]")
    cur = "base"
    caps = row["captions"] if (chrome and not args.no_captions) else []
    for c, text in enumerate(caps):
        png = overlay_png(chrome, OUT / "overlays" / f"caption-{row['n']:02d}-{c + 1}.png", text=text)
        idx = inputs.count("-i")
        inputs += ["-loop", "1", "-framerate", str(FPS), "-i", str(png)]
        # The first caption near the start of the scene; a second one (scene 6: the rebase)
        # over the scene's last seconds, where the narration says it.
        if c == 0:
            a, b = CAPTION_IN, min(slot - 0.3, CAPTION_IN + CAPTION_LEN, slot / 2 if len(caps) > 1 else slot)
        else:
            a, b = max(slot / 2, slot - CAPTION_LEN - 0.4), slot - 0.4
        chains.append(f"[{idx}:v]scale={W}:{H},format=rgba[o{c}]")
        chains.append(f"[{cur}][o{c}]overlay=0:0:enable='between(t,{a:.2f},{b:.2f})':shortest=0[v{c}]")
        cur = f"v{c}"
    if i == 0:
        chains.append(f"[{cur}]fade=t=in:st=0:d=0.5[fi]"); cur = "fi"
    if last:
        chains.append(f"[{cur}]fade=t=out:st={max(0.0, slot - 0.8):.2f}:d=0.8[fo]"); cur = "fo"
    run(["ffmpeg", "-loglevel", "error", "-y", *inputs, "-filter_complex", ";".join(chains), "-map", f"[{cur}]",
         "-t", f"{slot:.3f}", "-r", str(FPS), "-c:v", "libx264", "-preset", args.preset, "-crf", str(args.crf),
         "-pix_fmt", "yuv420p", "-an", str(seg)])


def render_anim(card: str, secs: float, query: str) -> Path:
    """The card's animation at this exact length, cached in out/anim/ by card, length and query."""
    key = f"{card}-{secs:.2f}" + (f"-{abs(hash(query)) % 10**6}" if query else "")
    dest = OUT / "anim" / f"{key}.mp4"
    if not dest.exists():
        tmp = OUT / "anim" / "tmp"
        tmp.mkdir(parents=True, exist_ok=True)
        cmd = ["nice", "-n", "10", "node", str(RENDER_ANIM), "--len", f"{secs + 0.2:.2f}", "--out", str(tmp)]
        run(cmd + (["--query", query] if query else []) + [card])
        (tmp / f"{card}.mp4").rename(dest)
    return dest


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--clips", type=Path, default=HERE / "clips", help="folder with scene-NN.mp4 recordings")
    ap.add_argument("--voice-dir", type=Path, default=VO_OUT, help="voiceover out/ folder (cues.json, voiceover-full.mp3)")
    ap.add_argument("--no-voice", action="store_true", help="silent build on VIDEO.md's planned times")
    ap.add_argument("--plan", action="store_true", help="print the slots and sources, encode nothing")
    ap.add_argument("--preview", action="store_true", help="640x360, fast and small, for checking the cut")
    ap.add_argument("--placeholders", action="store_true", help="a slate for each missing recording instead of failing")
    ap.add_argument("--no-captions", action="store_true", help="leave the VIDEO.md captions out")
    ap.add_argument("--static-cards", action="store_true", help="the card PNGs instead of the animated cards")
    ap.add_argument("--no-sfx", action="store_true", help="leave out the sound-effects track (voice dir sfx-track.wav)")
    ap.add_argument("-o", "--output", type=Path, help="default out/airspace-demo.mp4 (or -preview.mp4)")
    args = ap.parse_args()
    args.size = (640, 360) if args.preview else (1920, 1080)
    args.anim = not args.static_cards
    if args.anim and not shutil.which("node"):
        print("node not found: using the static card PNGs")
        args.anim = False
    args.preset, args.crf = ("ultrafast", 30) if args.preview else ("medium", 18)
    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            sys.exit(f"{tool} not found")

    rows, total, voice = plan(args)
    print(f"{'scene':<44} {'start':>6} {'slot':>6}  picture")
    for r in rows:
        src = r["src"].name if r["kind"] == "clip" else r["kind"] if r["kind"] in ("cards", "anim") else "-"
        cap = f"  +{len(r['captions'])} caption" if r["captions"] else ""
        print(f"{r['n']:2d}. {r['name']:<40} {r['t0']:6.1f} {r['slot']:6.1f}  {src}: {r['fit']}{cap}")
    print(f"total {int(total // 60)}:{total % 60:04.1f}" + ("" if total < 300 else "   !! over 5:00, the Codegeist limit"))
    missing = [r for r in rows if r["kind"] == "missing"]
    if args.plan:
        return
    chrome = find_chrome()
    if missing and not args.placeholders:
        names = ", ".join("scene-%02d" % r["n"] for r in missing)
        sys.exit(f"missing recordings: {names} in {args.clips} "
                 "(or pass --placeholders for a timing preview)")
    if (missing or any(r["captions"] for r in rows)) and not chrome:
        if missing:
            sys.exit("placeholders need Chrome or Chromium")
        print("Chrome not found: building without captions")
    if total >= 300:
        sys.exit("over 5:00: shorten the narration or the slots before encoding")

    (OUT / "segments").mkdir(parents=True, exist_ok=True)
    (OUT / "overlays").mkdir(parents=True, exist_ok=True)
    segs = []
    for i, r in enumerate(rows):
        seg = OUT / "segments" / f"seg-{r['n']:02d}.mp4"
        print(f"encoding scene {r['n']:2d} ({r['slot']:.1f}s)", flush=True)
        encode_scene(r, i, args, chrome, seg, last=i == len(rows) - 1)
        segs.append(seg)
    listing = OUT / "segments" / "list.txt"
    listing.write_text("".join(f"file '{s.name}'\n" for s in segs))
    video = OUT / "segments" / "video.mp4"
    run(["ffmpeg", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", str(video)])
    dest = args.output or OUT / ("airspace-demo-preview.mp4" if args.preview else "airspace-demo.mp4")
    # The voice is padded to the video's exact length and the mux stops at the shorter stream.
    # Not "-af apad" with an output "-t": that never finishes on ffmpeg 9.1 (Linux), #96 review.
    # The sound-effects track (sound.py) sits on the same timeline as the voice and is mixed under it.
    sfx = args.voice_dir / "sfx-track.wav"
    if voice and sfx.exists() and not args.no_sfx:
        audio = ["-i", str(voice), "-i", str(sfx), "-filter_complex",
                 "[1:a]aformat=channel_layouts=stereo[v];[v][2:a]amix=inputs=2:normalize=0:duration=longest,"
                 f"loudnorm=I=-14:TP=-1.5:LRA=11,apad=whole_dur={total:.3f}[a]",
                 "-map", "0:v", "-map", "[a]", "-shortest", "-c:a", "aac", "-b:a", "192k", "-ar", "48000"]
    elif voice:
        audio = ["-i", str(voice), "-map", "0:v", "-map", "1:a", "-af", f"apad=whole_dur={total:.3f}", "-shortest",
                 "-c:a", "aac", "-b:a", "192k", "-ar", "48000"]
    else:
        audio = ["-map", "0:v", "-an", "-t", f"{total:.3f}"]
    run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(video), *audio, "-c:v", "copy",
         "-movflags", "+faststart", str(dest)])
    got = duration(dest)
    print(f"wrote {dest}  ({int(got // 60)}:{got % 60:04.1f})")
    if got >= 300:
        sys.exit("!! the file is 5:00 or longer: Codegeist rejects it")


if __name__ == "__main__":
    main()
