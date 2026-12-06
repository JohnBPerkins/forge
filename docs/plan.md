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

**The app is the interface; the CLI only installs and runs Forge.** The CLI has `init`, `install` and `uninstall`, `up`, `update` and `version`. New features get app screens and the admin API behind them, never new CLI commands. All of Phase 1's stopgaps are now removed: `ticket`, `run-once`, `log` and `status` in Phase 2, and `usage` in Phase 4. Usage lives in the app's Usage screen.

## Architecture

```
inputs: web app, phone view, schedules
          │
orchestrator (one binary)
  core loop ─ state (SQLite) ─ credential broker ─ policy check
          │                         │
   starts sandboxes          pushes branches, opens PRs
          │                         │
sandbox per run ──► sbx network policy ──► model API, the project's own hosts (allowlist only)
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
| Sandbox | Docker Sandboxes (`sbx`, a microVM per run), started from Forge's own templates |
| Credentials | GitHub App (an installation token per repo), or a personal token file; a Keychain PAT on a Mac, later |
| Agent tool | Claude Code; Codex or Cursor only if ever needed |

Per-machine config, as `forge init` writes it (unknown fields are errors):

```yaml
# ~/.forge/config.yaml
control: local            # or: github:<owner>/forge-control
token_source: github-app  # or: file (secrets/github-token); keychain-pat on a Mac, later
github_app_id: 123456     # its key in secrets/github-app.pem
sandboxes: 3
runs_dir: ~/.forge-runs   # run folders, outside ~/.forge
admin_port: 7420          # the app and admin API, on 127.0.0.1; published with tailscale serve
owners: [you@example.com] # Tailscale logins allowed to use the app
spend_per_month_usd: 200  # optional: pause all work at this month's spend
intake_agent: claude-code/opus  # turns ideas into specs; an idea has no project, so no manifest names it
time_zone: Europe/London  # job schedules are read in it (default: the machine's)
flag_waiting_days: 3      # the nightly sweep flags tickets waiting on you longer than this
```

## Projects and manifests

Each project is one manifest. Unknown fields are errors. The full shape; fields marked `# Phase N` aren't built yet:

```yaml
project: app
repos:
  - name: acme/app-api
    url: https://github.com/acme/app-api.git
    check: pnpm test
  - name: acme/app-web
    url: https://github.com/acme/app-web.git
    check: pnpm test:e2e
agents:
  planner: claude-code/opus         # Phase 3
  implementer: claude-code/sonnet   # steps up to opus after 2 failed check runs (Phase 3)
  reviewer: claude-code/opus        # Phase 3
limits:
  spend_per_run_usd: 4
  minutes_per_run: 45
  spend_per_day_usd: 20             # optional: pause the project at today's spend
  spend_per_month_usd: 100          # optional
  spend_per_epic_usd: 40            # default 40: children wait once an epic has spent this
  child_tickets_per_epic: 5         # default 5: more than this wait for the owner
  ticket_depth: 2                   # default 2: proposals deeper than this wait for the owner
concurrency:
  max_agents: 3
always_needs_you:                   # PRs touching these wait for the owner
  - "**/billing/**"
  - "**/auth/**"
never_touch: [secrets/, "**/*.pem"] # commits touching these fail the checks
permissions:
  push: "agent/*"
egress: [github.com, registry.npmjs.org]   # the project's own hosts; Forge adds the model API for agents
github_check: enforce               # or warn: run even if the repo check fails
reviews: [plan, code]               # default both; each is a run on the reviewer's model
agent_readable_ci_secrets: [NPM_READ_TOKEN]  # CI secrets agent PRs may read, if harmless when leaked
mcp:                                # external MCP servers Forge calls for agents, with a token from secrets/
  sentry: { url: "https://mcp.sentry.dev/mcp", secret: mcp-sentry, stages: [plan, implement], tools: [search_issues, get_issue] }
```

- Every run gets a whole-project workspace: all of the project's repos, cloned fresh.
- Manifests are policy: checked before every dispatch, never writable by agents.
- On the server they live in a separate `forge-control` repo, so an agent working on the `forge` repo can never edit its own policy. In local mode they live in `~/.forge/control`, a local git repo that's never pushed and never mounted into a sandbox.
- New repos are created only by Forge itself, from a template with branch protection on (Phase 4).
- Before every run, Forge checks each GitHub repo: a ruleset on the default branch requiring a review and named status checks that Forge can't bypass, CODEOWNERS covering always-needs-you paths, no `pull_request_target`, and no secrets in workflows agent PRs trigger.

## Stages and loops (Phase 3 onward)

1. An idea comes in. The intake agent picks the project and writes a spec, or the owner parks it in the project's backlog.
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
- One job scheduler runs everything recurring: the nightly sweep (retry stuck runs, flag tickets waiting too long) first, then the owner's jobs, the daily briefs and the learning pass. Jobs are files in the control repo.
- Failures, retries, send-backs and conflicts become problems, grouped by signature, so repeats are counted instead of forgotten.
- Each repo's architecture rules (`.forge/rules/`) run as a check on every run.
- A weekly learning pass folds repeated review feedback and recurring problems into prompts, through a reviewed change.
- A benchmark set of past tickets (`bun run bench`) reruns after every prompt or model change.
- Review load (time to review, size of "needs you") is tracked, and decisions come one at a time in a focus queue, each with a brief.

