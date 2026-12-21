# Demo video: script and shot list (P9.1)

**Target length 4:10. Hard limit: under 5:00.** Judges may stop watching at 3:00, so the first three minutes tell the whole story: the problem, the Jira app, two agents, MCP and the Bitbucket check. The last 70 seconds add depth: architecture, privacy, tests and limits.

Entry: **Apps for Software Teams**, bonus **Best app with Atlassian MCP**.

Spoken pace is about 150 words a minute. Each scene's narration fits its time slot. Read it as written, or say the same thing in your own words with the same facts.

## Shot list

| Time | Scene | On screen | Narration |
|---|---|---|---|
| 0:00–0:20 | **1. Hook** | Title card: "Airspace", then the line *Git sees your code after you're done. Airspace sees it while you work.* Then one stat card: "27.7% of ~107k agent pull requests have merge conflicts (AgenticFlict, arXiv 2604.03551)". | "Teams run AI coding agents next to their developers, each in its own branch, blind to the others. In one study of over a hundred thousand agent pull requests, more than one in four hit a merge conflict. Git sees your code after you're done. Airspace sees it while you work." |
| 0:20–0:35 | **2. The problem** | Four short lines appear one by one: *Late. The wrong person resolves it. Some conflicts are invisible. Noise.* | "Today, you find a conflict at merge time, after the work's done. Whoever merges second sorts it out, often an agent, not the code's owner. Some conflicts git can't even see. Airspace turns each one into an early decision." |
| 0:35–0:52 | **3. Jira: load the demo** | Jira project "Shop" on the clean site → **Airspace** in the project navigation → empty state → click **Load demo scenario**. The radar fills in: alice-claude, bob-codex, carol (human), dave-cursor. | "Here's Airspace in Jira, installed from our link on a brand-new site. One click loads a demo: four sessions, three AI agents and one person, all run through the real engine." |
| 0:52–1:15 | **4. Overlaps and the silent conflict** | Scroll to **Overlaps**. Point at HIGH `src/http/retry.js`, MED `src/http/client.js` next to carol, then POSSIBLE with `MAX_BACKOFF`. Caption: *POSSIBLE = a shared changed identifier in different files. Git merges this cleanly.* | "Two agents are changing the same lines of retry.js. That's a high overlap. Carol, a human, is working next to them. That's medium. And here's one git can't see: two branches both change MAX_BACKOFF, in different files. Git merges that cleanly, and the behaviour can still break. Airspace flags it as possible. Dave's far away, so he hears nothing." |
| 1:15–1:35 | **5. Decide** | **Decisions** card: both intents side by side ("retry jitter" vs "cap backoff"). Type a note *Cap first; jitter goes on top.* Click **Merge bob-codex first, then alice-claude rebases onto it**. Card shows **Decided**. **Merge plan** now shows alice-claude waiting for bob-codex. Caption: *Design: one card, both intents, five plain choices.* | "So the overlap becomes a decision, with both intents side by side, sent to the owner. I'll pick: cap first, jitter on top. The merge plan follows. On a real repo, this decision is a Jira issue assigned to the owner, and the order goes back into Jira as Blocks links." |
| 1:35–2:10 | **6. Two real agents** | Terminal, `DEMO_PAUSE=3 demo/run.sh --live --decide-in-jira` (cut between step banners). Show in order: `airspace sync` ("metadata only"), radar **HIGH** + decision OPEN, the two-line nudge to alice-claude, `airspace clearance` **BLOCKED**, the decision issue in Jira (decide there), bob **CLEARED** / alice **BLOCKED (ORDER)**, bob merges, alice rebases, alice **CLEARED**, `Done: CLEARED`. Caption: *Technical: real git, real CLI, real Jira issues.* At step 13 the rebase prints git's own `error: could not apply …`: keep it on screen with the caption *The conflict git sees, already decided.* | "Now with real git. Two agents, two clones, one retry function. Each sync sends line ranges and hashes, never code. Airspace spots the overlap before anyone opens a pull request. When alice's agent goes to edit those lines, it gets a two-line heads-up. Nobody can merge yet. The owner decides in Jira. Bob's cleared, and alice waits her turn. Bob merges. Alice rebases, and that's the conflict git sees, already decided: the jitter goes inside the cap. Cleared." |
| 2:10–2:35 | **7. Claude Code over Atlassian MCP** | Claude Code, `/mcp` shows **airspace** connected, 5 tools. Prompt: *"Declare an Airspace session for AIR-16 on this branch, intent 'Add retry jitter', then check src/engine.js and give me the brief."* Show the calls `airspace-declare`, `airspace-check`, `airspace-brief` and the brief text ("same lines as … · decision AIR-… OPEN"). Then prompt *"Can I open the PR?"* → `airspace-clearance` **BLOCKED**; the agent says the owner must decide first. Caption: *Best app with Atlassian MCP: no CLI, no token.* | "Any agent can do this through Atlassian's MCP server. No CLI, no token. Here, Claude Code declares its task, checks the file, and gets a short briefing: someone else is on these lines, and there's an open decision. When it asks to open a pull request, clearance says blocked. And the skill tells it never to decide for the owner." |
| 2:35–2:55 | **8. Bitbucket merge check** | Bitbucket PR, merge checks: ❌ **Airspace clearance** "blocked at … Open decision … must decide it in Jira first". Decide in Jira, click **Rerun** → ✅ "cleared at … No open decisions, merge order satisfied." Caption: *Required (blocking) checks need Bitbucket Premium. On Free and Standard the result is advisory.* | "At merge time, our second Forge app adds a Bitbucket merge check. It fails while the decision's open, and passes once the owner's decided and the order's right. To actually block the merge button, you need Bitbucket Premium. On other plans, it's a recommendation." |
| 2:55–3:05 | **9. Recap** | Title card: *radar → decision → merge order → clearance*. | "The conflict became a decision: early, by the right person, and the merge follows it. Airspace never locks a file, and never blocks anyone's work." |
| 3:05–3:30 | **10. How it's built** | The architecture diagram from the README (mermaid, exported as an image). Highlight: CLI and agents on the left, App 1 for Jira (web trigger, rovo:mcp, engine, Forge SQL, KVS, scheduled trigger, UI Kit), App 2 for Bitbucket. Caption: *Technical implementation.* | "Under the hood, it's two Forge apps. The Jira app stores its data in Forge SQL, serves five tools over MCP, and draws its pages with UI Kit. The second app is the Bitbucket check. One engine makes every call with plain rules, not a language model. And the CLI runs that same engine, so a local warning and the server always agree." |
| 3:30–3:45 | **11. Privacy** | Split screen: a hunk as it leaves the machine (`path`, line ranges, `fp`, salted `ids`) next to the source lines that stay local. Caption: *Source code never leaves the machine. Payload audits prove it.* | "Your source code never leaves your machine. Airspace only gets paths, line ranges and hashes. And our tests check every request our CLI and apps send, to prove there's no code or secrets in it." |
| 3:45–4:00 | **12. Tested and honest** | Terminal: `npm test` summary lines (all passing), then the engine coverage line. Then the README "Limits (honest)" heading. Caption: *Impact: fewer late conflicts, decided by the owner.* | "More than five hundred automated tests, and every phase checked live on real Jira and Bitbucket. And we're honest about the limits: Airspace only sees work that reports to it, and possible means possible, not proven." |
| 4:00–4:10 | **13. Try it** | End card: "Try it in 2 minutes: install link in the README" · `github.com/Umx554/airspace` · "Apps for Software Teams · Best app with Atlassian MCP". | "Install it from the link in our README, click Load demo scenario, and make your first decision in under two minutes. Airspace: conflicts, decided early." |

