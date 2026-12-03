# Forge: plan for the new agent system

Nov 29, 2026 · @John Perkins

## Why rebuild

Forge replaces the old pipeline with one app that runs agents on any project, lets them create follow-up work within limits, and brings you only the decisions that matter.

What held the old setup back:

- **The main project only.** Label IDs, paths and your user ID lived in env vars written for one workspace.
- **One repo per ticket.** Worktrees broke inside Docker, and changes spanning repos had no home.
- **Labels as the database.** State lived in Linear labels, so transitions could race, and writes needed a GraphQL workaround.
- **A straight pipeline.** Agents couldn't file tickets, so every handoff waited on you.
- **Fragile signals.** Approval was a word match on stdout, so "NOT APPROVED" also passed.

What Forge must do:

1. Run any project with any number of repos, set up by writing one manifest.
2. Take a rough idea from anywhere and turn it into worked tickets.
3. Let agents plan and file follow-up work inside budgets and depth limits.
4. Bring you epics, PRs and anything on a project's high-risk list, and nothing else.
5. Enforce access control outside the agent, where it can't be talked around.
6. Run the same code on validator and on your Mac.
7. Swap agent tools and models through config.

## Architecture

Forge is one orchestrator binary that turns tickets into sandboxed agent runs, built from four swappable parts so the same code runs everywhere.

&#91;embedded content: Forge architecture · orchestrator, sandbox, proxy\]

Agents work only inside their sandbox. Every key is added by the proxy on the way out, and every policy check happens in the orchestrator.

The core loop, for every piece of work:

1. Pick it up: a new idea, a ticket you added, a scheduled sweep or an agent's proposal.
2. Check it against the project's manifest: budget, depth, risky paths.
3. Claim it and start a fresh sandbox with every repo in the project.
4. Run the stage's agent through its adapter, streaming the log to the app.
5. Read `result.json`, run the acceptance tests and secret scan outside the sandbox, then push the branch and open the PR.
6. Update state, then queue the next stage or put it in Needs you.
7. On failure, retry once with the failure log, then ask you.

| Swappable part | Options |
| --- | --- |
| Manifests | GitHub control repo, or a local folder |
| Sandbox | Docker Sandboxes (a microVM per run); plain Docker only as a fallback |
| Credential source | GitHub App broker, or a Keychain PAT |
| Agent tool | Claude Code at launch; Codex or Cursor only if needed |

Forge is written in Bun and TypeScript and compiled to one binary. Tickets live only in Forge: there is no outside tracker, and you add and review work in the app or on your phone.

**The app is the interface; the CLI only installs and runs Forge.** New features get app screens and the API behind them, never new CLI commands. The CLI keeps just what the app can't do for itself: installing, starting, stopping and updating the service.

The design borrows the shape of OpenAI's [Symphony](https://openai.com/index/open-source-codex-orchestration-symphony/) spec (the tracker as control plane, one workspace per ticket) but is written fresh. Its reference code is in Elixir and OpenAI isn't maintaining it as a product.

## Projects and manifests

Each project is one manifest file in a protected control repo, so adding a project means adding a file, not cloning a workflow.

```yaml
project: app
repos:
  - name: acme/app-api
    check: pnpm test
  - name: acme/app-web
    check: pnpm test:e2e
  - name: acme/app-graph
    check: make check
agents:
  planner: claude-code/opus
  implementer: claude-code/sonnet   # steps up to opus after 2 failed check runs
  reviewer: claude-code/opus
limits:
  spend_per_run_usd: 4
  spend_per_epic_usd: 40
  child_tickets_per_epic: 5
  ticket_depth: 2
concurrency:
  max_agents: 3            # this project's share of the machine
  implementers_per_repo: 1
always_needs_you:
  - "**/billing/**"
  - "app-graph/schema/**"
  - "**/auth/**"
permissions:
  push: "agent/*"
  merge: never
  workflows: deny
egress: [api.anthropic.com, github.com, registry.npmjs.org]
auto_merge: none
```

