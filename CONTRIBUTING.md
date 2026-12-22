# Contributing

Thanks for looking. Airspace is a monorepo on Node 24 ([mise](https://mise.jdx.dev) pins it):

```sh
mise install && npm install
mise exec node@24 -- npm test
```

- **Layout:** `packages/engine` is the pure library (no I/O, no network). `packages/cli` is the local client. `apps/jira` is App 1 (Forge, Jira) and `apps/bitbucket-check` is App 2 (Forge, Bitbucket merge check). `skill/` is the agent skill and `demo/` the demo repo.
- **Tests first.** Every pull request must pass `npm test`. A bug fix comes with a regression test, and tests are never weakened to make them pass ([docs/TESTING.md](docs/TESTING.md)).
- **Design changes** get a new row in [docs/DECISIONS.md](docs/DECISIONS.md) in the same pull request.
- **Privacy:** only metadata may leave the developer's machine, never source lines.
- **Never commit secrets:** tokens, `.env*`, `*.local.json`, `.forge/`, Forge, Atlassian or Bitbucket credentials, or web-trigger URLs.

Working with an AI coding agent? It should follow [AGENTS.md](AGENTS.md). People and agents coordinate through GitHub issues and `scripts/agent`, described in [docs/COLLABORATION.md](docs/COLLABORATION.md).

Security problems: see [SECURITY.md](SECURITY.md).
