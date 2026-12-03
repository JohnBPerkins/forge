# Phase 4: app and server

> Draft. Revise it at the start of Phase 4. Before starting, add the mockup screenshots and design rules to `docs/design/`.

**Goal:** the owner runs everything from the app on the Mac or the phone, the server uses the GitHub App instead of a personal token, and updates install themselves safely.

**Done when:** The main project runs on Forge alongside the old pipeline, reviewed and approved from the app.

## Scope

In: the HTTP server with separate admin and agent APIs, the embedded web app (main window, settings, usage, phone view), push notifications, the GitHub App broker and repo creation, server hardening, the staging instance and update flow, app tests.

Out: turning off the old pipeline (Phase 5).

## Tasks

- [ ] **1. HTTP server and API split**
  Two listeners: the admin API on localhost, served to the tailnet with `tailscale serve`, which identifies the owner; and the agent API on its own socket, reachable only from sandboxes. Neither can call the other's routes. Loosening a limit or permission requires signing in again.
  *Done when:* a security test proves the admin API is unreachable from a sandbox, and admin requests without a Tailscale identity are refused.

- [ ] **2. Web app scaffold**
  A small front end built at release time and embedded in the binary, served by `forge up` on the admin listener. Live updates over server-sent events. Choose the framework in this task and record why; keep the bundle small.
  *Done when:* `forge up` serves the app from the compiled binary with no files beside it.

- [ ] **3. Main window**
  Per `docs/design/`: a sidebar with Needs you, Running, Queued and projects; a list in the middle; the selected item on the right. Decisions get Approve, Send back and Reject plus a note for the next agent. Running items show the live log and their limits. Projects show their rules; edits become a reviewed commit to the control repo (a PR on the server, a confirmed diff in local mode). A quick-entry box adds ideas.
  *Done when:* every action in the mockups works against a real Forge instance.

- [ ] **4. Settings window**
  General (sandbox count, stop all agents), Keys (write-only: show the last four characters and replace in place), Access. Keys are stored in a file readable only by Forge's user, or the Keychain on a Mac.
  *Done when:* a key can be replaced but never read back through the API.

- [ ] **5. Usage screen**
  Totals for today, the week and the month; charts over time; breakdowns by project, stage and model; the most expensive tickets; limit gauges with reset countdowns from the `limits` table; API-equivalent cost beside the plan price the owner enters, with a break-even line. Update the pricing table with its date.
  *Done when:* numbers on screen match `forge usage` for the same period.

- [ ] **6. Phone view and notifications**
  A responsive layout installable as a home-screen app over the tailnet's HTTPS. Web Push notifications when something lands in Needs you.
  *Done when:* an approval from the phone reaches the server, and a notification arrives within a minute of a new decision.

- [ ] **7. GitHub App broker**
  Create the Forge GitHub App. Its private key lives only on the server. Each push and PR uses an installation token scoped to that project's repos, minted when needed. Forge can create a new repo from a template with branch protection on, for projects that come from ideas.
  *Done when:* the personal token is removed from the server and everything still works, including creating a test repo.

- [ ] **8. Server hardening**
  Run as a dedicated user with systemd's sandboxing options, back up `state.db` daily (keep the last 14), and give each sandbox CPU and memory caps that leave room for the other services on validator.
  *Done when:* backups appear daily and restore cleanly in a test.

- [ ] **9. Staging and updates**
  A staging instance on validator with its own port, data folder and test project. `forge update`, first built in Phase 2 task 11, now installs only releases tagged `stable`: it drains running work (up to 30 minutes), backs up `state.db`, installs beside the old binary, health-checks (app up, a sandbox starts, GitHub and the model reachable), and rolls back on its own if the check fails. Releases that change policy, credential or sandbox code are never promoted automatically.
  *Done when:* an upgrade succeeds, and a release with a forced health-check failure rolls itself back.

- [ ] **10. App tests**
  Browser tests in CI for approve, send back, stop a run and replace a key, plus a macOS local-mode integration run nightly.
  *Done when:* both run in CI and a broken button fails the build.
