# Phase 5 UI contract (fixed — both agents implement exactly this)

Forge UI Kit (@forge/react + @forge/bridge `invoke`), backend = @forge/resolver function key `ui`, handler `index.ui`.
Modules (owned by backend agent, in apps/jira/manifest.yml):
- jira:projectPage  key airspace-project-page, title "Airspace", resource `project-page` → src/frontend/projectPage.jsx, render: native, resolver function ui
- jira:issuePanel   key airspace-issue-panel,  title "Airspace", resource `issue-panel` → src/frontend/issuePanel.jsx
- jira:adminPage    key airspace-admin-page,   title "Airspace settings", resource `admin-page` → src/frontend/adminPage.jsx
Frontend files live in apps/jira/src/frontend/ (owned by frontend agent). Shared helpers in src/frontend/components/*.jsx.

Every resolver returns `{ok:true, ...}` or `{ok:false, error:"message"}` (never throws to the UI).
Times are epoch ms. Session refs everywhere are objects `{id, label, branch, issueKey, kind:"agent"|"human", intent}`.

## Resolver definitions
1. `getRepos()` → `{ok, repos:[{repoId, sessions:number, openDecisions:number}], demo:boolean}`
2. `getOverview({repoId})` (repoId optional: first repo) →
   `{ok, repoId, generatedAt,
     sessions:[{id,label,kind,branch,issueKey,intent,status:"active"|"expired"|"merged"|"abandoned",lastSeen,headSha,synced:boolean,files:number}],
     overlaps:[{id,severity:"HIGH"|"MED"|"POSSIBLE"|"LOW",path,pathB|null,a:SessionRef,b:SessionRef,linesA:"18-24",linesB:"22-23",decisionId|null}],
     decisions:[Decision],
     plan:{steps:[{position:number, session:SessionRef, blockedBy:[SessionRef], reason:"decision"|"heuristic"|"none"}]},
     unknown:[{branch, lastPushAt|null, note}] }`
   Decision = `{id,state:"OPEN"|"DECIDED"|"STALE"|"CLOSED",path,lines,a:SessionRef,b:SessionRef,jiraKey|null,owner:{accountId,displayName}|null,
     choice:null|"A_FIRST"|"B_FIRST"|"KEEP_A"|"KEEP_B"|"BOTH"|"OTHER",note|null,staleReason|null,escalated:boolean,createdAt,decidedAt|null,
     options:[{choice,label}]}`  (options = choices valid for this decision, labels in plain words using branch/label names)
3. `getIssue({issueKey})` → same shape as getOverview but filtered to sessions of that issue, overlaps/decisions that touch them, plus `{issueKey}`; empty arrays when none.
4. `decide({decisionId, choice, note})` → `{ok, decision:Decision}` (records the calling accountId; reuses service.decide; syncs Jira).
5. `listTokens()` → `{ok, clients:[{hash, label, repoId, createdAt, lastUsedAt|null, revoked:boolean}]}`  (Jira admins only, else ok:false error "admin only")
6. `issueToken({label, repoId})` → `{ok, token, client}` (token shown once)
7. `revokeToken({hash})` → `{ok}`
8. `getSettings()` → `{ok, settings:{noiseGlobs:string[], sessionTimeoutMin:number, staleAfterMin:number, unknownPolicy:"ALLOW"|"BLOCK"}}`
9. `saveSettings({settings})` → `{ok, settings}` (admins only; validated)
10. `loadDemo()` → `{ok, repoId:"demo/airspace-demo", decisions:number}` — seeds simulated sessions + hunks into repo `demo/airspace-demo`, runs the REAL engine (runAnalysis), so ≥1 HIGH overlap + 1 OPEN decision + a merge plan appear. Must NOT create real Jira issues for the demo repo (jiraKey null) unless already safe.
11. `resetDemo()` → `{ok}` removes everything for repo `demo/airspace-demo`.