- **Every run gets a whole-project workspace.** A fresh sandbox clones every repo in the manifest, which fixes the worktree-in-Docker bug and lets one ticket change several repos.
- **Manifests are policy, not suggestions.** The orchestrator checks them before every dispatch, and agent tokens can't write to the control repo.
- **New projects from ideas.** When an approved epic needs a repo, Forge itself creates it from a template with branch protection on, then opens a PR adding the manifest. The agent only asks for the repo.
- **Edits from the app become PRs.** Saving a project's rules in the UI commits to the control repo, so every policy change has git history. Loosening a limit asks you to sign in again.
- **Example limits are placeholders.** The dollar amounts above are starting points to tune once real runs show what tickets cost.

Where manifests live depends on the install:

- **Server:** a private `forge-control` repo on GitHub, separate from the `forge` app repo, so an agent working on Forge itself can never edit its own policy. No agent token gets write access to it.
- **Local mode (any Mac, including a work machine):** a local git repo at `~/.forge/control`, created by `forge init` and never pushed. It is never mounted into a sandbox, only the app writes to it, and you confirm each change from a diff. Loosening a limit asks for Touch ID or your password.
- **Nothing is shared.** A local install never reads or writes the GitHub `forge-control`, and work and personal installs share no projects, tickets or policy.

## Loops: from idea to merged work

You approve an idea once as an epic; agents then work its tickets on their own and come back only at the gates below.

The path of one idea:

1. You drop a sentence into the inbox from the app or your phone.
2. The intake agent picks the project (or proposes a new one) and writes a spec.
3. The planner splits the spec into an epic with child tickets.
4. You approve the epic. That one approval covers every child ticket inside its scope.
5. Each child runs plan, plan review, implementation and code review, each in its own sandbox.
6. A PR lands. It merges on its own only where the manifest allows auto-merge; otherwise it comes to you.

When work goes ahead without you:

| Situation | What happens |
| --- | --- |
| Child ticket under an approved epic | Runs without asking |
| Agent proposes a ticket outside the epic | Waits in Needs you as a proposed ticket |
| Change touches an always-needs-you path | Waits for your review, even inside an epic |
| PR on an auto-merge path with checks passing | Merges on its own |
| Spend, ticket count or depth limit reached | Stops and asks |
| Run fails checks twice | Retries once with the failure log, then asks |

Rules that keep the loops honest:

- **Agents report through a file, not a word.** Each run writes `result.json` with its outcome, proposed tickets and a short summary. No more stdout matching.
- **Acceptance tests come first.** The planner writes executable acceptance tests for each ticket before implementation starts. Forge runs them itself when the implementer finishes, instead of taking `result.json` on trust.
- **Agents propose tickets through Forge.** They call a narrow `propose_ticket` tool; Forge checks the budget and depth before anything is created.
- **State lives in Forge, not in labels.** Each install keeps tickets, runs and budgets in SQLite. There is no outside tracker to keep in step.
- **Crash recovery.** On restart, Forge finds orphaned sandboxes and either resumes their tickets or marks them failed.
- **Nightly sweeps.** A scheduled pass retries stuck runs, flags tickets waiting too long and suggests what to run next.
- **A weekly learning pass.** Repeated review comments and failure patterns are folded into each project's skills, through a PR you approve.
- **A benchmark set.** About 10 past tickets with known good outcomes are rerun after every prompt or model change, so a change that makes Forge worse shows up before it ships.
- **Review load is measured.** Forge tracks time to review and the size of Needs you. If they grow, add auto-merge paths before adding agent slots.

How agents share a machine:

- **Two caps.** Each machine has a sandbox limit in its config; each project has `max_agents` in its manifest.
- **Readers run in parallel, writers don't by default.** Intake, planning and review run side by side within the project's cap. Code-writing stages start at one implementer per repo; the planner can mark tickets that touch separate areas as safe to run together.
- **Dependencies hold.** A ticket that needs another's changes waits, even with free slots.
- **Fair sharing.** The scheduler rotates between projects so one large epic can't take every slot, and work you just unblocked goes ahead of new queue items.
- **Sizing.** Start at about 2 CPU cores and 4 GB of RAM per sandbox, leave headroom for the machine itself, and tune from real runs. On a work machine, keep it to 2 or 3.

## Agents working on the same code

Parallel agents avoid most conflicts at planning time, and the rest are caught within minutes on a shared epic branch rather than at PR time.

