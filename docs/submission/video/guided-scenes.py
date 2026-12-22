#!/usr/bin/env python3
"""Guided screenshot scenes (3, 4, 5, 8): real Airspace screenshots, timed to the narration.

Writes ../cards/guided/scene-NN.js for ../cards/guided.html, with every step placed on its spoken
word (../voiceover/out/words.json), and with --render renders each one to clips/scene-NN.mp4 at its
exact slot length (cues.json), via ../cards/render-anim.mjs --page guided.html.

  python3 guided-scenes.py                 # write the scene scripts
  python3 guided-scenes.py --render 3,4    # and render those scenes into clips/

The screenshots are real captures of the production app (shots.zip from the team's video-review
release): copy the 2720x1530 originals (hires/) into ../cards/guided/ (gitignored). The rects come
from the live DOM, in 1920x1080 pixels. Labels only explain what is already on screen.
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CARDS = HERE.parent / "cards"
VO = HERE.parent / "voiceover" / "out"
GUIDED = CARDS / "guided"


def union(*rs):
    x0 = min(r[0] for r in rs); y0 = min(r[1] for r in rs)
    x1 = max(r[0] + r[2] for r in rs); y1 = max(r[1] + r[3] for r in rs)
    return [x0, y0, x1 - x0, y1 - y0]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--render", help="comma-separated scenes to render into clips/ (3, 4, 5, 8)")
    args = ap.parse_args()
    cues = json.loads((VO / "cues.json").read_text())
    words = [w for w in json.loads((VO / "words.json").read_text())["words"] if w.get("type") == "word"]
    R = json.loads((GUIDED / "rects.json").read_text())
    order = [c["n"] for c in cues["scenes"]]
    start = {c["n"]: c["start"] for c in cues["scenes"]}
    slot = {n: (start[order[i + 1]] if i + 1 < len(order) else cues["end"] + 2.0) - start[n] for i, n in enumerate(order)}

    def at(n: int, word: str, nth: int = 1) -> float:
        """Seconds into scene n at which `word` is spoken (nth time in the scene)."""
        k = 0
        for w in words:
            if start[n] <= w["start"] < start[n] + slot[n] and re.fullmatch(word + r"[.,!?:\"…]*", w["text"], re.I):
                k += 1
                if k == nth:
                    return round(w["start"] - start[n], 2)
        sys.exit(f"scene {n}: word {word!r} not spoken; the narration changed, update guided-scenes.py")

    r1, r2, r3 = R["shot-01-empty"], R["shot-02-sessions"], R["shot-03-overlaps"]
    r4, r5, r6 = R["shot-04-decision-open"], R["shot-05-decision-note-before-submit"], R["shot-06-decision-decided"]
    r8, r9b = R["shot-08-merge-plan-after"], R["shot-09b-decision-issue-AIR-28-links-and-panel"]
    r10, r11 = R["shot-10-bitbucket-check-failed"], R["shot-11-bitbucket-check-passed"]
    CLERK, CLERK_END = "shot-12-clerk.png", "shot-12b-clerk-answer-end.png"  # the Airspace Clerk in Rovo Chat; optional
    clerk = (GUIDED / CLERK).exists() and (GUIDED / CLERK_END).exists()
    r12, r12b = R.get("shot-12-clerk", {}), R.get("shot-12b-clerk-answer-end", {})

    def clerk_shots() -> list:
        if not clerk:
            return []
        meta = {"title": "Rovo Chat", "sub": "Airspace Clerk, a Rovo agent", "url": "your-site.atlassian.net · Rovo Chat"}
        return [(CLERK, at(8, "Rovo") - 0.3, meta), (CLERK_END, at(8, "decisions") - 0.3)]

    def clerk_steps() -> list:
        if not clerk:
            return []
        return [dict(at=at(8, "Rovo") - 0.1, focus=union(r12["agent_header"], r12["question"]), zoom=1.5, color="accent",
                     label="Ask the Airspace Clerk, a Rovo agent", sub="In plain words, in Rovo Chat"),
                dict(at=at(8, "answers"), focus=union(r12["alice_item"], r12["bob_item"]), zoom=1.35, color="accent",
                     label="Answers from live Airspace data", sub="Who is on which lines of retry.js, and why"),
                dict(at=at(8, "decisions"), focus=r12b["open_decision_line"], zoom=1.5, color="high", pill="OPEN",
                     label="…and which decision is still open"),
                dict(at=at(8, "only"), focus=r12b["chat_panel"], zoom=1.15, color="ok",
                     label="Read-only: it never picks an option", sub="Only the owner decides, in Jira")]

    o3 = r3["rows"]
    rows3 = {k.split()[0] + ("2" if k.endswith("vs carol") and "retry" in k else ""): v for k, v in o3.items()}
    b5 = r5["buttons"]
    li8 = r8["items"]

    scenes = {
        3: dict(title="Jira", sub="Airspace project page", url="a brand-new Jira site · Airspace",
                shots=[("shot-01-empty.png", 0), ("shot-02-sessions.png", at(3, "loads") + 0.3)],
                steps=[
                    # shot-01's rects in rects.json were measured by eye at the wrong scale; these are from the PNG.
                    dict(at=at(3, "This"), focus=[74, 418, 1772, 158], zoom=1.2,
                         label="Airspace, freshly installed on a brand-new Jira site",
                         sub="A live radar of who is changing which code, before anyone merges", color="accent"),
                    dict(at=at(3, "One"), focus=[848, 870, 226, 46], zoom=1.7, click=True,
                         label="One click: Load demo scenario", color="accent"),
                    dict(at=at(3, "loads") + 0.3, panel="team", until=slot[3]),
                ]),
        4: dict(title="Jira", sub="Airspace project page", url="your-site.atlassian.net · Airspace",
                shots=[("shot-02-sessions.png", 0), ("shot-03-overlaps.png", at(4, "Alice's") - 0.2)],
                steps=[
                    dict(at=0.15, focus=r2["sessions_table"], zoom=1.25,
                         label="Radar: who is changing what, right now", sub="Three AI agents and one human, each on their own branch", color="accent"),
                    dict(at=at(4, "Alice's"), focus=rows3["HIGH"], zoom=1.35, pill="HIGH",
                         label="Two agents rewriting the same lines of retry.js", color="high"),
                    dict(at=at(4, "Carol"), focus=rows3["MED"], zoom=1.35, pill="MED",
                         label="A human, a few lines away in client.js", color="med"),
                    dict(at=at(4, "Two"), focus=union(rows3["possible"], rows3["possible2"]), zoom=1.3, pill="POSSIBLE",
                         label="Same setting, MAX_BACKOFF, changed in different files",
                         sub="Git merges this without a conflict, yet the behaviour can still break", color="possible"),
                ]),
        5: dict(title="Jira", sub="Decisions", url="your-site.atlassian.net · Airspace",
                shots=[("shot-04-decision-open.png", 0), ("shot-05-decision-note-before-submit.png", at(5, "Cap") - 0.2),
                       ("shot-06-decision-decided.png", at(5, "Done") - 0.2), ("shot-08-merge-plan-after.png", at(5, "merge", 2) - 0.2),
                       ("shot-09b-decision-issue-AIR-28-links-and-panel.png", at(5, "On", 2) - 0.2)],
                steps=[
                    dict(at=0.15, focus=r4["card"], zoom=1.1, label="The clash becomes a decision", color="accent", spot=True),
                    dict(at=at(5, "both"), focus=union(r4["intent_a"], r4["intent_b"], r4["side_a_label"]), zoom=1.3,
                         label="Both intents, side by side", sub="In each agent's own words, from when it declared its task", color="accent"),
                    dict(at=at(5, "sent"), focus=union(*r4["buttons"].values()), zoom=1.3,
                         label="Plain choices for the code owner",
                         sub="Routed by CODEOWNERS. This demo repo has none, so anyone on the project can decide", color="accent"),
                    dict(at=at(5, "Cap"), focus=union(r5["note_field"], b5["merge_bob_first_CHOSEN_NEXT"]), zoom=1.35,
                         label="Note: \u201cCap first, jitter on top\u201d", sub="then: Merge bob-codex first", color="ok"),
                    dict(at=at(5, "Done"), focus=r6["decided_line"], zoom=1.4, pill="DECIDED",
                         label="bob-codex merges first, alice-claude rebases onto it", color="ok"),
                    dict(at=at(5, "merge", 2), focus=li8["3 alice-claude (blocked, set by a decision)"], zoom=1.45,
                         label="The merge order follows the decision", color="accent"),
                    dict(at=at(5, "On", 2), focus=union(r9b["title"], *r9b["linked_rows"].values()), zoom=1.3,
                         label="On a real repo: a Jira decision issue", sub="Linked to both work issues, assigned to the owner", color="accent"),
                ]),
        8: dict(title="Bitbucket", sub="pull request", url="bitbucket.org · pull request",
                shots=[("shot-10-bitbucket-check-failed.png", 0), ("shot-11-bitbucket-check-passed.png", at(8, "passes") - 0.2)]
                + clerk_shots(),
                steps=[
                    dict(at=0.15, focus=r10["checks_heading_0_of_2"], zoom=1.6,
                         label="Our second Forge app: the Airspace merge check", color="accent"),
                    dict(at=at(8, "fails"), focus=r10["check_popup"], zoom=1.5, pill="DID NOT PASS",
                         label="Blocked: this branch must wait for the decided order", color="high"),
                    dict(at=at(8, "passes"), focus=union(r11["check_popup"], r11["check_row_passed"]), zoom=1.3, pill="PASSED",
                         label="Passes once it's decided and the order is right", color="ok"),
                    dict(at=at(8, "Hard"), focus=[1560, 112, 300, 52], zoom=1.6,
                         label="Bitbucket Premium: a required check blocks the Merge button",
                         sub="Free and Standard: shown as a strong recommendation", color="med"),
                ] + clerk_steps()),
    }
    for n, sc in scenes.items():
        js = {"title": sc["title"], "sub": sc["sub"], "url": sc["url"], "base": 1920,
              "shots": [{"src": s[0], "at": s[1], **(s[2] if len(s) > 2 else {})} for s in sc["shots"]], "steps": sc["steps"]}
        (GUIDED / f"scene-{n:02d}.js").write_text("// generated by video/guided-scenes.py\nwindow.SCENE = "
                                                  + json.dumps(js, ensure_ascii=False, indent=1) + ";\n")
        print(f"scene {n}: {slot[n]:.2f}s, {len(sc['steps'])} steps at " + ", ".join(f"{s['at']:.1f}" for s in sc["steps"]))
    if args.render:
        clips = HERE / "clips"
        (clips / "old").mkdir(parents=True, exist_ok=True)
        for n in (int(x) for x in args.render.split(",")):
            dest = clips / f"scene-{n:02d}.mp4"
            if dest.exists() and not (clips / "old" / dest.name).exists():
                shutil.copy2(dest, clips / "old" / dest.name)
            subprocess.run(["nice", "-n", "10", "node", str(CARDS / "render-anim.mjs"), "--page", "guided.html",
                            "--len", f"{slot[n]:.3f}", "--query", f"scene={n}", "--out", str(clips), f"scene-{n:02d}"], check=True)


if __name__ == "__main__":
    main()