Where the five judging criteria show up:

| Criterion | Scenes |
|---|---|
| Technical implementation | 6 (real git, CLI, Jira), 7 (MCP), 8 (Bitbucket), 10 (architecture) |
| Design | 3–5 (one-click demo, decision card, merge plan), 6 (two-line nudge) |
| Potential impact | 1–2 (research numbers), 12 |
| Innovation | 4 (silent conflict git can't see), 5 (decision before the merge), 7 (any vendor's agent over MCP) |
| Presentation | One story, in order, in the first three minutes. Captions on every scene |

## Narration: a generated voice that sounds natural

Nobody on the team narrates, so the voice is generated with Chatterbox: see [voiceover/README.md](voiceover/README.md). The narration is written to be spoken: short sentences, contractions, one idea each. To keep it from sounding synthetic:

- **Male voice, from a good reference clip:** about 10 s of one male speaker talking normally (not reading) in a quiet room. The clip decides most of the quality. Use only a voice we have the right to use (our own, or public domain).
- **Render one scene first and listen** before rendering all 13. Re-render a weak scene with another `--seed` instead of keeping it.
- **Natural pauses are built in** (between sentences and scenes). Don't cut them out in the edit: wall-to-wall speech sounds machine-made.
- **Light editing only:** the script levels to −14 LUFS. No extra noise reduction, pitch or "voice enhancer" effects.
- **Lay the voice down first, then cut the screen recording to it,** using the real start times in `out/cues.txt`. [`video/assemble.py`](video/assemble.py) does this in one command (see *Edit and upload*).
- **Say it in Devpost:** the narration is AI-generated (Chatterbox watermarks its audio).

## Recording checklist