Start with layers 1, 2, 3 and 5. Add claims, notes and the merge-fixing agent only if collisions show up in practice; with one implementer per repo they may rarely be needed.

1. **Declared paths.** Each ticket lists the paths it expects to touch, such as `app-api/search/**`. The scheduler never runs two writers whose paths overlap.
2. **Interfaces first.** When two tickets share a new type, API or schema change, the planner adds a small ticket that lands only that interface. Once it merges, both build against it in parallel.
3. **Stacked branches.** A ticket that needs another's changes branches off that ticket's branch instead of waiting for it to merge.
4. **File claims.** An agent that needs a file outside its declared paths calls `claim(paths)` first. If another agent holds it, Forge says who and why, and the agent works around it or waits.
5. **One epic branch, checked often.** Child tickets merge into the epic's branch, not main. Agents commit small and rebase before pushing, and Forge dry-runs a merge of all active branches every few minutes, warning both agents the moment two collide.
6. **Epic notes.** Agents post short notes to the epic through Forge ("renamed `SearchResult.cursor` to `nextCursor`"), and Forge adds new notes to the others' context at their next step. Notes stay inside one project and are read as information, never as instructions.
7. **A merge-fixing agent.** A conflict that still happens goes to an agent that resolves it on the epic branch with both specs in view and reruns the tests. If the changes contradict each other rather than just touching the same lines, it comes to you.

Not planned: live co-editing of one file. Agents test between edits, so changes landing mid-run would make their test results meaningless. The real risk is two changes that each pass but break together, and tests on the epic branch catch that.

## Security and access control

The manifest states the policy, and everything that enforces it runs outside the sandbox, where an agent can't reach or rewrite it.

### Credentials

- **Agents never push.** An agent commits inside its sandbox and stops. Forge then runs the secret scan and acceptance tests outside the sandbox, pushes the branch and opens the PR from `result.json`. No sandbox ever holds a GitHub write token.
- **One GitHub App for everything.** Its private key stays in the orchestrator, which uses one-hour installation tokens scoped to a project's repos to clone, push and open PRs.
- **Model keys through a local relay.** Claude Code points at a local endpoint (`ANTHROPIC_BASE_URL`) that adds the API key and counts spend. It's a plain relay, so no traffic decryption is needed. Check Docker Sandboxes' own secret injection before building this.
- **Repo creation is Forge's job.** Creating repos needs a powerful permission, so only the orchestrator does it, from a template with branch protection already on.
- **On the Mac,** a fine-grained PAT from the Keychain, used only by Forge itself. The App key stays on the server.

### What each stage can do

| Stage | Repo access | Can push to | Can also |
| --- | --- | --- | --- |
| Intake | Read | Nothing | Propose a project or epic |
| Planner | Read | Nothing | Propose child tickets, write acceptance tests |
| Plan reviewer | Read | Nothing | Approve or return the plan |
| Implementer | Read and write, inside its sandbox | Nothing; Forge pushes its `agent/*` branch | Commit, propose follow-up tickets |
| Code reviewer | Read | Nothing | Comment on the PR, through Forge |

No stage can merge, change `.github/workflows`, or write to the control repo.

### GitHub as the backstop

- Rulesets protect `main`: required reviews and checks, and the Forge app is never a bypass actor.
- CODEOWNERS on high-risk paths (billing, graph schema, auth) forces your review whatever else happens.
- CI on agent branches runs without secrets; no workflows use `pull_request_target`.
- **Secret scan before every push.** Forge scans an agent's commits for credentials before pushing and blocks the push on a hit, whether or not the repo has its own commit hooks. Agents can skip a repo's hooks; they can't skip Forge.

### The sandbox

- **One Docker Sandbox per run.** Each run gets a microVM with its own kernel and its own Docker daemon, so tests can use `docker compose` without touching the host. Each project has an egress allowlist, and each run a time cap and a spend cap.
- **No host Docker socket anywhere.** Forge starts and stops sandboxes through the `sbx` CLI, so neither Forge nor any agent needs the host's Docker socket.
- **Claude Code locked down inside.** A settings file the agent can't edit confines writes to the workspace and adds hooks that block risky commands: a second layer under the sandbox.
- **Untrusted input stays away from write access.** Runs that read the web or outside text are read-only, and implementers work from the approved spec.

