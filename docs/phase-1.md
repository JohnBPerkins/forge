# Phase 1: the smallest useful slice

**Goal:** a real ticket for one project goes in through the CLI, an agent works it inside a Docker Sandbox on validator, Forge checks the result itself, and a pull request appears for review on GitHub.

**Done when:** a real ticket for the personal site ships as a PR you review, with no manual steps between `forge ticket add` and the PR.

## Scope

In: validator in local mode, one project, the CLI, Docker Sandboxes, local manifests, budgets, a single "implement" stage, `result.json`, checks run by Forge, a basic secret scan, Forge pushing and opening the PR, a systemd service.

Out (later phases): the web app, the GitHub App, planner and reviewer stages, epics and agent-proposed tickets, MCP, the model-key relay, the Mac.

The basic secret scan moved into Phase 1 from Phase 2: Forge pushes from day one, so it scans from day one.

## How a ticket flows in Phase 1

1. `forge ticket add` stores the ticket in SQLite as `queued`.
2. The loop claims it, clones the project's repos into a fresh run folder on the host, and creates `agent/<ticket-id>` in each.
3. A Docker Sandbox starts with only that run folder mounted.
4. Claude Code runs the implement prompt inside it, commits its work and writes `.forge/result.json`.
5. The sandbox is destroyed. Forge reads `result.json`, then runs the checks on the host: CI-file guard, secret scan, project check command, ticket acceptance command.
6. If everything passes, Forge pushes the branch and opens a PR. Otherwise the ticket goes to `needs_you` with the reason.

## Files Forge owns

```
~/.forge/              the control folder: nothing in it is ever mounted into a sandbox
  config.yaml          per-machine settings
  control/             git repo: manifests and prompts
    projects/<name>.yaml
    prompts/implement.md
  state.db             SQLite: tickets, runs, events, budgets
  secrets/github-token file mode 600, read only by Forge

~/.forge-runs/         runs_dir in config.yaml; must be outside ~/.forge
  <run-id>/            working copies for one run, mounted into its sandbox (deleted after a successful push)
```

Run folders live outside `~/.forge` so AGENTS.md rule 2 holds as written: the only folder a sandbox sees is its own run folder.

## Tasks

Each task is one PR. "Done when" is the bar for ticking the box.

- [x] **0. Scaffold** *(provided)*
  CLI entry point, `result.json` parser, test setup, CI.
  *Done when:* `bun test` and `bun run typecheck` pass on a fresh clone.
  *Changed:* CI pins Bun 1.4.5 (`Bun.YAML` needs 1.4+; `latest` would drift).

- [x] **1. Config and `forge init`**
  Load `~/.forge/config.yaml` (`control`, `token_source`, `sandboxes`). `forge init` creates `~/.forge/`, initializes `control/` as a git repo with one example manifest and `prompts/implement.md`, and commits them. Running it again changes nothing. Honour `FORGE_HOME` so tests use a temp folder.
  *Done when:* tests cover first run, second run, and a malformed config with a clear error.
  *Changed:* config also has `runs_dir` (default `~/.forge-runs`, must not overlap `~/.forge`). Phase 1 accepts only `control: local` and `token_source: file`.

- [x] **2. Manifest schema and validation**
  Parse `control/projects/*.yaml` with `Bun.YAML`. Fields for Phase 1: `project`, `repos[]` (`name`, `url`, `check`), `agents.implementer`, `limits` (`spend_per_run_usd`, `minutes_per_run`), `concurrency.max_agents`, `permissions.push` (must match `agent/*`), `egress[]`. Unknown fields are an error, not ignored.
  *Done when:* every field has a passing and a failing test, and errors name the file, field and problem.
  *Changed:* `project` must match the file name; `repos[].url` must be https:// or file:// with no credentials; `agents.implementer` must be `claude-code/<model>`; every field is required (`egress: []` means no network); each repo's run folder is the last segment of its `name`, unique per project.

- [x] **3. State store**
  `bun:sqlite` with numbered migrations recorded in a `migrations` table and run on start. Tables: `tickets`, `runs`, `events` (audit log), `spend`, `limits`. Ticket states: `queued`, `running`, `needs_you`, `done`, `failed`. Back up `state.db` before running a new migration.
  *Done when:* migrations are idempotent, a backup is written before each new migration, and state transitions outside the allowed list throw.
  *Changed:* allowed transitions are queued→running, running→done/needs_you/failed, and needs_you/failed→queued (a person requeues). The backup is `state.db.bak-<last applied id>`, written with `VACUUM INTO`. Migrations live in one append-only list in `src/core/migrations.ts`.

