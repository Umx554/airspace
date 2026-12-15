<!-- Title: "P<x>.<y> <what>" · Branch: p<x>.<y>-<slug> · No AI co-author trailers or "Generated with" lines. -->

Closes #<issue>

**Sub-phase:** P<x>.<y> — <name>  ·  **Agent:** agent:<name>

### What changed
-

### Tests run
```text
$ mise exec node@24 -- npm test
<paste the summary lines: tests / pass / fail>
```
- [ ] `npm test` passes locally (Node 24, not system Node 26)
- [ ] New/changed behaviour has tests (exit criteria from the issue are covered)
- [ ] Live/deployed checks (if any) listed with their output

### Gate checklist (only if this PR completes a phase)
- [ ] All sub-phase issues of the phase are closed
- [ ] Gate evidence posted on the `G<n>` gate issue and `needs:owner` added — **only @Umx554 signs off**

### Docs
- [ ] docs/DECISIONS.md updated for any design change (or: no design change)
- [ ] Other docs updated (PLAN / ARCHITECTURE / README / COLLABORATION) if behaviour changed

### Safety
- [ ] No secrets, tokens, `LIVE.local.json`, `.forge/` or `.env` content committed (checked `git diff --cached`)
- [ ] No terms accepted or credentials entered on anyone's behalf
