# Security

Please don't open a public issue for a security problem.

Report it privately with GitHub's **private vulnerability reporting**: on this repository go to **Security → Report a vulnerability**. Only the maintainers (@Umx554 and @L0adn9) can see the report. We aim to reply within a few days.

Useful to include: what you found, how to reproduce it, and which part it affects (the Jira app, the Bitbucket merge check, the CLI or the engine).

## What Airspace handles

- Airspace receives **metadata only**: file paths, changed line ranges, context fingerprints, salted identifier hashes, branch names, commit SHAs, Jira issue keys and one-line intents. Source code never leaves the machine.
- CLI client tokens are stored only as SHA-256 hashes, and only Jira administrators can issue or revoke them.
- The Bitbucket merge check calls the Jira app with a shared secret. It fails open by default because Airspace is a coordination aid, not a security control; `ERROR_POLICY=block` makes it a hard gate.

Never put tokens, web-trigger URLs or `*.local.json` files in an issue, a pull request or a commit.