- [x] **4. Ticket commands**
  `forge ticket add <project> "<title>" [--body-file f] [--accept "<command>"]`, `forge ticket list [--state s]`, `forge ticket show <id>`. `--accept` is the ticket's acceptance command, run by Forge after the agent finishes.
  *Done when:* a CLI round trip (add, list, show) passes in tests against a temp `FORGE_HOME`.
  *Changed:* `add` refuses a project with no valid manifest; options are parsed with `node:util` `parseArgs` (built in, no dependency).

- [x] **5. Sandbox runner**
  First, read the Docker Sandboxes docs and try `sbx` on validator by hand; record the exact commands for create, run a command, set network policy, set CPU and memory limits, and destroy in `docs/sbx-notes.md`. Then define `Runner` (`start`, `exec` with streamed output, `stop`) with two implementations: `SbxRunner` and `FakeRunner` (runs commands in a temp folder, for tests). Only the run folder is mounted. Network policy comes from the manifest's `egress`. Each sandbox gets a CPU and memory cap.
  *Done when:* contract tests pass against `FakeRunner`, and an integration test (`FORGE_INTEGRATION=1`) starts a real sandbox, runs `echo`, proves `~/.forge` is not visible inside, proves a host off the allowlist is unreachable, and destroys it.
  *Changed:*
  - `SandboxSpec.kind`: agent runs use sbx's `claude` kit, and check sandboxes use the plain `shell` kit.
  - `ExecOptions.root` (`sbx exec -u root`) is for setup the agent shouldn't own.
  - `preflight()` refuses to run unless sbx works and its machine-wide network policy is deny-all with no allowed hosts.
  - The integration test passed on validator on 2026-12-03. The results are in `docs/sbx-notes.md`.

- [x] **6. Workspace and git (host side)**
  Clone each repo of the project into `runs/<run-id>/<repo>`, create `agent/<ticket-id>`, and set the remote to a URL with no credentials, so nothing inside the sandbox can push. After the run, read the new commits on that branch.
  *Done when:* tests against a local bare repo show the branch, the credential-free remote, and the list of new commits.
  *Changed:* each repo also has a trusted bare copy in `~/.forge/repos/<run-id>/`, never mounted. After the run Forge restores its own `.git/config`, removes hooks and redirect files, and fetches `agent/<ticket-id>` into the trusted copy; the scan, checks and push use only that copy, so the agent's git config and hooks never run on the host. The token reaches git through `GIT_CONFIG_*`, never argv or a file.

- [x] **7. Claude Code adapter**
  Define `AgentAdapter` (`run(prompt, workspace, env) → events stream + exit`) with `ClaudeCodeAdapter` and `FakeAgent` (applies a scripted edit, commits, writes `result.json`). The Claude Code adapter builds the prompt from `prompts/implement.md`, the ticket and the manifest; runs `claude -p` with streaming JSON output inside the sandbox; and installs a managed settings file the agent can't edit that keeps writes inside the workspace and turns off self-update. Model access for Phase 1: use Docker Sandboxes' own secret handling if it can provide the Anthropic key; otherwise pass it as an environment variable and note it in `docs/sbx-notes.md` as a Phase 2 fix. The GitHub token is never passed.
  *Done when:* the full flow passes with `FakeAgent` in tests, and once by hand with real Claude Code on a toy repo.
  *Changed:*
  - `run({sandbox, promptFile, model})`: the env belongs to the sandbox, and it's empty.
  - Model access is the Claude subscription login, which sbx copies into each sandbox. The agent can read that token, by the user's choice; no other credential enters. An API key through `sbx secret` would keep it out.
  - Managed settings go to `/etc/claude-code/` through a root `sbx exec`. Shell commands are allowed, because the VM contains them.
  - The flow (`src/core/flow.ts`) also runs the checks and the push from tasks 8–9, and `minutes_per_run`. The spend limit stays in task 10.
  - After a successful push the run folder is deleted. A run that needs you keeps it for inspection.
  - The run by hand is `test/integration/claude.test.ts`. It passed on validator on 2026-12-03: real Claude Code on the subscription, every check, a push to a local origin, and a PR body (fake GitHub).
  - The agent can `sudo` inside the sandbox, so the managed settings are advice, not a lock. The microVM is the boundary.

