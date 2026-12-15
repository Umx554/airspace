---
name: Task
about: A unit of work (PLAN.md sub-phases are created by scripts/bootstrap-github.sh)
title: "P<x>.<y> <short name>"
labels: ["type:task", "status:todo"]
---

**Phase / sub-phase:** P<x>.<y> (add the `phase:<x>` label and milestone)
**Estimate:**

### What
<!-- one paragraph; link PLAN.md / ARCHITECTURE.md sections -->

### Exit criteria / tests
- [ ]
- [ ] `npm test` green

### Notes / dependencies
<!-- other issues this needs (#N), gate it belongs to -->

<!-- Agents: claim with `scripts/agent claim <n> "plan"` before starting. -->
