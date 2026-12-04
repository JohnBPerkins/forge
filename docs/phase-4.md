# Phase 4: the rest of the app, and the server

> Draft. Revise it at the start of Phase 4. The HTTP server, the app's scaffold and its main window are built in Phase 2.

**Goal:** the owner runs everything from the app on the Mac or the phone, the server uses the GitHub App instead of a personal token, and updates install themselves safely.

**Done when:** The main project runs on Forge alongside the old pipeline, reviewed and approved from the app.

## Scope

In: the rest of the embedded web app (settings, usage, phone view), push notifications, the GitHub App broker and repo creation, server hardening, the staging instance and update flow, app tests.

Out: turning off the old pipeline (Phase 5).

## Tasks

- [ ] **1. Settings window**
  General (sandbox count, stop all agents), Keys (write-only: show the last four characters and replace in place), Access. Keys are stored in a file readable only by Forge's user, or the Keychain on a Mac. Access asks the owner to sign in again before raising a limit or loosening a permission (moved from Phase 2, task 1).
  *Done when:* a key can be replaced but never read back through the API.

- [ ] **2. Usage screen**
  Totals for today, the week and the month; charts over time; breakdowns by project, stage and model; the most expensive tickets; limit gauges with reset countdowns from the `limits` table; API-equivalent cost beside the plan price the owner enters, with a break-even line. Update the pricing table with its date.
  *Done when:* numbers on screen match the `spend` and `limits` tables for the same period, and Phase 1's stopgap `forge usage` command is removed.

- [ ] **3. Phone view and notifications**
  A responsive layout installable as a home-screen app over the tailnet's HTTPS. Web Push notifications when something lands in Needs you.
  *Done when:* an approval from the phone reaches the server, and a notification arrives within a minute of a new decision.

- [ ] **4. GitHub App broker**
  Create the Forge GitHub App. Its private key lives only on the server. Each push and PR uses an installation token scoped to that project's repos, minted when needed. Forge can create a new repo from a template with branch protection on, for projects that come from ideas.
  *Done when:* the personal token is removed from the server and everything still works, including creating a test repo.
  *Moved:* installation tokens per repo came early, in Phase 2 task 9 (`token_source: github-app`). Left here: creating repos from a template, and making the App the only option on the server.

- [ ] **5. Server hardening**
  Run as a dedicated user with systemd's sandboxing options, back up `state.db` daily (keep the last 14), and give each sandbox CPU and memory caps that leave room for the other services on validator.
  *Done when:* backups appear daily and restore cleanly in a test.

- [ ] **6. Staging and updates**
  A staging instance on validator with its own port, data folder and test project. `forge update`, first built in Phase 2 task 14, now installs only releases tagged `stable`: it drains running work (up to 30 minutes), backs up `state.db`, installs beside the old binary, health-checks (app up, a sandbox starts, GitHub and the model reachable), and rolls back on its own if the check fails. Releases that change policy, credential or sandbox code are never promoted automatically.
  *Done when:* an upgrade succeeds, and a release with a forced health-check failure rolls itself back.

- [ ] **7. App tests**
  Browser tests in CI for approve, send back, stop a run and replace a key, plus a macOS local-mode integration run nightly.
  *Done when:* both run in CI and a broken button fails the build.

- [ ] **8. Model-key handling** (moved from Phase 2, task 5)
  Needed before the main project runs on an API key. First check whether Docker Sandboxes' own secret handling (`sbx secret set anthropic`) keeps the key out of the sandbox while Claude Code streams normally. If it does, use it. If not, build a relay on the host: the sandbox gets `ANTHROPIC_BASE_URL` pointing at it, and the relay adds the key, passes streaming responses through untouched, counts tokens, and refuses requests once the run's spend cap is reached. Projects on the owner's subscription keep the Phase 1 arrangement, where the agent can read the subscription token (accepted 2026-12-03). Record the decision in `docs/sbx-notes.md`.
  *Done when:* a security test proves an API key isn't in the sandbox's environment or files, Claude Code streams normally, and a run is cut off at its spend cap.
