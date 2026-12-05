# Phase 2: the app's foundation, policy and security

> Revised on 2026-12-03 from what Phase 1 taught (see "What Phase 1 changed" at the end). The mockups and design rules are in `docs/design/`.

The app's foundation comes first, because the CLI only installs and runs Forge (AGENTS.md). Every control from here on (pausing, stopping, approving) lives in the app and its API.

**Goal:** the owner adds, watches and decides on work in the app instead of the CLI, and a misbehaving or prompt-injected agent can't push to `main`, read the GitHub token or anything under `~/.forge`, reach a host off the allowlist or overspend, and a prompt or model change can be measured before it's trusted.

**Done when:**
- tickets are added and reviewed in the app, and Phase 1's stopgap commands `ticket`, `run-once`, `log` and `status` are removed;
- the security suite, run against real sandboxes on every PR, proves an agent can't push to `main`, read the GitHub token, or see `~/.forge`;
- the benchmark runs (its first baseline is deferred; see task 11).

## Scope

In: the HTTP server and admin API, the embedded web app's scaffold and main window, the GitHub control repo mode, egress rules, sandbox templates and Claude Code lockdown, spend caps and the kill switch, GitHub repo checks, path policy, the benchmark set, security tests on real sandboxes in CI, the release build, the first deploy step.

Out:
- epics, stages, and the agent API (Phase 3);
- the settings window, Usage screen, phone view, GitHub App and model-key relay (Phase 4).

## Tasks

- [x] **1. HTTP server and admin API**
  `forge up` serves the admin API on `127.0.0.1` only, on a port set in config.yaml. On validator, `tailscale serve` publishes it to the tailnet over HTTPS and adds the caller's Tailscale identity to each request. Forge refuses any request whose `Tailscale-User-Login` isn't in config.yaml's `owners` list, and any request without one. Live updates go over server-sent events.
  Manifests may not list Forge's own host or port in `egress`, so no sandbox can be allowed to reach the admin API.
  *Done when:*
  - tests show requests without an owner identity refused, and an owner's request served;
  - an integration test shows the admin API unreachable from a real sandbox, by the host's address and by its tailnet name.

  *Changed:* writes also need an `X-Forge-Request: 1` header, a JSON body and an `Origin` matching the host, because Tailscale vouches for the device, not the page. Any site open in your browser could otherwise act as you. On validator, another service holds ports 80 and 443, so the app is served on `https://<tailnet name>:8443`.

- [x] **2. Web app scaffold**
  A small front end built at release time and embedded in the binary, served by `forge up` on the admin listener. Choose the framework in this task and record why; keep the bundle small.
  *Done when:* `forge up` serves the app from the compiled binary with no files beside it.
  *Changed:* Preact, chosen in the PR. `test/server/app.test.ts` checks the compiled binary on its own. On validator the app has so far run from a checkout; the installed binary gets checked with task 14.

- [x] **3. Main window**
  Built to `docs/design/main.dc.html`:
  - **Layout:** a sidebar with Needs you, Running, Queued and the projects; a list in the middle; the selected item on the right.
  - **Needs you:** tickets Forge stopped on, each saying why. Actions: Send back with a note for the next agent (the ticket is queued again), and Reject. Approve arrives with epics and proposed tickets in Phase 3. Pull requests are reviewed on GitHub, and their items link there.
  - **Running:** items show the live log and their limits, with Stop.
  - **Queued:** Run next and Remove.
  - **Projects:** each shows its rules as grouped settings. An edit becomes a confirmed diff committed to the control folder, or a PR to the control repo once task 4 is done.
  - **Quick entry:** the box adds tickets now, and ideas once Phase 3 brings them.
  - **Checks:** each check shows as one line (name, result, time) in the app and in the PR body, not the whole check script.

  Then remove Phase 1's stopgap commands `ticket`, `run-once`, `log` and `status`, and update `docs/validator.md`.
  *Done when:* every Phase 2 action in the main window mockup works against a real Forge instance on validator.
  *Changed:* Pause on a project lets its running tickets finish; Stop and Stop all agents stop running ones.

