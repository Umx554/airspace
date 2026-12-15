# Airspace — Risks, holes & mitigations

Severity: 🔴 high · 🟠 medium · 🟡 low. Status: **Fixed** (by design) · **Reduced** (mitigated, residual risk stated openly) · **Open**.

## Product holes
| # | Hole | Sev | Mitigation | Status |
|---|---|---|---|---|
| R1 | Only sees participants → false sense of safety | 🔴 | Show pushed branches without a session as "unknown activity"; never claim "all clear" | Reduced |
| R2 | Silent-conflict detection is heuristic | 🔴 | Label "possible interaction"; narrow rule (shared changed identifier); explain limits in UI + submission | Reduced |
| R3 | Alert fatigue | 🟠 | Only HIGH + differing intents → human decision; MED/POSSIBLE → agent nudge; LOW → radar only | Fixed |
| R4 | Stale re-ask loop | 🟠 | Re-ask only if pinned fingerprint changed; ≤1/h; then escalate to lead | Fixed |
| R5 | Merge-plan cycles | 🟡 | Detect → one decision | Fixed |
| R6 | Unknown owner | 🟠 | CODEOWNERS → Jira component lead → issue reporter | Fixed |
| R7 | Changes seconds before merge | 🟠 | Exact clearance on head SHA; new push = new SHA = re-evaluate | Fixed |
| R8 | Without merge check installed, clearance is advisory | 🟠 | Bitbucket App 2; GitHub stretch; state clearly | Reduced |
| R9 | Agents ignore nudges | 🟡 | Nudges are context, not commands; decisions + clearance still catch it | Reduced |
| R10 | File renames/moves | 🟡 | `git diff -M` rename detection | Fixed |
| R11 | Binary / huge / generated files | 🟡 | Skip binary; noise globs; cap hunks per file (collapse to file-level) | Fixed |
| R12 | Branches with different merge-bases | 🟠 | Fingerprint mapping; unmatched → file-level LOW | Reduced |
| R13 | Privacy (paths/names leave machine) | 🟡 | No code; salted identifier hashes; payload audit test | Fixed |

## Platform risks
| # | Risk | Sev | Mitigation / fallback | Verified in |
|---|---|---|---|---|
| P1 | rovo:mcp is Preview; admin must enable tools | 🟠 | Clear judge guide; MCP not required for core demo | Spike 0.4 |
| P2 | Web trigger auth DIY | 🟠 | Bearer tokens hashed; fallback: MCP `report` tool | Spike 0.3 |
| P3 | Forge SQL limits (150 DML/s, 5 s SELECT) | 🟡 | Debounce ≥30 s, delta sync, indexed queries | Spike 0.2 |
| P4 | Bitbucket not on free dev site; App 2 separate | 🟠 | Free Bitbucket workspace; App 2 optional for judges | Spike 0.5 |
| P5 | `asUser` fails from external MCP clients | 🟡 | `asApp()` writes | Spike 0.4 |
| P6 | `app.rovo` required from 5 Jan 2027 (judging start) | 🟠 | Include from day 1 | Phase 4 |
| P7 | Forge CLI unsupported on Node 26 | 🟡 | Pin Node 24 via mise | Phase 0.1 |
| P8 | Claude Code hook format changes | 🟡 | Spike 0.6; hooks are optional (MCP path exists) | Spike 0.6 |

## Delivery risks
| # | Risk | Sev | Mitigation |
|---|---|---|---|
| T1 | Scope too big for 7 days solo | 🔴 | Strict phase order; core first; stretch only after Gate 7; always have a submittable build from Gate 5 on |
| T2 | Judges don't test due to setup friction | 🔴 | "Load demo scenario" (no CLI/Bitbucket needed); install guide tested on clean site |
| T3 | Video quality | 🟠 | Script early (Dec 20); record Dec 21; 2h submit buffer |
| T4 | Competitor overlap (ReadyBrief etc.) | 🟡 | Differentiate: code-level, pre-merge decisions, silent conflicts, Bitbucket gate |
| T5 | Dev site/token issues | 🟡 | Dev site active until 2027-03-15; second clean site for testing |

## Honest win assessment
No guarantee of 1st. Strong on Impact, Innovation, Presentation. Technical (also first tie-breaker) and Design depend on execution and judge testability — addressed by T1/T2 mitigations.