### Limits, audit and the off switch

- Every action is logged with its run ID, ticket and prompt, and GitHub attributes changes to the app.
- A kill switch per project and one for everything stops all sandboxes and revokes every outstanding token.

### The app itself

- Agents reach only a narrow agent API on its own socket; the admin API is blocked from inside containers.
- Keys are write-only in the UI: you see the last four characters, never the value.
- On the server the UI is served on your tailnet only, with your Tailscale identity as the login.

## Running on the server and the Mac

One binary and one agent image run in both places; two config values are the only difference.

| Part | validator (server) | Local mode (any Mac) |
| --- | --- | --- |
| Orchestrator | systemd service | launchd service |
| Manifests | `forge-control` repo on GitHub | Local git folder, never pushed |
| Agent sandbox | Docker Sandboxes on Ubuntu with KVM | Docker Sandboxes on Apple silicon, no Docker Desktop |
| Tickets | SQLite | SQLite only |
| GitHub access | GitHub App broker | Fine-grained PAT from the Keychain |
| App access | Tailnet only, Tailscale login | localhost |
| Parallel sandboxes | 6 | 3 |

```yaml
# config.yaml, the only per-machine file
control: github:you/forge-control   # or: local (~/.forge/control)
token_source: github-app            # or: keychain-pat
```

Build and update:

