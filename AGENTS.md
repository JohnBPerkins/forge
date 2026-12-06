# Forge

Forge turns tickets into sandboxed coding-agent runs and opens a pull request when the work passes its checks. This repo is the Forge app itself: one Bun binary that will serve an embedded web app (from Phase 2) and has a minimal CLI.

**The app is the interface; the CLI only installs and runs Forge** (`init`, `install`, `uninstall`, `up`, `update`). Don't add CLI commands for features. Build them in the app and its API. All of Phase 1's stopgap commands are now removed: `ticket`, `run-once`, `log` and `status` in Phase 2, and `usage` in Phase 4. Spend and limits live in the app's Usage screen.

The full design lives in `docs/plan.md`. The work for each phase is in `docs/phase-1.md` to `docs/phase-5.md`. Read the plan and the current phase file before starting a task.

## Rules that are never broken

These protect the machine Forge runs on. A change that weakens any of them is rejected, even if every test passes.

1. **Sandboxes never hold GitHub write credentials.** Only the Forge process pushes and opens PRs, after its own checks. No token goes into a sandbox's environment, files or mounts.
2. **The control folder is never visible to a sandbox.** Nothing under `~/.forge/` is mounted, copied or passed into a sandbox.
3. **Forge only pushes to `agent/*` branches.** Never the default branch, never a branch an agent named.
4. **Checks run outside the sandbox.** Acceptance tests, the project check command and the secret scan run in Forge's process against the agent's commits, never trusting what the agent reported.
5. **Agents can't change CI.** A run whose commits touch `.github/workflows/` fails its checks. The one exception is a ticket the owner approved to change CI, when adding it or with its plan. Its change is flagged so its PR waits for the owner, and it's pushed with a separate credential used for nothing else. The GitHub App keeps Workflows at No access.
6. **Security tests are not deleted or skipped** to make a change pass. If one needs to change, say so plainly in the PR description.

Architecture rules in `.forge/rules/` (ast-grep) run as a check on every Forge run; new violations fail it. Change a rule only in a reviewed PR.

## Tech

- Bun 1.4 or later, TypeScript in strict mode. Use Bun's built-ins first: `bun:sqlite`, `Bun.YAML`, `Bun.spawn`, `bun test`.
- No new dependencies without a one-line reason in the PR description.
- Anything that talks to the outside world sits behind an interface with a fake for tests: the sandbox runner, the agent adapter, git remotes and GitHub.

## Commands

```bash
bun install          # install dev dependencies
bun test             # unit and contract tests (fast, no network, no sandboxes)
bun run typecheck    # tsc --noEmit
bun run build        # compile ./dist/forge
bun run forge -- help
FORGE_INTEGRATION=1 bun test test/integration   # real Docker Sandboxes (validator, and CI's security-sandboxes job)
FORGE_BROWSER=1 bun test test/browser           # the app in Chromium; once: bunx playwright install chromium
FORGE_INTEGRATION=1 bun test --timeout 300000 test/security   # the security suite on real sandboxes; CI runs it on every PR
```

## Layout

```
src/cli.ts          entry point and command dispatch
src/core/           config, manifests, result.json, state (SQLite)
src/runner/         sandbox runners (Docker Sandboxes, fake)
src/agents/         agent adapters (Claude Code, fake)
src/checks/         acceptance tests, project checks, secret scan, CI-file guard
src/git/            cloning, committing, pushing, opening PRs
src/server/         the admin API the app calls
src/app/            the web app (Preact), embedded in the binary
test/               mirrors src/; integration tests live in test/integration/
docs/               phase specs and notes; docs/design/ holds the app mockups
```

## How to work on a task

1. Pick the next unchecked task in the current phase file (now `docs/phase-4.md`). Do one task per branch and PR. An agent working a Forge ticket does what its ticket says instead, and ticks the task only if its ticket finishes it.
2. Write the tests first or alongside the code. A task is done only when its "Done when" line is true and `bun test` and `bun run typecheck` pass.
3. Keep modules small and the interfaces stable; later phases build on them.
4. Tick the task's box in the phase file in the same PR, with one line on anything that changed from the spec.
5. If the spec is wrong or unclear, stop and say so in the PR instead of guessing.