- [x] **4. Control repo on GitHub**
  Support `control: github:<owner>/forge-control`. Forge pulls with a read-only token, validates every manifest and prompt before using them, and keeps the last good copy if a new commit is invalid. Changes apply to new runs only.
  *Done when:* tests show a valid change picked up, an invalid one rejected with the reason logged, and running tickets unaffected.
  *Changed:* `forge up` pulls the repo into `./control` at start and every minute, with `secrets/control-token` if it exists (Contents: read on the control repo), else the GitHub token. The last good commit is kept as `refs/forge/good`. Task 3 said an app edit becomes "a PR to the control repo"; that would mean Forge pushing a non-`agent/*` branch, against AGENTS.md rule 3. So in GitHub mode the app shows the change and its diff, with Copy new file and Open on GitHub, and the owner commits it.

- [ ] **5. Model-key handling**: moved to Phase 4, task 8.
  Phase 1 runs Claude Code on the owner's subscription. sbx copies its login into every agent sandbox, where the agent can read it, and the owner accepted that on 2026-12-03 (see `docs/sbx-notes.md`). The relay is needed once a project runs on an API key, which the main project does in Phase 4.

- [x] **6. Egress rules**
  Phase 1 already sets the machine to deny all and allows each sandbox only its manifest's `egress` hosts. What's left:
  - Forge adds the hosts it needs itself (the model API, for agent sandboxes only), so manifests list only the project's own hosts.
  - Check sandboxes get only the manifest's hosts.

  *Done when:* integration tests show, for two projects with different `egress` lists, each project's hosts reachable from its sandboxes and the other project's blocked, and the model API unreachable from a check sandbox.
  *Changed:* the model API's hosts come from the agent adapter (`hosts`), so a check sandbox never gets them, even when a manifest lists them.

- [x] **7. Sandbox templates and Claude Code lockdown**
  Replace sbx's unpinned `claude:latest` and `shell:latest` kits with Forge's own versioned templates: one for agent runs and one for check sandboxes.
  - **Tools:** both templates include Bun and gitleaks at Forge's pinned versions, so a project check no longer downloads them on every run. In Phase 1 the `forge` project's check downloads both on each run.
  - **Agent template:** pins the Claude Code version and bakes in a managed settings file the agent can't edit. The settings confine writes to the workspace, add hooks that block `git push`, edits under `.github/workflows/` and reads of credential paths, and turn self-update off.
  - **No `sudo`:** Phase 1 found that the agent user in sbx's kit can `sudo`, so a settings file it can't edit has to come with no `sudo`. Otherwise the settings are only advice.

  *Done when:*
  - a test inside a real sandbox attempts each blocked action and each one fails, including `sudo`;
  - the `forge` project's check runs without downloading anything.
  *Changed:* the templates are Docker's kit images (`sbx/claude`, `sbx/shell`) pinned by digest, which pins Claude Code (2.1.335), with sudo removed (the package, not just the rule), Bun and gitleaks added, and for agents the managed settings and a guard hook (`templates/guard.sh`) baked in root-owned. They're loaded with `sbx template load` and used with `-t`, and named by a hash of their files. `forge up` fetches missing ones from its own release. The adapter no longer writes the settings at run time; it refuses to start Claude Code unless they're exactly Forge's. The settings also allow only managed hooks. sbx still fetches the kit's manifest from Docker Hub on every create, even pinned by digest; CI puts a caching mirror in front so each job costs about two pulls (`docs/sbx-notes.md`, "Templates"). `test/security/sandbox-lockdown.test.ts` attempts each blocked action in real sandboxes in CI. The guard's blocks are tested by feeding it each tool call as Claude Code would, not by a live model run. "Without downloading anything" covers Bun and gitleaks; `bun install` still fetches the project's packages.


- [x] **8. Spend caps and the kill switch**
  Add per-project daily and monthly caps and one machine-wide monthly cap, all in config or manifests. In the app, Pause on a project stops new work for it, and Stop all agents on the main window stops every sandbox and pauses everything. Phase 4's Settings window gets the same control. Both go through the admin API. Reaching any cap pauses the affected work and records why.
  *Done when:* tests show each cap pausing work, and Stop all agents leaving no sandbox running.
  *Changed:* caps count Forge's API-equivalent spend in UTC days and months: `limits.spend_per_day_usd` and `limits.spend_per_month_usd` in manifests, `spend_per_month_usd` in config.yaml, all optional. They're checked when a ticket is claimed and on every model call during a run, against live spend, so a project's concurrent runs can't jointly overshoot. A run stopped at a cap comes back to Needs you. Stop all agents also sends running tickets back to Needs you, and Resume undoes the pause. Stop all sits at the bottom of the sidebar, which stays in view.