- **One release job.** GitHub Actions builds the binary for Linux and macOS and the `claude-agent` sandbox template, and publishes both with versioned tags.
- **A minimal CLI, for running the service only.** `forge init` sets up the control folder, `forge install` and `forge uninstall` register and remove the service, `forge up` runs it, and `forge update` installs an approved release. Ideas, tickets, approvals, logs, usage and status are in the app, not the CLI.
- **UI in the binary.** The web app is built at release time and embedded, so `forge up` serves it on the same port.
- **Sandbox requirements.** Docker Sandboxes needs KVM on the server (bare metal or nested virtualization), macOS 14 or later on Apple silicon, and a Docker account sign-in ([install docs](https://docs.docker.com/ai/sandboxes/install/)). Plain Docker stays as the fallback on a machine that can't run it.
- **The server is the main target.** Local mode on a Mac stays supported and tested, but nothing in the release flow depends on someone using it.

Before running it on a work machine:

- **Docker account.** Docker Sandboxes is free and doesn't need Docker Desktop, but it signs in with a Docker account. Check that's allowed; otherwise fall back to Colima or Podman.
- **IT policy.** Managed Macs can block VMs, local services or new Keychain entries; check before building around them.
- **Model access.** Use the AI access your employer approves, such as a company API key or cloud provider, never a personal key or subscription.
- **GitHub tokens.** The company's GitHub org may require approval for fine-grained PATs, or not allow them.

### Tests in the build pipeline

No one tries releases by hand first, so the pipeline has to prove each one works on both platforms before it can reach the server.

| Suite | What it proves | Runs |
| --- | --- | --- |
| Unit | Manifest parsing, policy checks, budgets, scheduler order, step-up rules | Every PR |
| Adapter contract | A scripted fake agent edits files and writes `result.json`; Forge reads it, runs acceptance tests, pushes and opens a PR against a local git server | Every PR |
| Security | From inside a sandbox: no GitHub token anywhere, admin API unreachable, hosts off the allowlist blocked, control folder absent, a planted secret blocks the push, an agent can't push at all | Every PR |
| Integration, Linux | Real Docker Sandboxes on a KVM runner, with a fake GitHub and model relay | Every PR |
| Integration, macOS | The same suite in local mode on Apple silicon | Nightly and before each release |
| Upgrade | Install the previous release, create state, upgrade, check the migration, then force a failed health check and confirm rollback | Before each release |
| App | Browser tests of the embedded UI: approve, send back, stop a run, replace a key | Every PR |
| Benchmark | About 10 past tickets with real models | On prompt or model changes and before each release |

The fake agent keeps most suites fast and free; only the benchmark spends model money. Hosted macOS runners are themselves VMs and may not run Docker Sandboxes, so the macOS suite likely needs a self-hosted Mac runner; check before relying on it.

### Updating the server

The server pulls only releases that passed every suite and a staging run, and rolls itself back if a health check fails.

1. **CI builds a release candidate** and runs the full pipeline above. CI never gets access to the server.
2. **A staging instance on the server** (its own port, data folder and test project) picks up the candidate and works scripted tickets for a few hours.
3. **You promote it** by moving the `stable` tag. A release that changes policy, credential or sandbox code always waits for you, even when everything is green.
4. **The server drains.** It stops taking new work and lets running agents finish their current stage, for up to 30 minutes; anything still running is stopped and resumed after restart through crash recovery.
5. **It backs up and installs.** The SQLite file is copied (the last few kept), the new binary is installed beside the old one, and schema changes run on start.
6. **It checks itself.** The app must be up, a sandbox must start, and GitHub and the model relay must answer. If not, it switches back to the old binary and restores the backup on its own.

- **Pinned tools.** Each release pins its Claude Code and sandbox template versions; Claude Code's self-update is off inside sandboxes. Running sandboxes finish on the template they started with.
- **Rules need no deploy.** Manifests and prompts come from `forge-control` and apply to new runs once their PR merges.
- **OS patches.** Ubuntu installs security updates automatically; reboots wait for a drain at a quiet hour.
- **Forge improving Forge.** Agents can work on the `forge` repo, but promoting a release is never something an agent or auto-merge can do.

## Agent tools and models

Each agent tool sits behind a small adapter, so choosing Claude Code for planning and another tool for implementing is a manifest change, not a code change. Only the Claude Code adapter is built at launch; others are added only if Claude Code falls short.

The adapter contract:

- **In:** a prompt, the workspace path, and the environment for that stage.
- **During:** a stream of events the app shows as the live log.
- **Out:** `result.json` with the outcome, proposed tickets and a summary. Forge opens the PR itself.

What stays tool-neutral:

- Prompts and skills live as plain markdown (`AGENTS.md` and per-stage skill files), never in one tool's own format.
- MCP servers are defined once; each adapter writes them in its tool's format.
- Spend is counted at the egress proxy, so every tool is measured the same way.

Models per stage: a larger model plans and reviews, and a cheaper one implements routine tickets. Forge steps up to the larger model after two failed check runs, and always uses it on always-needs-you paths.

### MCP servers

Agents can use MCP servers, but they reach them only through Forge, which holds the credentials and decides which tools each stage sees.

- **Forge is the one MCP endpoint in the sandbox.** It forwards calls to the real servers (Sentry, Vercel and so on) and adds their credentials on its side, so no OAuth token sits in a sandbox.
- **Per-stage tool lists in the manifest.** Planners usually get read-only tools; a write tool is opened to a stage only when the manifest says so.
- **Forge's own tools are MCP tools too.** `propose_ticket`, `report` and later `claim` and `post_note` are served the same way, so agents use one interface for everything.
- **Local servers that need no secrets** can run inside the sandbox, at pinned versions.
- **MCP results count as untrusted input.** An issue body or error log can carry injected instructions, so the read-only rule for outside text applies.
- **Every call is logged** with its run ID, like any other action.

```yaml
mcp:
  sentry: { stages: [planner, implementer], tools: read-only }
  vercel: { stages: [implementer], tools: read-only }
```

| Tool | Headless command | Auth | Notes |
| --- | --- | --- | --- |
| Claude Code | `claude -p` or the Agent SDK | API key for the main project; your subscription for personal projects | Key added by the proxy. Default for every stage at launch. |
| Codex CLI | `codex exec` | OpenAI API key | Key added by the proxy. |
| Cursor CLI | `agent -p` | `CURSOR_API_KEY` ([Cursor headless docs](https://cursor.com/docs/cli/headless)) | Talks to Cursor's own servers, so its key likely sits inside the sandbox. Use a separate key you can revoke on its own and allow Cursor's domains only on those runs. |

Two cautions:

- **Subscription rules move.** Anthropic's rules for automated use on a Claude subscription changed during 2026; check the current [help article](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-plan) before relying on it. For the main project, Anthropic points business use to API keys ([Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)).
- **Open-weight models are out of scope for now.** Routing the proxy through a model gateway later would add them without changing the adapters.

## The app

The app ships inside the binary as a dark, native-style Mac app with three surfaces; the clickable mockups are on the [Forge canvas](https://claude.ai/artifact/WHLC1Qesa4ALBR64q7VprM).

| Surface | What it does | Mockup |
| --- | --- | --- |
| Main window | Sidebar with Needs you, Running, Queued and your projects. A list in the middle, the selected item on the right: approve, send back or reject decisions; a live log and limits for running agents; rules and limits for a project. New idea opens a quick entry box. | [Main window](https://claude.ai/artifact/WHLC1Qesa4ALBR64q7VprM#artboard-Main) |
| Settings window | General (sandbox count, stop all agents), Keys (write-only, replace in place) and Access (tailnet only, sign-in, re-auth rules). | [Settings](https://claude.ai/artifact/WHLC1Qesa4ALBR64q7VprM#artboard-Settings) |
| iPhone | Needs you and Running as grouped lists; tapping a decision opens a sheet with Approve and Send back; New idea in the toolbar. | [iPhone](https://claude.ai/artifact/WHLC1Qesa4ALBR64q7VprM#artboard-Phone) |

### Usage

A Usage screen in the main window shows spend and tokens overall, per project and over time, how close you are to your limits, and what the same work would cost on the API versus a subscription.

- **Views:** totals for today, this week and this month; a chart over time by day, week or month; breakdowns by project, stage (planner, implementer, reviewer) and model; the most expensive tickets.
- **Current limits on an API key:** rate-limit headroom read from the model relay, and spend against each run, epic and monthly budget.
- **Current limits on a subscription:** Claude Code's streamed output in headless mode includes \`rate\_limit\_event\` messages carrying the account's 5-hour and 7-day utilization and reset times. Forge records the latest values from every run and shows them as gauges with reset countdowns. They cover the whole account, so your own interactive Claude Code use shows up too, which is what you want for pacing. Between runs the gauges show the last reading and its age.
- **API vs subscription:** every run's tokens are also priced at API rates from a pricing table Forge keeps dated. The screen shows that monthly API-equivalent cost beside the plan price you enter, with a break-even line. For the main project this stays informational, since the main project runs on an API key.
- **Where the numbers come from:** Forge records usage itself from each run's streamed output, tagged with project, ticket, stage and model. [ccusage](https://github.com/ryoppippi/ccusage) isn't the source: sandboxes are destroyed after each run, taking Claude Code's local logs with them, and ccusage doesn't know Forge's projects or tickets. Its 5-hour window logic and pricing approach are the model to follow, and it stays useful for your own interactive Claude Code use outside Forge.

Design rules to keep when building it:

- The Mac system font for everything; IBM Plex Mono only for agent logs.
- One accent, the Mac selection blue, for the selected row and the primary button. Other colour only where it means something: added and removed lines, Stop.
- Grouped boxes only in rules and settings, as in System Settings. Elsewhere, rows and thin rules.
- No decorative dots or coloured badges; counts read like unread counts in Mail.
- Specific copy: what an agent found, why something waits for you, what a button will do.
- Leave the top-left corner clear for real window controls when it's installed as a Mac app.
- The iPhone view is a PWA over Tailscale. It's how you review and approve away from your desk. Its push notifications need HTTPS, which Tailscale can provide.

## Build phases and migration

Build on validator first, run the main project on Forge alongside the old pipeline, then turn the old pipeline off once nothing is missed for two weeks.

&#91;embedded content: Build phases · 5 phases, each with a gate\]

Each phase ends with a check you can run yourself, shown on the right; the next phase starts only once it passes. "2 approvals" means the epic and the final PR.

Phase 1 is deliberately thin: it runs on validator in local mode, with no app and no GitHub App. Tickets go in through a few stopgap CLI commands (`forge ticket`, `run-once`, `log`, `usage`, `status`), and review happens in GitHub PRs. Those commands are kept working until the app covers the same ground, then removed. Later phases build the app and its API rather than extending them. Each later piece is added when a real problem calls for it.

Moving off the old pipeline:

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
