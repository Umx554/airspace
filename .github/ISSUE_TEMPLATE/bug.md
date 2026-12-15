---
name: Bug
about: Something is broken (tests, scripts, deployed app)
title: "bug: "
labels: ["type:bug", "status:todo"]
---

### What happened

### Expected

### Reproduce
```sh
# exact commands (mise exec node@24 -- …)
```

### Output / logs
<!-- redact tokens, site URLs with secrets, LIVE.local.json contents -->

### Environment
- commit: `git rev-parse --short HEAD`
- node: `node -v` (must be 24.x)
- agent: `scripts/agent whoami`

<!-- Fix rule: write the failing regression test first (docs/TESTING.md). -->