- [x] **9. GitHub repo check**
  When a project is added and before each run, Forge checks each of its repos:
  - a ruleset on the default branch requiring reviews and checks, with no bypass for Forge's token;
  - CODEOWNERS covering the manifest's `always_needs_you` paths;
  - no workflow using `pull_request_target`;
  - CI not exposing secrets to `agent/*` branches.

  The project's page in the app shows what's missing and how to fix it. Forge refuses to run a project whose check fails, unless the manifest says `github_check: warn`.
  *Done when:* it passes on the `forge` repo after fixes, and fails on a repo with no ruleset.
  *Changed:* the check can't pass with a personal token: Forge's PRs would come from the owner, who can't approve their own, so a ruleset requiring an approval Forge can't bypass would block them all. Forge now signs in as a GitHub App (`token_source: github-app`), with an installation token per repo. This is the token part of Phase 4's task 4, moved here. `forge` went public (with its history cleaned) to get rulesets. The check also fails when a ruleset can't be read, or when its status check rule names no checks. On validator, the check passes on `forge`, and the App's PR (#5) merged with the owner's approval and no bypass. Failing on a repo with no ruleset is covered by the tests, and it happened on `forge` while it was private.

- [x] **10. Path policy**
  Add `never_touch` paths to manifests. Commits touching them fail the checks. Commits touching `always_needs_you` paths still open a PR, marked as needing review and never eligible for auto-merge.
  *Done when:* tests cover both kinds of path and the CI-file rule from Phase 1.
  *Changed:* `always_needs_you` didn't exist in Phase 1's manifests, so this task adds both lists. A pattern ending in `/` is a folder, anything else a glob, tried with and without the repo's folder in front, ignoring case. The PR is marked with a "Needs your review" note at the top of its body (Phase 2 has no auto-merge to opt out of), and the app says why it's waiting.

- [ ] **11. Benchmark set**: baseline deferred until the first prompt or model change.
  A `bench/` folder in the control repo: one file per case with the repo, starting commit, ticket text and acceptance command. Start with 3 to 5 real tickets, the first being Phase 1's merge-commit fix (PR #17), and grow to about 10. A developer script in the forge repo, `bun run bench -- [--model m] [--prompts ref]`, not a `forge` command, runs every case in sandboxes and reports pass rate, cost and time against the stored baseline.
  *Done when:* a baseline is stored, and a deliberately worse prompt shows up as a regression.
  *Status:* `scripts/bench.ts` (`bun run bench`) runs each case through `runTicket` in a throwaway Forge whose origin holds only the history up to the case's commit, so the agent can't see the real fix and nothing reaches GitHub. A case passes when the ticket ends done. Four starter cases are in `docs/bench/`: Phase 1's merge-commit fix (PR #17 in forge-archive), two repo-check fixes and the README ticket. Each code case's acceptance command adds a test of the fix, which was checked to fail at its start and pass at the real fix. As on any ticket, the agent sees the acceptance command, test included, in its prompt. The tests show a worse prompt turning a pass into a regression with a fake agent.
  *Deferred (2026-12-05):* with one prompt, never changed, and one project, a baseline would have nothing to be compared with yet. The owner chose not to spend a validator run on it now. The first time the implement prompt or the model changes, run `bun run bench` with the old and the new one (`--prompts <ref>`, `--model`) and save the first as the baseline (`--save-baseline`); that ticks this task. Phase 3's planner prompts and epics are when it starts to pay off.

- [x] **12. Security tests on real sandboxes in CI**
  Run `test/security/` against real Docker Sandboxes on every PR. GitHub-hosted runners may not offer KVM; if not, use a self-hosted runner in a separate VM on validator, never the Forge host itself.
  *Done when:* every security test runs on every PR, and a PR that breaks one can't merge.
  *Changed:* GitHub-hosted runners have KVM, so there's no self-hosted runner. The `security-sandboxes` job signs in to Docker with `SBX_DOCKER_TOKEN`, a Public Repo Read-only token that agent PRs could read; the forge manifest lists it in `agent_readable_ci_secrets`. The ruleset on `forge` requires `test` and `security-sandboxes`, so a PR that breaks a security test can't merge, except by the owner's admin bypass, which Forge's App doesn't have.