**Before recording**
- [ ] Use the latest main, deployed to production (Umar redeploys after the P9 merges).
- [ ] **Jira scenes (3–5):** production app on `airspace-cleansite.atlassian.net`, project "Shop". Click **Reset demo**, then open the Airspace tab once and wait for it to load before you start recording. The first load on a site can take about 30 seconds (cold start and database setup).
- [ ] **Two agents (6):** on Umar's machine (it has `apps/jira/LIVE.local.json`; dry run passed live on 20 Dec, decision AIR-25): `DEMO_PAUSE=3 demo/run.sh --live --decide-in-jira` against the development app, with the dev site's Jira open in a second window to decide. Fallback with no network: `DEMO_PAUSE=3 demo/run.sh --local` (same story, decided by the script). Rehearse once with `DEMO_PAUSE=0`.
- [ ] **MCP (7):** recorded on Umar's machine, whose Claude Code is already authenticated to the **production** app on `one-atlas-gefz.atlassian.net` (project AIR, the Gate 4 site). `/mcp` shows **airspace** with 5 tools, and `skill/SKILL.md` is in the repo as `.claude/skills/airspace/SKILL.md`. Set up the second session first, on another branch, reporting the same lines (for example `src/engine.js:18-7` and `:22-2`, as in Gate 4), so the brief and clearance have something to show. `airspace-cleansite` is only for scenes 3–5.
- [ ] **Bitbucket (8):** workspace `airspace-demo`, repo `airspace-demo`. App 2 is wired to the **development** App 1, so its decision is made on the dev site. Have two branches with an open decision ready, as in the Gate 6 run.
- [ ] Screen at 1920×1080. Terminal font at least 18 pt, dark theme, a short prompt. Browser zoom 110–125%.
- [ ] Hide bookmarks, other tabs, notifications (macOS Focus on), the dock and any personal details.

**Never on screen** (blur in the edit if it slips in)
- web-trigger URLs (`run.sh` shows them as `<airspace-url>`), admin secrets, client tokens, `LIVE.local.json`, `.forge/`, `forge variables` output
- email addresses, account names that aren't the demo personas, OAuth screens that show an email

**Edit and upload**
- [ ] Save each recorded scene, trimmed to the part you want shown, as `video/clips/scene-NN.mp4` (`.mov`, `.mkv` or `.webm` also work): scenes **03, 04, 05, 06, 07, 08, 12**. Scenes 1, 2, 9, 10, 11 and 13 come from the cards, so don't record them. Clip audio is dropped.
- [ ] `cd docs/submission/video && python3 assemble.py --plan` shows every scene's slot and how its clip fits. A short clip holds its last frame, and a long one is sped up to 1.6× at most. Past 1.6× the plan marks it `!!` and the end gets cut, so trim that clip first.
- [ ] `python3 assemble.py --preview` gives a quick 640×360 check. `python3 assemble.py` builds the final 1920×1080 `video/out/airspace-demo.mp4`, with the voice, the shot-list captions over the recordings and a fade at each end, and fails if it runs to 5:00. Before the voice exists, `--no-voice --placeholders` builds a silent timing preview from the planned times.
- [ ] Final length under 5:00. Check that 0:00–3:05 still tells the whole story on its own.
- [ ] No music, or royalty-free music only. No copyrighted music, logos or footage. Atlassian product UI is fine, as it's the platform we build on.
- [ ] Captions: on YouTube, Subtitles → Add → **Upload file → Without timing** with [`VIDEO-transcript.txt`](VIDEO-transcript.txt) (the narration column, about 610 words ≈ 4:05 at 150 wpm), and YouTube times it to the audio. If the spoken words changed, edit the file first.
- [ ] Upload to YouTube as **Public** (not Unlisted, not Private). Open the link in a logged-out window to check it plays (the P9.1 exit criterion).
- [ ] Put the link in the Devpost form (P9.4) and the README.

## YouTube title and description

**Title:** Airspace: merge conflicts become early decisions in Jira (Codegeist 2026)

**Description:**

> Teams run several AI coding agents next to their developers, and none of them can see what the others are changing until merge time. Airspace shows who is changing which lines right now, turns overlapping work into a decision for the right person in Jira, and gates the merge on that decision. That includes the "silent" conflicts git merges cleanly.
>
> Built on Atlassian Forge: a Jira app (project page, issue panel, admin page, five tools on Atlassian's MCP server) and a Bitbucket merge check. Source code never leaves your machine: only paths, line ranges and hashes.
>
> Try it in 2 minutes: the install link and the judges' guide are in the README.
> Code (MIT): https://github.com/Umx554/airspace
>
> Atlassian Codegeist 2026 · Apps for Software Teams · Best app with Atlassian MCP
>
> 0:00 The problem · 0:35 Jira demo · 1:35 Two agents · 2:10 Claude Code over MCP · 2:35 Bitbucket merge check · 3:05 How it's built

## Open questions for the team

- Who narrates: one voice, or Umar for the Jira and Bitbucket parts and Abdullah for the CLI and MCP parts?
- Scene 6: record live (`--live --decide-in-jira`, shows a real Jira decision issue) or local (`--local`, no network risk)? The script assumes live.
- Scene 12: "over five hundred" matches 505 tests after #87 and 99.77% engine coverage; re-check on main on recording day.
