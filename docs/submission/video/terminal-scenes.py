#!/usr/bin/env python3
"""The terminal scenes (6, 7, 12) as animated terminals, each moment on its spoken word.

  python3 terminal-scenes.py            # renders clips/scene-06.mp4, scene-07.mp4, scene-12.mp4
  python3 terminal-scenes.py 6 --json   # print scene 6's script instead (for ../cards/terminal.html)

Every line shown is real output from the recorded runs (the transcripts on the video-review
release), trimmed to what the narration talks about: no line is invented, long hashes are cut
with "…". The timing comes from ../voiceover/out/cues.json and words.json (elevenlabs.py), so
"heads-up", "Blocked" and "Cleared" appear when the voice says them. Each clip is exactly its
scene's slot long (next scene's start minus this one's), so assemble.py uses it as is.
Needs node 22+, Chrome or Chromium and ffmpeg (through ../cards/render-anim.mjs).
"""
import argparse
import json
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

HERE = Path(__file__).resolve().parent
VO = HERE.parent / "voiceover" / "out"
CARDS = HERE.parent / "cards"
CLIPS = HERE / "clips"


class Timeline:
    def __init__(self, n: int):
        cues = json.loads((VO / "cues.json").read_text())
        rows = cues["scenes"]
        i = next(k for k, r in enumerate(rows) if r["n"] == n)
        self.t0 = rows[i]["start"]
        self.slot = (rows[i + 1]["start"] if i + 1 < len(rows) else cues["end"] + 2.0) - self.t0
        self.words = [w for w in json.loads((VO / "words.json").read_text())["words"]
                      if w.get("type") == "word" and self.t0 <= w["start"] < self.t0 + self.slot]

    def at(self, phrase: str, nth: int = 1) -> float:
        """Scene-relative time at which `phrase` (one or more words) starts being said."""
        want = [re.sub(r"\W", "", p).lower() for p in phrase.split()]
        got = [re.sub(r"\W", "", w["text"]).lower() for w in self.words]
        hits = [k for k in range(len(got)) if got[k:k + len(want)] == want]
        if len(hits) < nth:
            sys.exit(f"scene words: {phrase!r} not said; the narration changed, update terminal-scenes.py")
        return round(self.words[hits[nth - 1]]["start"] - self.t0, 2)


def cmd(at, text, pane=None, end=None, **prompt):
    st = {"at": round(at, 2), "type": "cmd", "text": text, "prompt": prompt}
    if end is not None:
        st["end"] = round(end, 2)
    if pane:
        st["pane"] = pane
    return st


def out(at, lines, pane=None, style="", gap=0.06):
    st = {"at": round(at, 2), "type": "out", "lines": lines, "style": style, "gap": gap}
    if pane:
        st["pane"] = pane
    return st