Sharing a machine: a per-machine sandbox cap, a per-project `max_agents`, readers (intake, planning, review) in parallel, writers in parallel unless their planned paths overlap, dependencies respected, round-robin between projects.

Parallel work on the same code, in the order to build it:

1. Declared paths per ticket; never run two writers whose paths overlap.
2. Interfaces first: shared types or schema changes land as their own small ticket.
3. Stacked branches for dependent tickets.
4. An epic branch that children merge into, with dry-run merges of active branches every few minutes.
5. Later, only if collisions happen: file claims, epic notes, a merge-fixing agent.

## Security invariants

These hold in every phase. `AGENTS.md` lists the ones Phase 1 enforces.

- **Agents never push.** They commit inside the sandbox. Forge scans for secrets, runs checks, then pushes `agent/*` branches and opens PRs itself. No sandbox holds a GitHub write token.
- **Model keys:** on the owner's subscription, sbx copies the Claude login into each agent sandbox, where the agent can read it (accepted 2026-12-03). An API key (the main project) must never be readable there: Docker Sandboxes' secret handling or a relay on the host (Phase 4 task 12).
- **No host Docker socket** anywhere; sandboxes are managed through the `sbx` CLI, on a machine whose default network policy is deny-all.
- **Claude Code locked down inside:** Forge's agent template pins Claude Code, removes sudo, and bakes in a root-owned managed settings file (writes stay in the workspace, auto-update off) and a guard hook that blocks risky commands. The guard matches text, so it's a second line of defence behind the checks outside the sandbox.
- **Untrusted input** (web pages, issue text, MCP results) only reaches read-only stages; implementers work from the approved spec.
- **No stage** can merge, change `.github/workflows`, or write to the control repo. The one exception is a ticket the owner approved to change CI. Its PR always waits for the owner, and its push uses a separate token with Workflows write, while the App keeps Workflows at No access (Phase 4 task 17).
- **GitHub as backstop:** rulesets on the default branch with required reviews and named checks, Forge (a GitHub App) never a bypass actor, CODEOWNERS on high-risk paths, CI on agent branches without secrets.
- **MCP** goes through Forge only: Forge is the one MCP endpoint in the sandbox, holds the credentials, and exposes per-stage tool lists from the manifest.
- **The app:** agents reach only a narrow agent API (Phase 3); the admin API listens on 127.0.0.1, answers only the Tailscale logins in `owners`, and is unreachable from sandboxes; keys are write-only in the UI; the server UI is served on the tailnet only. Agent-written artifacts never run in the app's origin.
- **Rules as code:** a repo's `.forge/rules/` come from its default branch and are an always-needs-you path, so an agent can't relax them.
- **Everything is logged** with its run ID, and a kill switch (Stop all agents) stops all sandboxes.

## Agent tools and models

Adapter contract: in, a prompt, workspace path and environment; during, a stream of events; out, `result.json`. Prompts and skills are plain markdown, never one tool's own format. Only the Claude Code adapter is built at launch.

Models per stage (decided 2026-12-05): Opus plans and reviews, Sonnet implements, stepping up to Opus after two failed check runs and always on always-needs-you paths. Each stage's model is set in the manifest's `agents`.

Auth: an API key for the main project (business use); a Claude subscription is fine for personal projects. Never set `ANTHROPIC_API_KEY` in a subscription setup, or billing silently switches to the API.

## Usage tracking

Forge records usage itself from each run's streamed output, one row per model call, tagged with project, ticket, stage and model: input, output, cache-write and cache-read tokens, the cost Claude Code reports, and an API-equivalent cost from a dated pricing table.

Limits: on a subscription, `claude -p --output-format stream-json --verbose` emits `rate_limit_event` messages whose `rate_limit_info.unifiedWindows` carry `five_hour` and `seven_day` utilization and reset times for the whole account. Forge stores every reading. On an API key those windows are absent.

The later Usage screen shows totals (today, week, month), charts over time, breakdowns by project, stage and model, the most expensive tickets, limit gauges with reset countdowns, and API-equivalent cost beside the plan price with a break-even line.

## The app (Phase 2 onward)

The HTTP server, the app's scaffold and the main window came in Phase 2; the backlog and problems views in Phase 3; the settings window, Usage screen, phone view, focus queue, diff viewer and artifacts in Phase 4. A web app embedded in the binary, styled as a dark, native-feeling Mac app, plus a phone view: the same site in one column over Tailscale, not an app to install, and without notifications (decided 2026-12-06).