- [x] **13. Release build**
  Pushing a version tag builds the Linux and macOS binaries and the sandbox templates, with checksums, as a draft release.
  *Done when:* a tag produces the binaries, the templates and their checksums.
  *Changed:* `bun run release --templates` adds `forge-agent-<hash>.tar.gz` and `forge-check-<hash>.tar.gz` to the release and to `SHA256SUMS`. The tag is the version: the build stamps it into the binaries (`--tag`), so `package.json` stays at `0.0.0-dev` and a release needs no version-bump PR. Tag `v0.1.3` produced the four binaries, both templates and their checksums; validator installed it with `forge update`, loaded the templates from the release, and ran a real ticket on them (PR #11) through the Docker Hub cache.

- [x] **14. Deploy to validator**
  `forge update <tag>` installs a release from task 13 on the server, in this order:
  1. check its checksum;
  2. drain running work, up to 30 minutes, as on any stop;
  3. back up `state.db`;
  4. install the new binary beside the old one;
  5. restart the service.

  Until this exists, updating validator means rebuilding and reinstalling by hand. Phase 4 adds staging, the `stable` tag, the health check and automatic rollback on top.
  *Done when:* a tagged release installs on validator with one command, and the old binary is kept so it can be put back by hand.
  *Changed:* releases come from `package.json`'s `repository` and must be published, since GitHub doesn't find a draft by its tag. Validator's first 0.1.0 had to be installed by hand, because the Phase 1 binary has no `update`. `sudo forge update v0.1.0` then ran on validator: checksum, backup and swap, with the old binary kept as `/usr/local/bin/forge.0.1.0`. The service wasn't installed yet, so the drain and restart are covered by `test/commands/update.test.ts` only.

## What Phase 1 changed

- **The model key.** The owner runs Claude Code on a subscription. sbx puts its tokens in every agent sandbox, and the owner accepted that. So the key relay (task 5) moves to Phase 4, where the main project's API key needs it. The goal and the Done-when lines now name the GitHub token and `~/.forge` instead of "any key".
- **The agent API.** Phase 2 has nothing for agents to call, so the agent listener moves to Phase 3's agent API and MCP gateway. Task 1 builds only the admin API.
- **Signing in again** before loosening a limit moves to Phase 4's Access settings. In Phase 2, limits change only through a confirmed diff or a reviewed PR to the control repo.
- **Egress** per sandbox, on a deny-all machine, already works (task 6).
- **The agent can `sudo`** in sbx's kit (task 7).
- **The check sandbox** downloads Bun and gitleaks on every run (task 7).
- **The checks section** of `forge log` and the PR body printed the whole multi-line check script (task 3).
- **The first real ticket** ran on the `forge` repo, so the repo check (task 9) and the benchmark (task 11) start there.
- **Task 14** pointed at "task 10" for releases; the release build is task 13.

## Audit after Phase 2 (2026-12-05)

The code was compared against `docs/phase-1.md` and this file once Phase 2 closed. Every task's *Done when* holds, apart from task 11's deferred baseline. Differences no *Changed* note recorded:

- **Repo check (task 9):** `pull_request` branch filters were read as if they named the pushed branch, so `branches-ignore: [agent/**]` passed a workflow that exposes secrets to agent PRs, and the default branch was assumed to be `main`. Fixed in PR #13.
- **Ticket states (Phase 1 task 3, Phase 2 task 3):** a `closed` state, reached from queued, needs-you and failed, backs Reject and Remove.
- **Agent environment (Phase 1 task 7):** not empty; it sets `DISABLE_AUTOUPDATER` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. Neither is a secret.
- **Egress (task 1):** "never Forge's own host" is enforced as "no private names or IP addresses".
- **Control repo (task 4):** only `prompts/implement.md` is validated, the only prompt so far (Phase 3 task 1 validates every stage's). With `token_source: github-app` and no `control-token`, the pull uses the App's token, which can write (Phase 4 task 9 makes it read-only).
- **Main window (task 3):** quick entry has a project picker and an acceptance field and submits with ⌘↩; the design's diff stat on Needs you items isn't built (Phase 4 task 6 brings a diff viewer); merged or closed PRs leave Needs you through polling every 5 minutes; each ticket has a History view of its audit log.
- **Caps (task 8):** a cap pause waits for Resume, even on a new day. The machine-wide monthly spend isn't shown (Phase 4 task 2).
- **Guard hook (task 7):** it matches the text of tool calls, so it can be got around; `docs/sbx-notes.md` now says so, and what backs each block up.
- **Built without a task:** the wait at Docker Hub's pull limit (`src/runner/patient.ts`) and the validator's Docker Hub cache; `bun run demo`; `forge version`; an unused `GET /api/tickets`.
- **Not exercised in CI:** the egress integration tests run only on validator (Phase 4 task 13 adds them to CI); `forge update`'s drain and restart are covered by unit tests only.
