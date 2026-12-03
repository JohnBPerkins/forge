# Forge: design reference

The full design for Forge, condensed for whoever builds it. The phase files (`docs/phase-1.md` to `docs/phase-5.md`) say what to build and in what order; this file explains where it's all going, so early code doesn't paint later phases into a corner. When they disagree, the current phase file wins for current work, and the disagreement should be raised in the PR.

## What Forge is

One Bun + TypeScript binary that turns tickets into sandboxed coding-agent runs and opens pull requests once its own checks pass. It runs mainly on one Linux server (validator), with a local mode that also works on a Mac.

What it must do:

1. Run any project with any number of repos, set up by writing one manifest.
2. Take a rough idea and turn it into worked tickets.
3. Let agents plan and propose follow-up work inside budgets and depth limits.
4. Bring the owner only epics, PRs and anything on a project's high-risk list.
5. Enforce access control outside the agent, where it can't be talked around.
6. Run the same code on the server and on a Mac.
7. Swap agent tools and models through config.

There is no outside ticket tracker. Tickets live only in Forge's own database; people add and review work in the web app and the phone view.

**The app is the interface; the CLI only installs and runs Forge.** The CLI has `init`, `install` and `uninstall`, `up` and `update`. New features get app screens and the admin API behind them, never new CLI commands. Phase 1's `ticket`, `run-once`, `log`, `usage` and `status` are stopgaps, because there's no app yet. They're removed once the app covers them: Phase 2 for all but `usage`, Phase 4 for `usage`.

## Architecture

```
inputs: web app, phone view, schedules
          │
orchestrator (one binary)
  core loop ─ state (SQLite) ─ credential broker ─ policy check
          │                         │
   starts sandboxes          pushes branches, opens PRs
          │                         │
sandbox per run ──► egress proxy ──► GitHub, model APIs, npm (allowlist only)
          ▲
   control repo/folder (manifests, prompts) is read by the orchestrator only
```

The core loop, for every piece of work:

1. Pick it up: a new idea, a ticket someone added, a scheduled sweep or an agent's proposal.
2. Check it against the project's manifest: budget, depth, risky paths.
3. Claim it and start a fresh sandbox with every repo in the project.
4. Run the stage's agent through its adapter, streaming the log.
5. Read `result.json`, run the acceptance tests and secret scan outside the sandbox, then push the branch and open the PR.
6. Update state, then queue the next stage or put it in "needs you".
7. On failure, retry once with the failure log, then ask.

Swappable parts, each behind an interface with a fake for tests:

| Part | Options |
| --- | --- |
| Manifests | GitHub control repo (server), or a local folder |
| Sandbox | Docker Sandboxes (`sbx`, a microVM per run); plain Docker only as a fallback |
| Credentials | GitHub App broker (server, later), or a token file / Keychain PAT |
| Agent tool | Claude Code; Codex or Cursor only if ever needed |

Per-machine config is two values plus sizing:

```yaml
# ~/.forge/config.yaml
control: local            # or: github:<owner>/forge-control
token_source: file        # or: github-app, keychain-pat
sandboxes: 6
```

## Projects and manifests

Each project is one manifest. Unknown fields are errors. Full shape (Phase 1 uses a subset):

```yaml
project: app
repos:
  - name: acme/app-api
    check: pnpm test
  - name: acme/app-web
    check: pnpm test:e2e
agents:
  planner: claude-code/opus
  implementer: claude-code/sonnet   # steps up to opus after 2 failed check runs
  reviewer: claude-code/opus
limits:
  spend_per_run_usd: 4
  spend_per_epic_usd: 40
  minutes_per_run: 45
  child_tickets_per_epic: 5
  ticket_depth: 2
concurrency:
  max_agents: 3
  implementers_per_repo: 1
always_needs_you:
  - "**/billing/**"
  - "**/auth/**"
permissions:
  push: "agent/*"
  merge: never
  workflows: deny
egress: [api.anthropic.com, github.com, registry.npmjs.org]
auto_merge: none
mcp:
  sentry: { stages: [planner, implementer], tools: read-only }
```

- Every run gets a whole-project workspace: all of the project's repos, cloned fresh.
- Manifests are policy: checked before every dispatch, never writable by agents.
- On the server they live in a separate `forge-control` repo, so an agent working on the `forge` repo can never edit its own policy. In local mode they live in `~/.forge/control`, a local git repo that's never pushed and never mounted into a sandbox.
- New repos are created only by Forge itself, from a template with branch protection on.

