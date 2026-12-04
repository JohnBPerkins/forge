# Forge

Forge runs coding agents on tickets inside sandboxes and opens pull requests once its own checks pass. It runs as one Bun binary on a Linux server, with a local mode for Macs.

Working name; may change.

```bash
bun install
bun test
bun run forge -- help
```

- How to contribute, and the rules that are never broken: [AGENTS.md](AGENTS.md)
- What's being built now: [docs/phase-2.md](docs/phase-2.md)
- The overall design: [docs/plan.md](docs/plan.md)
- Running Forge on a server, including the GitHub App setup: [docs/validator.md](docs/validator.md)
