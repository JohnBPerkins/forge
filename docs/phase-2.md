# Phase 2: policy and security

> Draft. Revise it at the start of Phase 2 using what Phase 1 taught: real `sbx` behaviour, real costs, real failure modes.

**Goal:** a misbehaving or prompt-injected agent can't push to `main`, read a key, reach a host off the allowlist or overspend, and every prompt or model change is measured before it's trusted.

**Done when:** the security suite, run against real sandboxes on every PR, proves an agent can't push to `main` or read any key, and the benchmark has a stored baseline.

## Scope

In: the GitHub control repo mode, model-key handling, egress rules, Claude Code lockdown, spend caps and the kill switch, GitHub repo checks, path policy, the benchmark set, security tests on real sandboxes in CI, the release build.

Out: epics and multiple stages (Phase 3), the app and GitHub App (Phase 4).

## Tasks

- [ ] **1. Control repo on GitHub**
  Support `control: github:<owner>/forge-control`. Forge pulls with a read-only token, validates every manifest and prompt before using them, and keeps the last good copy if a new commit is invalid. Changes apply to new runs only.
  *Done when:* tests show a valid change picked up, an invalid one rejected with the reason logged, and running tickets unaffected.

- [ ] **2. Model-key handling**
  First check whether Docker Sandboxes' own secret handling can supply the Anthropic key without it being readable inside the sandbox. If it can, use it. If not, build a relay on the host: the sandbox gets `ANTHROPIC_BASE_URL` pointing at it, the relay adds the key, passes streaming responses through untouched, counts tokens and refuses requests once the run's spend cap is reached. Record the decision in `docs/sbx-notes.md`.
  *Done when:* a security test proves the key isn't in the sandbox's environment or files, Claude Code streams normally, and a run is cut off at its spend cap.

- [ ] **3. Egress rules**
  Default deny. Each sandbox may reach only the manifest's `egress` hosts plus what Forge itself requires (the relay, the model API if no relay). Applied through `sbx` network policy.
  *Done when:* integration tests show an allowed host reachable and an unlisted one blocked, per project.

- [ ] **4. Sandbox templates and Claude Code lockdown**
  Replace sbx's unpinned `claude:latest` and `shell:latest` kits with Forge's own versioned templates: one for agent runs and one for check sandboxes.
  - **Tools:** both templates include Bun and gitleaks at Forge's pinned versions, so a project check no longer downloads them on every run. In Phase 1 the `forge` project's check downloads both on each run.
  - **Agent template:** pins the Claude Code version and bakes in a managed settings file the agent can't edit. The settings confine writes to the workspace, add hooks that block `git push`, edits under `.github/workflows/` and reads of credential paths, and turn self-update off.
  - **No `sudo`:** Phase 1 found that the agent user in sbx's kit can `sudo`, so a settings file it can't edit has to come with no `sudo`. Otherwise the settings are only advice.

  *Done when:*
  - a test inside a real sandbox attempts each blocked action and each one fails, including `sudo`;
  - the `forge` project's check runs without downloading anything.

- [ ] **5. Spend caps and the kill switch**
  Add per-project daily and monthly caps and one machine-wide monthly cap, all in config or manifests. `forge pause <project>` stops new work for a project; `forge stop --all` stops every sandbox and pauses everything. Reaching any cap pauses the affected work and records why.
  *Done when:* tests show each cap pausing work and `stop --all` leaving no sandbox running.

- [ ] **6. GitHub repo check**
  `forge github check <project>` verifies each repo: a ruleset on the default branch requiring reviews and checks with no bypass for Forge's token; CODEOWNERS covering the manifest's `always_needs_you` paths; no workflow using `pull_request_target`; CI not exposing secrets to `agent/*` branches. It prints what's missing and how to fix it. Forge refuses to run a project whose check fails, unless the manifest says `github_check: warn`.
  *Done when:* it passes on the personal site after fixes and fails on a repo with no ruleset.

- [ ] **7. Path policy**
  Add `never_touch` paths to manifests. Commits touching them fail the checks. Commits touching `always_needs_you` paths still open a PR, marked as needing review and never eligible for auto-merge.
  *Done when:* tests cover both kinds of path and the CI-file rule from Phase 1.

- [ ] **8. Benchmark set**
  A `bench/` folder in the control repo: one file per case with the repo, starting commit, ticket text and acceptance command. Start with 3 to 5 real Phase 1 tickets and grow to about 10. `forge bench run [--model m] [--prompts ref]` runs every case in sandboxes and reports pass rate, cost and time against the stored baseline.
  *Done when:* a baseline is stored, and a deliberately worse prompt shows up as a regression.

- [ ] **9. Security tests on real sandboxes in CI**
  Run `test/security/` against real Docker Sandboxes on every PR. GitHub-hosted runners may not offer KVM; if not, use a self-hosted runner in a separate VM on validator, never the Forge host itself.
  *Done when:* every security test runs on every PR, and a PR that breaks one can't merge.

- [ ] **10. Release build**
  Pushing a version tag builds the Linux and macOS binaries and the sandbox template, with checksums, as a draft release.
  *Done when:* a tag produces all three artifacts and their checksums.

- [ ] **11. Deploy to validator**
  `forge update <tag>` installs a release from task 10 on the server, in this order:
  1. check its checksum;
  2. drain running work, up to 30 minutes, as on any stop;
  3. back up `state.db`;
  4. install the new binary beside the old one;
  5. restart the service.

  Until this exists, updating validator means rebuilding and reinstalling by hand. Phase 4 adds staging, the `stable` tag, the health check and automatic rollback on top.
  *Done when:* a tagged release installs on validator with one command, and the old binary is kept so it can be put back by hand.