- **Main window:** sidebar with Needs you, Running, Queued and projects. A list in the middle; the selected item on the right. Waiting items get Approve, Send back and Reject plus a note for the next agent. Running items show a live log and their limits. Projects show their rules as grouped settings. Each ticket has its history (the audit log).
- **Focus queue and review:** one decision at a time, ordered by what it unblocks, with a brief; PRs reviewed in Forge's own diff viewer, with the approval submitted to GitHub as the owner.
- **Settings window:** General (sandbox count, stop all agents), Keys (write-only, replace in place), Access.
- **Usage screen:** as above.
- **Phone:** Needs you and Running lists; tapping a decision opens a sheet with Approve and Send back.

Design rules: the system font (SF Pro on Apple devices), IBM Plex Mono only for logs; one accent (Mac selection blue) for the selected row and primary button; colour elsewhere only where it means something; grouped boxes only in settings-style views; no decorative dots or coloured badges; specific copy that says what an agent found, why something waits, what a button does.

## Running and updating

- **Server:** systemd service, the GitHub App (installation tokens since Phase 2; repo creation in Phase 4), Docker Sandboxes on Ubuntu with KVM, a local Docker Hub cache (sbx fetches each sandbox's kit from Docker Hub, against a limit of 200 pulls an hour), UI on the tailnet.
- **Mac (local mode):** launchd service, local control folder, Keychain PAT, Docker Sandboxes on Apple silicon (macOS 14+).
- **Releases:** pushing a tag `vX.Y.Z` builds the binaries and both sandbox templates with checksums as a draft release; the tag is the version, stamped in at build time. `forge update vX.Y.Z` installs a published release and, on first start, its templates.
- **Release pipeline tests:** unit, adapter contract (fake agent), security on real sandboxes in CI, Linux integration on real sandboxes, macOS integration nightly, upgrade-and-rollback, app browser and UI property tests, and the benchmark set.
- **Server updates:** CI builds a candidate; a staging instance on the server works scripted tickets; the owner promotes it by moving the `stable` tag (always manual for policy, credential or sandbox changes); the server drains running work (up to 30 minutes), backs up `state.db`, installs beside the old binary, health-checks, and rolls back on its own if the check fails. Each release pins its Claude Code and sandbox template versions.

## Build phases

| Phase | What | Done when |
| --- | --- | --- |
| 1. Smallest useful slice (done) | validator in local mode, one project, stopgap CLI, Docker Sandboxes, manifests, budgets, secret scan, Forge pushes and opens PRs | A real ticket ships as a reviewed PR |
| 2. App foundation, policy and security (done, 2026-12-05) | HTTP server and admin API, the app's main window, sandbox templates, egress rules, limits, GitHub rulesets and CODEOWNERS, the GitHub App, the benchmark script (baseline deferred), release build and `forge update` | Work is managed in the app, and an agent can't push to main or read the GitHub token |
| 3. Loops and gates | Stages and models per stage, idea inbox, backlog, epics, MCP, review stages, scheduler, epic branches, step-up, resumable runs, job scheduler and nightly sweeps, problems, architecture rules | An idea ships as PRs with only two approvals (epic and PR) |
| 4. Rest of the app, and the server | Settings, Usage, phone view, focus queue and briefs, diff viewer and PR review, typed artifacts, Schedules, the rest of the GitHub App, hardening, staging, model-key handling, app tests (the main project's setup deferred) | A PR is reviewed and approved in Forge, and Forge can do its own work |
| 5. Cutover | Parallel run, tuning, benchmark baseline and learning pass, review load, problem escalation, comprehension quizzes, turning off the old pipeline | The old pipeline off with nothing missed for two weeks |

Work not in a phase lives in Forge's own backlog: the forge project's Backlog view in the app.

## Moving off the old pipeline

- **Carry over:** the `claude-agent` image and its containment rules, the five stage prompts (they become skills), and the stage names as display states in the app.
- **Carry over the lessons:** a strict result contract instead of word matching, no worktrees inside containers, failures that never re-trigger themselves, and labels that are never the source of truth.
- **Drop:** the old pipeline's node graph, the `APP_*` env-var config and the label-driven triggers.
- **Parallel run:** your personal workspace moves first. Then new tickets for the main project go to Forge while the old pipeline finishes what it already has.
- **Rollback:** The old pipeline stays installed but idle for two weeks after cutover.

## Open decisions

Decided on 2026-12-05:

- [x] **Starting limits:** per run $4 and 45 minutes, per epic $40, 5 child tickets per epic, depth 2. Phase 5 tunes them from real costs.
- [x] **Auto-merge:** none for now; it's in the backlog until review load shows a need.
- [x] **Models per stage:** Opus plans and reviews, Sonnet implements and steps up to Opus after two failed check runs or on always-needs-you paths.
- [x] **Other agent tools:** none; Claude Code only, unless it falls short.
- [x] **CLI scope:** unchanged. The CLI only installs and runs Forge; the backlog's suggested CLI commands became app screens.

Still open; neither blocks Phase 3:

- [ ] **The main project's always-needs-you list.** Billing, graph schema and auth so far; anything else? Needed by Phase 4 task 14, deferred until the owner onboards the main project (2026-12-06).
- [ ] **The name.** Forge is a working name.