- [x] **8. Checks**
  Run on the host after the sandbox is gone, in this order, stopping at the first failure: (a) CI-file guard: fail if any commit touches `.github/workflows/`; (b) secret scan of the new commits (gitleaks is fine; pin its version); (c) the repo's `check` command; (d) the ticket's acceptance command. Each result is stored as an event.
  *Done when:* each check has a test that passes and one that fails, including a planted fake AWS key that blocks the run.
  *Changed:* (c) and (d) run code the agent wrote, so they don't run on the host. Forge checks out the agent's commits from its trusted copies into `<run>-check/`, starts a fresh sandbox (`forge-check-<run-id>`, no agent, empty env, the manifest's egress), runs each command itself and reads the exit code. Only repos with commits run their `check`. The guard and the scan read the trusted copies. gitleaks is pinned to 8.30.1 and ignores `gitleaks:allow`, repo config and ignore files, and `GITLEAKS_*` variables.

- [x] **9. Push and pull request**
  Only after all checks pass: push `agent/<ticket-id>` using the token from `~/.forge/secrets/github-token`, refuse any branch that doesn't match `agent/*`, then open a PR through the GitHub REST API with the title, the summary from `result.json`, the checks that ran, and the spend. Keep this behind a `GitHubClient` interface with a fake.
  *Done when:* tests show a push to a local bare remote, a refused push to `main`, and a PR request sent to the fake client with the expected body.
  *Changed:* only `agent/<ticket-id>` (digits) is accepted, not any `agent/*`. Forge pushes from its trusted copy, force-updating its own branch so a retried ticket replaces the old one. The token file must be a mode-600 regular file owned by Forge's user. A multi-repo ticket gets one PR per changed repo, each naming the others. If a PR is already open for the branch, Forge reuses it.

- [x] **10. Usage, budgets and time limits**
  Read usage from Claude Code's streaming output and store one row per model call in `spend`, tagged with project, ticket, run, stage and model: input, output, cache-write and cache-read tokens; the cost Claude Code reports; the API-equivalent cost from a pricing table in `src/core/pricing.ts` (with the date it was last checked); and every `rate_limit_event` message. On a subscription those events carry `rate_limit_info.unifiedWindows` with `five_hour` and `seven_day` utilization (0 to 1) and `resetsAt`; store each reading with its time in a `limits` table, since it covers the whole account and the app's gauges will read the latest one. On an API key the windows are absent; store the status fields only. Confirm the exact field names against real `claude -p --output-format stream-json --verbose` output on validator before coding the parser, and keep a captured sample as a test fixture. Stop the sandbox when `spend_per_run_usd` or `minutes_per_run` is reached; a stopped run goes to `needs_you` with the reason. Add a stopgap `usage` command (`--project p`, `--since date`; removed in Phase 4 for the app's Usage screen): totals overall, per project and per day. This table is what the app's Usage screen reads later, so record everything now even where the CLI doesn't show it yet.
  *Done when:* tests with `FakeAgent` emitting scripted usage prove both limits stop the run, every usage row carries its project, ticket, stage and model, and the stopgap `usage` command's totals match the rows (the command was removed in Phase 4 for the app's Usage screen).
  *Changed:*
  - The price table (`src/core/pricing.ts`, checked 2026-12-03) prices 5-minute and 1-hour cache writes separately, plus fast mode, US-only inference and Haiku 5.5's long-prompt tier. For the captured run it reproduces Claude Code's own cost exactly.
  - Claude Code reports cost per run, not per call. So each `spend` row gets the price table's `api_cost_usd`, and the reported total goes on `runs.reported_cost_usd` (migration 2, which also adds `spend.message_id`).
  - The spend limit counts API-equivalent cost as the calls arrive. A model missing from the table counts at the highest rates, and its `api_cost_usd` stays empty.
  - The fixture is a subscription capture, since Forge runs on the subscription. The API-key form of the rate-limit message, which has no windows, is tested from its shape.

- [x] **11. The loop**
  `forge run-once` works the oldest queued ticket. `forge up` loops: claim, run, check, push, repeat; honours the machine's `sandboxes` limit and each project's `max_agents`. On `SIGTERM` it stops claiming work and waits for running tickets, up to 30 minutes. On start it finds runs left `running` by a crash, stops their sandboxes and marks them `failed` with the reason.
  *Done when:* tests cover concurrency limits, a clean stop mid-run, and recovery from a simulated crash.
  *Changed:*
  - One Forge per control folder, enforced by `forge.pid`. Recovery stops every `forge-*` sandbox, so a second process would kill the first one's runs.
  - Before claiming anything, `up` and `run-once` check sbx (including its deny-all network default), gitleaks and the GitHub token, so a broken machine fails at once rather than after an agent run.
  - Each ticket counts as one sandbox against `sandboxes`: its agent sandbox and check sandbox never run at the same time.
  - A ticket still running when the 30-minute drain ends has its sandboxes stopped and goes to `failed` with the reason, the same as after a crash. Neither is retried automatically.

- [x] **12. Audit log**
  Every action writes an event: ticket claimed, sandbox started and stopped, each check, push, PR, spend. `forge log <ticket-id>` prints them in order.
  *Done when:* the end-to-end test's log shows every step of a successful run and of a failed one.
  *Changed:* every event already had an emitter from tasks 3–11, except the check sandbox's start and stop, which this task adds. The end-to-end test (`test/e2e.test.ts`) goes through the CLI: `init`, `ticket add`, `run-once` with fakes, then `log`.

- [x] **13. Security test suite**
  Collect the Phase 1 rules into `test/security/` so they run on every PR: no GitHub token in the sandbox's environment or files, `~/.forge` not visible, remote has no credentials, workflow changes blocked, planted secret blocks the push, push to a non-`agent/*` branch refused. Tests needing a real sandbox run under `FORGE_INTEGRATION=1`.
  *Done when:* each rule in AGENTS.md has at least one test, and breaking any one rule makes a test fail.
  *Changed:*
  - Rule 6 is enforced by `test/security/MANIFEST`, which lists each file and its test count. A guard test fails if a file or test disappears, or anything is skipped other than the real-sandbox tests.
  - Breaking each rule in the code fails the suite. Checked by hand: token in the sandbox env, the mount check removed, any branch accepted, check results ignored, CI guard disabled, a security test deleted or skipped.
  - Hardening found here: Forge's host-side git now ignores `~/.gitconfig` and `/etc/gitconfig`, so aliases, hooks paths or credential helpers set there can't change what Forge's git does.

- [x] **14. systemd service**
  `forge install` writes and enables a systemd unit that runs `forge up` as a dedicated user; `forge uninstall` removes it. `forge status` shows running tickets and the last few events.
  *Done when:* install, status and uninstall work on validator, and the unit restarts Forge after a crash.
  *Changed:*
  - The unit uses `KillMode=mixed`, so a stop sends SIGTERM to Forge alone and its running sandboxes get the 30-minute drain. `TimeoutStopSec=31min`, and `Restart=on-failure` restarts it only after a crash.
  - `install` refuses root as the run user and needs `forge init` done first. `--dry-run` prints the unit.
  - Running and operating Forge on validator: `docs/validator.md`.
  - Checked on validator on 2026-12-03:
    - install and `forge status` (active);
    - a SIGKILL to Forge, after which systemd restarted it 10 seconds later as a new process, and its startup checks (token, sbx with deny-all, gitleaks) passed under systemd;
    - uninstall.

- [x] **15. First real ticket**
  Write the personal site's manifest, set the token and limits, add a small real ticket, run `forge up`.
  *Done when:* the PR is on GitHub, its checks section is filled in, and you've reviewed it.
  *Changed:*
  - The ticket ran on the Forge repo itself instead of the personal site, as a bug fix with real tests to pass: "the CI guard misses workflow files added in a merge commit". It used Claude Opus 5.5, with limits of $5 and 30 minutes.
  - The check sandbox installs Bun and gitleaks on every run, because the sbx templates have neither. Phase 2's sandbox templates remove that step.
  - Ran on validator on 2026-12-03. The agent took about 2 minutes and cost $0.58 API-equivalent. Every check passed, and Forge pushed `agent/1` and opened PR #17, which was reviewed and merged.
  - Reviewing #17 turned up the same merge-commit hole in the secret scan, fixed by hand in #18.
  - Known blemish: the checks section in `forge log` and the PR body prints the whole multi-line check script instead of one line.

## Decisions made for Phase 1

- Bun and TypeScript, compiled to one binary.
- Runs on validator in local mode; the Mac is supported later but not needed now.
- One stage only (implement). Planner and reviewer stages arrive with epics in Phase 3.
- A fine-grained PAT in a file readable only by Forge; the GitHub App comes in Phase 4.
- The CLI only installs and runs Forge. The `ticket`, `run-once`, `log`, `usage` and `status` commands are Phase 1 stopgaps, because there's no app yet. They're kept working but not extended, and they're removed once the app covers them (the first four in Phase 2, `usage` in Phase 4 for the app's Usage screen). Everything they record (tickets, events, spend, limits) is in SQLite for the app to read. (Decided 2026-12-03.)