## Stages and loops (Phase 3 onward)

1. An idea comes in. The intake agent picks the project and writes a spec.
2. The planner splits it into an epic with child tickets, each with declared paths and an acceptance test.
3. The owner approves the epic once; children inside its scope then run without asking.
4. Each child: plan, plan review, implement, code review, each in its own sandbox.
5. Forge pushes and opens the PR. It merges on its own only on manifest auto-merge paths.

| Situation | What happens |
| --- | --- |
| Child ticket under an approved epic | Runs without asking |
| Agent proposes a ticket outside the epic | Waits in "needs you" |
| Change touches an always-needs-you path | Waits for review, even inside an epic |
| Spend, ticket count or depth limit reached | Stops and asks |
| Run fails checks twice | Retries once with the failure log, then asks |

Rules:

- Agents report through `result.json`, never stdout words. Forge verifies with its own checks.
- Agents propose tickets through Forge's `propose_ticket` tool; Forge applies budgets and depth.
- Crash recovery: on start, orphaned runs are found, their sandboxes stopped, and they're resumed or failed.
- Nightly sweeps retry stuck runs and flag tickets waiting too long.
- A weekly learning pass folds repeated review feedback into prompts, through a reviewed change.
- A benchmark set of about 10 past tickets reruns after every prompt or model change.
- Review load (time to review, size of "needs you") is tracked.

Sharing a machine: a per-machine sandbox cap, a per-project `max_agents`, readers (intake, planning, review) in parallel, one writer per repo by default, dependencies respected, round-robin between projects.

Parallel work on the same code, in the order to build it:

1. Declared paths per ticket; never run two writers whose paths overlap.
2. Interfaces first: shared types or schema changes land as their own small ticket.
3. Stacked branches for dependent tickets.
4. An epic branch that children merge into, with dry-run merges of active branches every few minutes.
5. Later, only if collisions happen: file claims, epic notes, a merge-fixing agent.

## Security invariants

These hold in every phase. `AGENTS.md` lists the ones Phase 1 enforces.

- **Agents never push.** They commit inside the sandbox. Forge scans for secrets, runs checks, then pushes `agent/*` branches and opens PRs itself. No sandbox holds a GitHub write token.
- **Model keys** reach the sandbox through Docker Sandboxes' secret handling or, later, a local relay set via `ANTHROPIC_BASE_URL` that adds the key and counts spend.
- **No host Docker socket** anywhere; sandboxes are managed through the `sbx` CLI.
- **Claude Code locked down inside:** a settings file the agent can't edit keeps writes in the workspace, blocks risky commands with hooks, and turns off self-update.
- **Untrusted input** (web pages, issue text, MCP results) only reaches read-only stages; implementers work from the approved spec.
- **No stage** can merge, change `.github/workflows`, or write to the control repo.
- **GitHub as backstop:** rulesets on `main` with required reviews and checks, Forge never a bypass actor, CODEOWNERS on high-risk paths, CI on agent branches without secrets.
- **MCP** goes through Forge only: Forge is the one MCP endpoint in the sandbox, holds the credentials, and exposes per-stage tool lists from the manifest.
- **The app:** agents reach only a narrow agent API; the admin API is unreachable from sandboxes; keys are write-only in the UI; the server UI is served on the tailnet only.
- **Everything is logged** with its run ID, and a kill switch stops all sandboxes.

## Agent tools and models

Adapter contract: in, a prompt, workspace path and environment; during, a stream of events; out, `result.json`. Prompts and skills are plain markdown, never one tool's own format. Only the Claude Code adapter is built at launch.

Models per stage: a larger model plans and reviews, a cheaper one implements, stepping up after two failed check runs and always on always-needs-you paths.

Auth: an API key for the main project (business use); a Claude subscription is fine for personal projects. Never set `ANTHROPIC_API_KEY` in a subscription setup, or billing silently switches to the API.

## Usage tracking

Forge records usage itself from each run's streamed output, one row per model call, tagged with project, ticket, stage and model: input, output, cache-write and cache-read tokens, the cost Claude Code reports, and an API-equivalent cost from a dated pricing table.

Limits: on a subscription, `claude -p --output-format stream-json --verbose` emits `rate_limit_event` messages whose `rate_limit_info.unifiedWindows` carry `five_hour` and `seven_day` utilization and reset times for the whole account. Forge stores every reading. On an API key those windows are absent.

