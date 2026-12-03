# Phase 2: the app's foundation, policy and security

> Draft. Revise it at the start of Phase 2 using what Phase 1 taught: real `sbx` behaviour, real costs, real failure modes. Before starting, add the mockup screenshots and design rules to `docs/design/`.

The app's foundation comes first, because the CLI only installs and runs Forge (AGENTS.md). Every control from here on (pausing, stopping, approving) lives in the app and its API.

**Goal:** the owner adds, watches and decides on work in the app instead of the CLI, and a misbehaving or prompt-injected agent can't push to `main`, read a key, reach a host off the allowlist or overspend, and every prompt or model change is measured before it's trusted.

**Done when:**
- tickets are added and reviewed in the app, and Phase 1's stopgap commands are removed;
- the security suite, run against real sandboxes on every PR, proves an agent can't push to `main` or read any key;
- the benchmark has a stored baseline.

## Scope

In: the HTTP server with separate admin and agent APIs, the embedded web app's scaffold and main window, the GitHub control repo mode, model-key handling, egress rules, sandbox templates and Claude Code lockdown, spend caps and the kill switch, GitHub repo checks, path policy, the benchmark set, security tests on real sandboxes in CI, the release build, the first deploy step.

Out: epics and multiple stages (Phase 3); the settings window, Usage screen, phone view and the GitHub App (Phase 4).

## Tasks

- [ ] **1. HTTP server and API split**
  Two listeners: the admin API on localhost, served to the tailnet with `tailscale serve`, which identifies the owner; and the agent API on its own socket, reachable only from sandboxes. Neither can call the other's routes. Loosening a limit or permission requires signing in again.
  *Done when:* a security test proves the admin API is unreachable from a sandbox, and admin requests without a Tailscale identity are refused.

- [ ] **2. Web app scaffold**
  A small front end built at release time and embedded in the binary, served by `forge up` on the admin listener. Live updates over server-sent events. Choose the framework in this task and record why; keep the bundle small.
  *Done when:* `forge up` serves the app from the compiled binary with no files beside it.

- [ ] **3. Main window**
  Per `docs/design/`: a sidebar with Needs you, Running, Queued and projects; a list in the middle; the selected item on the right. Decisions get Approve, Send back and Reject plus a note for the next agent. Running items show the live log and their limits. Projects show their rules; edits become a reviewed commit to the control repo (a PR on the server, a confirmed diff in local mode). A quick-entry box adds tickets, and ideas once Phase 3 brings them. Once the app covers them, remove Phase 1's stopgap commands `ticket`, `run-once`, `log` and `status`.
  *Done when:* every action in the mockups works against a real Forge instance.

- [ ] **4. Control repo on GitHub**
  Support `control: github:<owner>/forge-control`. Forge pulls with a read-only token, validates every manifest and prompt before using them, and keeps the last good copy if a new commit is invalid. Changes apply to new runs only.
  *Done when:* tests show a valid change picked up, an invalid one rejected with the reason logged, and running tickets unaffected.

- [ ] **5. Model-key handling**
  First check whether Docker Sandboxes' own secret handling can supply the Anthropic key without it being readable inside the sandbox. If it can, use it. If not, build a relay on the host: the sandbox gets `ANTHROPIC_BASE_URL` pointing at it, the relay adds the key, passes streaming responses through untouched, counts tokens and refuses requests once the run's spend cap is reached. Record the decision in `docs/sbx-notes.md`.
  *Done when:* a security test proves the key isn't in the sandbox's environment or files, Claude Code streams normally, and a run is cut off at its spend cap.

- [ ] **6. Egress rules**
  Default deny. Each sandbox may reach only the manifest's `egress` hosts plus what Forge itself requires (the relay, the model API if no relay). Applied through `sbx` network policy.
  *Done when:* integration tests show an allowed host reachable and an unlisted one blocked, per project.

- [ ] **7. Sandbox templates and Claude Code lockdown**
  Replace sbx's unpinned `claude:latest` and `shell:latest` kits with Forge's own versioned templates: one for agent runs and one for check sandboxes.
  - **Tools:** both templates include Bun and gitleaks at Forge's pinned versions, so a project check no longer downloads them on every run. In Phase 1 the `forge` project's check downloads both on each run.
  - **Agent template:** pins the Claude Code version and bakes in a managed settings file the agent can't edit. The settings confine writes to the workspace, add hooks that block `git push`, edits under `.github/workflows/` and reads of credential paths, and turn self-update off.
  - **No `sudo`:** Phase 1 found that the agent user in sbx's kit can `sudo`, so a settings file it can't edit has to come with no `sudo`. Otherwise the settings are only advice.

  *Done when:*
  - a test inside a real sandbox attempts each blocked action and each one fails, including `sudo`;
  - the `forge` project's check runs without downloading anything.

- [ ] **8. Spend caps and the kill switch**
  Add per-project daily and monthly caps and one machine-wide monthly cap, all in config or manifests. In the app, Pause on a project stops new work for it, and Stop all agents on the main window stops every sandbox and pauses everything. Phase 4's Settings window gets the same control. Both go through the admin API. Reaching any cap pauses the affected work and records why.
  *Done when:* tests show each cap pausing work and `stop --all` leaving no sandbox running.

- [ ] **9. GitHub repo check**
  When a project is added and before each run, Forge checks each of its repos: a ruleset on the default branch requiring reviews and checks with no bypass for Forge's token; CODEOWNERS covering the manifest's `always_needs_you` paths; no workflow using `pull_request_target`; CI not exposing secrets to `agent/*` branches. The project's page in the app shows what's missing and how to fix it. Forge refuses to run a project whose check fails, unless the manifest says `github_check: warn`.
  *Done when:* it passes on the personal site after fixes and fails on a repo with no ruleset.

- [ ] **10. Path policy**
  Add `never_touch` paths to manifests. Commits touching them fail the checks. Commits touching `always_needs_you` paths still open a PR, marked as needing review and never eligible for auto-merge.
  *Done when:* tests cover both kinds of path and the CI-file rule from Phase 1.

- [ ] **11. Benchmark set**
  A `bench/` folder in the control repo: one file per case with the repo, starting commit, ticket text and acceptance command. Start with 3 to 5 real Phase 1 tickets and grow to about 10. A developer script in the forge repo, `bun run bench -- [--model m] [--prompts ref]`, not a `forge` command, runs every case in sandboxes and reports pass rate, cost and time against the stored baseline.
  *Done when:* a baseline is stored, and a deliberately worse prompt shows up as a regression.

- [ ] **12. Security tests on real sandboxes in CI**
  Run `test/security/` against real Docker Sandboxes on every PR. GitHub-hosted runners may not offer KVM; if not, use a self-hosted runner in a separate VM on validator, never the Forge host itself.
  *Done when:* every security test runs on every PR, and a PR that breaks one can't merge.

- [ ] **13. Release build**
  Pushing a version tag builds the Linux and macOS binaries and the sandbox template, with checksums, as a draft release.
  *Done when:* a tag produces all three artifacts and their checksums.

- [ ] **14. Deploy to validator**
  `forge update <tag>` installs a release from task 10 on the server, in this order:
  1. check its checksum;
  2. drain running work, up to 30 minutes, as on any stop;
  3. back up `state.db`;
  4. install the new binary beside the old one;
  5. restart the service.

  Until this exists, updating validator means rebuilding and reinstalling by hand. Phase 4 adds staging, the `stable` tag, the health check and automatic rollback on top.
  *Done when:* a tagged release installs on validator with one command, and the old binary is kept so it can be put back by hand.
