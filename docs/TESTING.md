# Airspace — Testing strategy

## Levels
| Level | What | Tool | When |
|---|---|---|---|
| **Unit** | Engine modules, CLI functions, backend handlers (SQL/Jira mocked) | `node --test` + fixtures | Every sub-phase |
| **Component** | CLI against temp git repos + mock server | `node --test`, `git` in tmp dirs | Phase 2 |
| **Deployed** | Forge functions on dev site (curl, Claude Code, Jira UI) | scripts in `test/live/` | Phases 0, 3–6 |
| **Integration gate** | End-to-end scenario per phase (see PLAN.md) | checklist + script | End of each phase |
| **Acceptance** | Clean-site install, demo scenario, two-agent run | manual checklist | Gate 7 |

## Rules
1. A sub-phase is done only when its tests pass (`npm test` green).
2. A phase is done only when its gate passes **and you sign off**; result logged in DECISIONS.md.
3. Bugs found later get a regression test first, then the fix.
4. Engine coverage target ≥ 90% lines.
5. Privacy test: assert ingest payloads contain no source lines (only paths, numbers, hashes).

## Fixtures
- `packages/engine/test/fixtures/diffs/*.diff` — real `git diff --unified=0 -M` outputs (C, Python, YAML, SQL, rename, binary, CRLF).
- `demo/` — sample repo (`engine.c`, `payments/retry.py`, `config.yaml`, lockfile) + branch scripts for the two-agent scenario.

## Gate checklists
Kept in PLAN.md per phase; results appended to DECISIONS.md "Phase gate results".
