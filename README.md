# Forge

Forge runs coding agents on tickets inside sandboxes and opens pull requests once its own checks pass. It runs as one Bun binary on a Linux server, with a local mode for Macs.

Working name; may change.

```bash
bun install
bun test
bun run forge -- help
```

- How to contribute, and the rules that are never broken: [AGENTS.md](AGENTS.md)
- What's being built now: [docs/phase-3.md](docs/phase-3.md)
- Ideas not in a phase yet: the forge project's Backlog view in the app
- The overall design: [docs/plan.md](docs/plan.md)
- Running Forge on a server, including the GitHub App setup: [docs/validator.md](docs/validator.md)

## Releasing

- Push a version tag to release: `git tag vX.Y.Z && git push origin vX.Y.Z`.
- The release workflow stamps the tag's version into the binaries and opens a draft release, which the owner publishes.
- `package.json` stays at `0.0.0-dev`. Don't bump it.
- Update the validator with `sudo forge update vX.Y.Z`.