def scene06() -> tuple[dict, float]:
    T = Timeline(6)
    A = dict(pane="alice", user="alice")  # the pane titles carry the branches
    B = dict(pane="bob", user="bob")
    never, overlap, heads = T.at("never code"), T.at("overlap shows up"), T.at("heads-up")
    nobody, bob_first, rebases = T.at("Nobody merges"), T.at("Bob goes first"), T.at("rebases")
    conflict, decided, cleared = T.at("conflict Git sees"), T.at("already decided"), T.at("Cleared")
    steps = [
        {"at": 0.0, "type": "banner", "kicker": "Two AI agents · two clones · real git",
         "text": "Both sync: only metadata leaves the machine"},
        cmd(0.3, "airspace sync --force", end=1.6, **A),
        out(1.8, ["Synced: delta 0 hunk(s) up, 0 removed · head 36c29b6 · radar v9 (refreshed)"], pane="alice"),
        cmd(2.4, "airspace sync --force", end=3.6, **B),
        out(3.8, ["Synced: delta 0 hunk(s) up, 0 removed · head 65be054 · radar v11 (refreshed)"], pane="bob"),
        out(never - 0.2, ["» line ranges, fingerprints and salted identifier hashes; never source lines"], pane="alice", style="note"),
        {"at": overlap - 0.6, "type": "banner", "kicker": "The radar", "text": "A HIGH overlap, before anyone opens a pull request"},
        cmd(overlap - 1.4, "airspace status", end=overlap - 0.3, **B),
        out(overlap - 0.1, ["Overlaps with you (1):",
                            "  HIGH  src/http/retry.js  alice-claude (AIR-26) line 18 · decision",
                            "Decisions (1):",
                            "  OPEN  AIR-28 src/http/retry.js  alice-claude vs bob-codex"], pane="bob", gap=0.12),
        {"at": heads - 2.9, "type": "banner", "kicker": "Claude Code hook", "text": "An agent is about to edit those lines: Airspace nudges it"},
        cmd(heads - 2.7, "(Claude Code: Edit src/http/retry.js)", end=heads - 1.0, **A),
        out(heads - 0.3, ["Airspace: bob-codex (AIR-27: \"Cap retry backoff at 5 s\") is editing src/http/retry.js line 18 — same lines as yours.",
                          "Decision AIR-28 is OPEN for this overlap; merge waits for it."], pane="alice", style="warn", gap=0.35),
        {"at": nobody - 0.4, "type": "banner", "kicker": "The merge check asks the same", "text": "Before the decision, nobody may merge"},
        cmd(nobody - 0.9, "airspace clearance", end=nobody - 0.1, **B),
        out(nobody + 0.1, ["BLOCKED (merge blocked) · feat/AIR-27-cap @ 65be054",
                           "- DECISION: Decision e737ead2… on src/http/retry.js is OPEN; it must be decided before merging."], pane="bob", gap=0.2),
        {"at": bob_first - 0.6, "type": "banner", "kicker": "Decided in Jira: bob's cap first, then alice's jitter", "text": "Merge in order"},
        cmd(bob_first - 0.9, "airspace clearance", end=bob_first - 0.15, **B),
        out(bob_first, ["CLEARED · feat/AIR-27-cap @ 65be054"], pane="bob"),
        cmd(bob_first + 0.6, "git push -q origin main", end=rebases - 0.8, pane="bob", user="bob"),
        out(rebases - 0.6, ["» reported merged (Bitbucket's on-merge event does this for real)"], pane="bob", style="note"),
        {"at": rebases - 0.3, "type": "banner", "kicker": "Decided up front, so resolving it is mechanical",
         "text": "alice-claude rebases onto the cap"},
        cmd(rebases - 1.3, "git rebase -q origin/main", end=rebases + 0.2, **A),
        out(conflict - 0.1, ["CONFLICT (content): Merge conflict in src/http/retry.js"], pane="alice"),
        out(decided - 0.1, ["» alice-claude resolves it as decided: keep bob's cap, put the jitter inside it"], pane="alice", style="note"),
        cmd(decided + 0.3, "airspace clearance", end=cleared - 0.15, **A),
        out(cleared, ["CLEARED · feat/AIR-26-jitter @ 094534c"], pane="alice"),
    ]
    script = {"title": "tiny-http — two AI agents, two clones, real git, real CLI", "layout": "split",
              "panes": [{"id": "alice", "title": "<b class='u-alice'>alice-claude</b> feat/AIR-26-jitter"},
                        {"id": "bob", "title": "<b class='u-bob'>bob-codex</b> feat/AIR-27-cap"}],
              "steps": steps}
    return script, T.slot