The later Usage screen shows totals (today, week, month), charts over time, breakdowns by project, stage and model, the most expensive tickets, limit gauges with reset countdowns, and API-equivalent cost beside the plan price with a break-even line.

## The app (Phase 2 onward)

The HTTP server, the app's scaffold and the main window come in Phase 2; the settings window, Usage screen and phone view in Phase 4. A web app embedded in the binary, styled as a dark, native-feeling Mac app, plus a phone view (PWA over Tailscale).

- **Main window:** sidebar with Needs you, Running, Queued and projects. A list in the middle; the selected item on the right. Waiting items get Approve, Send back and Reject plus a note for the next agent. Running items show a live log and their limits. Projects show their rules as grouped settings.
- **Settings window:** General (sandbox count, stop all agents), Keys (write-only, replace in place), Access.
- **Usage screen:** as above.
- **Phone:** Needs you and Running lists; tapping a decision opens a sheet with Approve and Send back.

Design rules: the system font (SF Pro on Apple devices), IBM Plex Mono only for logs; one accent (Mac selection blue) for the selected row and primary button; colour elsewhere only where it means something; grouped boxes only in settings-style views; no decorative dots or coloured badges; specific copy that says what an agent found, why something waits, what a button does.

## Running and updating

- **Server:** systemd service, GitHub App broker (Phase 4), Docker Sandboxes on Ubuntu with KVM, UI on the tailnet.
- **Mac (local mode):** launchd service, local control folder, Keychain PAT, Docker Sandboxes on Apple silicon (macOS 14+).
- **Release pipeline tests:** unit, adapter contract (fake agent), security (from inside a sandbox), Linux integration on real sandboxes, macOS integration nightly, upgrade-and-rollback, app browser tests, and the benchmark set.
- **Server updates:** CI builds a candidate; a staging instance on the server works scripted tickets; the owner promotes it by moving the `stable` tag (always manual for policy, credential or sandbox changes); the server drains running work (up to 30 minutes), backs up `state.db`, installs beside the old binary, health-checks, and rolls back on its own if the check fails. Each release pins its Claude Code and sandbox template versions.

## Build phases

| Phase | What | Done when |
| --- | --- | --- |
| 1. Smallest useful slice | validator in local mode, one project, stopgap CLI, Docker Sandboxes, manifests, budgets, secret scan, Forge pushes and opens PRs | A real ticket ships as a reviewed PR |
| 2. App foundation, policy and security | HTTP server and admin API, the app's main window, sandbox templates, egress rules, limits, GitHub rulesets and CODEOWNERS, benchmark set | Work is managed in the app, and an agent can't push to main or read the GitHub token |
| 3. Loops and gates | Idea inbox, intake, epics, nightly sweeps, proposed tickets, declared paths, MCP, epic branches, retries, crash recovery | An idea ships as PRs with only two approvals (epic and PR) |
| 4. Rest of the app, and the server | Settings window, phone view, GitHub App broker, model-key relay, Usage screen, tailnet-only access | The main project runs on Forge alongside the old pipeline |
| 5. Cutover | Move the main project over and turn off the old pipeline, tune limits from real costs, weekly learning pass | The old pipeline off with nothing missed for two weeks |

## Moving off the old pipeline

- **Carry over:** the `claude-agent` image and its containment rules, the five stage prompts (they become skills), and the stage names as display states in the app.
- **Carry over the lessons:** a strict result contract instead of word matching, no worktrees inside containers, failures that never re-trigger themselves, and labels that are never the source of truth.
- **Drop:** the old pipeline's node graph, the `APP_*` env-var config and the label-driven triggers.
- **Parallel run:** your personal workspace moves first. Then new tickets for the main project go to Forge while the old pipeline finishes what it already has.
- **Rollback:** The old pipeline stays installed but idle for two weeks after cutover.

## Open decisions

Six choices are still yours to make; none of them blocks Phase 1.

- [ ] **Starting limits.** Spend per run and per epic, child tickets per epic, and ticket depth for each project.
- [ ] **The main project's always-needs-you list.** Billing, graph schema and auth so far; anything else?
- [ ] **Auto-merge.** Which projects and paths, if any, merge on their own once checks pass.
- [ ] **Models per stage for the main project.** Which model plans, implements and reviews, and when it steps up.
- [ ] **Other agent tools.** Add Codex or Cursor adapters only if Claude Code falls short.
- [ ] **The name.** Forge is a working name.