def scene07() -> tuple[dict, float]:
    T = Timeline(7)
    S = dict(sign="$")
    Q = dict(sign=">")
    no_cli, declares, checks = T.at("No CLI"), T.at("declares its task"), T.at("checks the file")
    brief, open_, asks = T.at("briefing"), T.at("decision is open"), T.at("Can I open")
    blocked, owner = T.at("Blocked"), T.at("owner decides")
    server = "airspace"
    steps = [
        {"at": 0.0, "type": "banner", "kicker": "Best app with Atlassian MCP", "text": "Any agent joins through Atlassian's MCP server"},
        cmd(0.2, "claude mcp list", end=1.1, **S),
        out(1.3, ["Checking MCP server health…"], style="dim"),
        out(2.1, [f"{server}: https://mcp.atlassian.com/forge/322bfdcd-0c4e-4284-99b9-858c0a6e8b80 (HTTP) - ✓ Connected"], style="ok"),
        out(no_cli, ["# Atlassian's MCP server. No CLI install, no client token: OAuth with your Atlassian account."], style="dim"),
        {"at": declares - 1.1, "type": "clear"},
        {"at": declares - 1.0, "type": "banner", "kicker": "Claude Code, no CLI, no token", "text": "Declare the task, check the file, get a briefing"},
        out(declares - 0.3, [{"text": f"● {server} - airspace-declare (MCP)(issue: \"AIR-26\", intent: \"Add jitter to retry backoff\")", "style": "tool"}]),
        out(checks - 0.1, [{"text": f"● {server} - airspace-check (MCP)(paths: \"src/http/retry.js\")", "style": "tool"}]),
        out(brief - 0.1, [{"text": f"● {server} - airspace-brief (MCP)(repo: \"bitbucket.org/airspace-demo/tiny-http\")", "style": "tool"},
                          {"text": "  └ Airspace brief for mcp-agent [AIR-26 feat/AIR-26-jitter]: 1 overlap, 1 open decision", "style": "warn"}], gap=0.3),
        out(open_ - 1.4, ["- HIGH src/http/retry.js: same lines as codex-backoff [AIR-27] line 18 · decision AIR-29 OPEN, no owner yet"], style="warn"),
        {"at": asks - 0.9, "type": "clear"},
        {"at": asks - 0.8, "type": "banner", "kicker": "The owner decides, not the agent", "text": "Can I open the pull request?"},
        cmd(asks - 0.6, "Can I open the PR?", end=asks + 0.6, **Q),
        out(blocked - 0.8, [{"text": f"● {server} - airspace-clearance (MCP)(branch: \"feat/AIR-26-jitter\", headSha: \"77dc4b5…\")", "style": "tool"}]),
        out(blocked, ["  └ verdict: BLOCKED",
                      "  - Decision d5358fd2… on src/http/retry.js is OPEN; it must be decided before merging."], style="bad", gap=0.4),
        out(owner - 0.5, [{"text": "● No, not yet. Airspace clearance came back BLOCKED for feat/AIR-26-jitter … Decision AIR-29 is still open. … Someone needs to own it and decide it in Jira.", "style": "claude"}]),
    ]
    return {"title": "Claude Code — ~/tiny-http (feat/AIR-26-jitter)", "layout": "single", "steps": steps}, T.slot


def scene12() -> tuple[dict, float]:
    T = Timeline(12)
    S = dict(sign="$")
    tests, honest = T.at("500"), T.at("honest about")
    only, possible = T.at("only sees work"), T.at("possible means")
    steps = [
        {"at": 0.0, "type": "banner", "kicker": "Tested", "text": "507 automated tests; every phase checked live"},
        cmd(0.0, "npm test", end=max(0.5, tests - 0.4), **S),
        out(tests - 0.1, ["✓ every input the skill names for a tool exists in the App 1 manifest"], style="ok"),
        out(tests + 0.2, ["ℹ\ufe0e tests 507", "ℹ\ufe0e suites 15", "ℹ\ufe0e pass 507", "ℹ\ufe0e fail 0"], gap=0.12),
        cmd(tests + 1.2, "npm run test:engine:coverage", end=tests + 2.6, **S),
        out(tests + 2.9, ["file       | line % | branch % | funcs %", "all files  |  99.77 |    95.36 |   99.44"], gap=0.15),
        {"at": honest - 1.3, "type": "clear"},
        {"at": honest - 1.2, "type": "banner", "kicker": "And honest", "text": "The limits are in the README"},
        cmd(honest - 1.2, "sed -n '/^## Limits/,+4p' README.md", end=honest - 0.15, **S),
        out(honest + 0.3, [{"text": "## Limits (honest)", "style": "head"}]),
        out(only - 0.2, ["- Airspace only sees participants. It sees work reported through the CLI or MCP."]),
        out(possible - 0.3, ["- Silent conflict detection is a heuristic. POSSIBLE means \"these changes share a changed identifier\", not proof of a bug."]),
    ]
    return {"title": "airspace — tests", "layout": "single", "steps": steps}, T.slot


SCENES = {6: scene06, 7: scene07, 12: scene12}


def render(n: int) -> None:
    script, slot = SCENES[n]()
    q = "s=" + urllib.parse.quote(json.dumps(script, ensure_ascii=False), safe="")
    CLIPS.mkdir(exist_ok=True)
    subprocess.run(["nice", "-n", "10", "node", str(CARDS / "render-anim.mjs"), "--page", "terminal.html",
                    "--name", f"scene-{n:02d}", "--len", f"{slot:.3f}", "--out", str(CLIPS), "--query", q], check=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("scenes", nargs="*", type=int, help="6, 7 and/or 12 (default: all three)")
    ap.add_argument("--json", action="store_true", help="print the scripts instead of rendering")
    a = ap.parse_args()
    for n in a.scenes or sorted(SCENES):
        if n not in SCENES:
            sys.exit(f"no terminal scene {n} (one of {sorted(SCENES)})")
        if a.json:
            script, slot = SCENES[n]()
            print(json.dumps({"scene": n, "len": round(slot, 3), **script}, ensure_ascii=False, indent=1))
        else:
            render(n)
