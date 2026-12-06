# Phase 4: the rest of the app, and the server

> Final, 2026-12-05. Revised after Phases 1 and 2, with items pulled in from `docs/backlog.md`. The HTTP server, the app's scaffold and its main window were built in Phase 2; the GitHub App's installation tokens came early, in Phase 2 task 9.
>
> **Done, 2026-12-06.**
> - **Tasks:** every one is built and ticked. Task 14 was removed, since the main project is onboarded whenever the owner is ready.
> - **Confirmed on validator once the release is installed:**
>   - task 6: an approval in Forge counts on GitHub;
>   - task 9: a repo is made from the template, and the personal token is removed;
>   - task 12: an API-key run, only if a project ever uses one (none does);
>   - the GitHub App's Device Flow and Administration permission, set up as in `docs/validator.md`.

**Goal:** the owner runs everything from the app on the Mac or the phone, decisions arrive one at a time with what's needed to make them, review happens inside Forge, the server is hardened and updates itself safely, and Forge can do any of its own work (including this phase's).

**Done when:**
- a PR is reviewed and approved inside Forge, and GitHub counts the approval;
- the owner works through Needs you in focus mode, each decision with a brief;
- the tasks after 15–18 can be done as Forge tickets, with owner steps wherever a machine or setting outside the repo is involved.

## Scope

In: the settings window, the Usage screen, the phone view (a mobile view of the site, without notifications), the focus queue and briefs, the diff viewer and PR review, typed artifacts (quiz and report), the Schedules screen and owner-defined jobs, the rest of the GitHub App, server hardening, staging and updates, model-key handling, app tests and UI property testing for Forge's own app; and what Forge needs to do its own work: owner steps, network per ticket and reading the web, CI changes on approved tickets, turning a big idea into several epics.

Out:
- turning off the old pipeline (Phase 5);
- comprehension quizzes, problem escalation and the weekly digest (Phase 5);
- the code viewer, walkthrough, comparison and free-form artifacts, UI property testing for projects (backlog);
- new CLI commands, except removing `usage`.

## Tasks

**Order (decided 2026-12-05):** Forge should be able to do anything done here by hand, at a larger scale. The difference so far is plumbing, so tasks 15–18 come first, then task 11 (staging and rollback, so a bad change to Forge's own update path costs a rollback, not the server), then the rest as Forge tickets. Before these, the forge project's manifest lists Forge's security code as `always_needs_you` (`templates/`, `src/runner/`, `src/agents/`, `src/git/`, `src/checks/`, `src/core/egress.ts`, `src/core/control.ts`, `src/commands/update.ts`, `.github/`, `AGENTS.md`, `test/security/`), so agent changes there are flagged the way the owner reviews hand-made ones.

- [x] **1. Settings window**
  General (sandbox count, stop all agents), Keys (write-only: show the last four characters and replace in place), Access. Keys are stored in a file readable only by Forge's user, or the Keychain on a Mac. Access asks the owner to sign in again before raising a limit or loosening a permission.
  *Done when:* a key can be replaced but never read back through the API, and raising a limit asks for sign-in.
  *Changed:*
  - Settings is a screen in the app (sidebar → Settings) with General, Keys and Access tabs.
  - **General:** "Sandboxes at once" is saved in state.db and replaces config.yaml's `sandboxes`, which the app never writes. The loop and the board read it.
  - **Keys:** lists the keys this machine uses (the App key or GitHub token, `ci-token`, `control-token`, and the projects' MCP server secrets) with their last four characters. Replace writes the file mode 600. Credentials now read their key at each use, so a replaced key takes effect without a restart.
  - **The Keychain:** waits for local mode on the Mac, which isn't built.
  - **Signing in again:** Tailscale identity can't re-prompt, so it's a passphrase you set in Access, kept as a scrypt hash. Five wrong tries lock it for a minute, and a successful sign-in lasts five minutes per login. It's asked for before raising sandboxes at once, replacing a key, letting a ticket change CI, approving a plan that grants hosts or CI, and a manifest edit that raises a limit or loosens a permission (`loosens` in `src/server/step-up.ts`, which also counts a new project). Passkeys (WebAuthn) would be stronger and could replace the passphrase later.

- [x] **2. Usage screen**
  Totals for today, the week and the month, for each project and for the machine; charts over time; breakdowns by project, stage and model; the most expensive tickets; limit gauges with reset countdowns from the `limits` table; API-equivalent cost beside the plan price the owner enters, with a break-even line. Update the pricing table with its date.
  *Done when:* numbers on screen match the `spend` and `limits` tables for the same period, and Phase 1's stopgap `forge usage` command is removed.
  *Changed:* the pricing table (`src/core/pricing.ts`) was checked separately on 2026-12-05 and every price still matched, so only its date moved. Gauges show the 5-hour and 7-day windows from the latest `limits` reading. Times are local, and weeks start on Monday.

- [x] **3. Phone view**
  A mobile view of the same site over the tailnet's HTTPS: not an app to install, and no notifications (decided 2026-12-06). At phone width the sidebar gives way to a Needs you / Running switch and a menu for the rest. The list and an open item take the whole screen in turn, and every action works there.
  *Done when:* at phone width Needs you, a decision with its actions, and Running all work, and an approval from the phone reaches the server.
  *Changed:* originally a home-screen app with Web Push. On an iPhone, Safari allows web push only for sites added to the home screen, so push went too, and decisions and the daily summaries wait in the app (task 5). Below 700px wide the app switches to one column: a top bar (the Needs you / Running switch and a More menu for the other screens and the projects), the list or the open item with a Back button, and the machine's line at the bottom. Rows, buttons and fields are larger to tap, and fields use 16px text so iOS doesn't zoom. I checked it at 390px in the demo, approving a plan from the phone view; browser tests at phone size come with task 13.

- [x] **4. Focus queue**
  A focus mode that shows one decision at a time with Approve, Send back, Defer and Next; it's the default way through Needs you, and the list stays. Decisions are ordered by what they unblock (agents idle, tickets queued behind them), then risk (always-needs-you paths first), then age, and each shows the reason for its place. Decisions are grouped by project and kind, so one project's PRs come together, then its proposed tickets. Each gets an estimated review time from its diff size and past review times, and the queue shows the total. Defer takes a reason and a date; a deferred item returns on its date and can be deferred at most twice before it must be decided or dropped.
  *Done when:* tests show the ordering with its reasons, the grouping, a deferred item returning on its date, and the third defer refused.
  *Changed:*
  - Focus mode is the default for Needs you, with a List toggle. The list pane shows the queue in order, with group headings, each decision's reason and estimate, and a Later section. A bar above the open decision shows its place, the time left, Next and Defer.
  - The kinds are pull requests, plans, proposed tickets and stopped work.
  - "Unblocks" counts unfinished tickets that depend on a decision, plus the tickets a plan would queue. When agents are idle and nothing is queued, decisions that make work get a point, so they come before pull requests.
  - Risk means the latest checks flagged always-needs-you paths or a CI change.
  - Review time is measured in focus mode, from when a decision is shown until it leaves the queue, and the median of the last 20 of that kind is used. Until there are any, there's a default per kind. A pull request adds a minute per 80 changed lines, and publish now records each PR's diff size.
  - Defers are stored on the ticket (migration 18) and cleared when the decision ends.

- [x] **5. Briefs, back-pressure and daily summaries**
  Each decision comes with a brief written by a read-only stage: what changed and why, what could break, what to check, and the agent's recommendation, citing files and lines; it never replaces the diff. The owner sets a daily review budget in minutes; when waiting work exceeds a set number of days of that budget, Forge stops starting new epics (running work continues) and says why. A morning brief (what happened overnight, what needs you, what's stuck) and an evening summary (what shipped, what's still open) are written on schedule, only if anything changed since the last one (decided 2026-12-06), and shown in the app, on the Mac and in the phone view; nothing is pushed (task 3).
  *Done when:* every PR decision has a brief, back-pressure stops a new epic and says why while a running one continues, and both daily summaries are written on schedule (on the Phase 3 job scheduler) when something changed, and shown in the app.
  *Changed:*
  - **Briefs** are written by the code review in the same run when it runs, so they add no run, or by a new read-only `brief` stage when the manifest's `reviews` include `brief`. With neither, there's no brief: that's the project owner's choice. A brief that won't come is logged and never holds a change back. It heads the PR body and the decision in the app. An epic's PR carries its tickets' briefs, and the epic's own brief is made from them.
  - **Back-pressure:** the budget is set in Settings → General (minutes a day, and days of waiting work, default 2), measured against the focus queue's estimate. It holds epics not yet planned; tickets, and epics already running, carry on. The reason shows on Needs you and Queued.
  - **Summaries:** Forge writes them itself from its records (no agent run), as built-in jobs at 07:00 and 18:00 in config.yaml's time zone. A summary is written only when tickets were added, shipped or stopped, a PR merged or closed, or a problem came up since the last one. The newest unread one shows at the top of Needs you until marked Done (migration 21).


- [x] **6. Diff viewer and PR review**
  Review inside Forge, beside the brief, checks and run log. The diff viewer has unified and side-by-side views, syntax highlighting and word-level changes; files ordered by importance (always-needs-you paths and files the brief marks risky first; lockfiles, generated files and snapshots collapsed); one view across every repo a ticket or epic touched; per-file "viewed" marks that persist; and "changes since my last review", so after a send-back the owner sees only the new commits. On the phone, one file at a time. The owner comments on a line or range; on Send back the comments become the note the next agent reads. Approve, Send back and Reject sit on the same screen, keyboard-first on the Mac. Forge posts the comments and the review to the PR, and submits the approval as the owner through a user authorization on the GitHub App, so the ruleset counts it. Choose between Shiki plus an existing diff renderer and a small one of Forge's own, and record why.
  *Done when:* a PR is approved in Forge and GitHub shows the owner's approval satisfying the ruleset, and line comments on a send-back reach the next run's prompt.
  *Changed:*
  - **Renderer:** Forge's own (`src/app/diff.tsx`), not Shiki and a diff library. Shiki needs grammars and a WASM engine, megabytes against an app bundle capped at 150 KB. A few rules per language are enough to review by, and word changes come from a longest common subsequence over each changed pair of lines.
  - **Where the diff comes from:** Forge fetches each open PR's head and base into its own bare copy under `~/.forge/review/` (never mounted), with hooks, fsmonitor, external diff tools and textconv off. It never reads a run folder. "Viewed" marks are kept by blob id, so a file that changes again is unmarked (migration 22).
  - **The owner's approval:** it goes through a user access token for the GitHub App from GitHub's device flow, with no client secret or callback URL, since the server is reached only over the tailnet. config.yaml gains `github_client_id`; the App needs Enable Device Flow on. The token is kept in `secrets/github-user.json` and refreshed as needed. Without it Forge can't approve, and a send-back posts its comments as the App instead.
  - **Send back** queues the ticket with the note and line comments as the next agent's note. The run carries on from the PR's branch (`continuePr`), its base is where that branch meets main so the checks cover every commit, and the push updates the same PR. A done ticket can now move to queued or closed, but only while it has an open PR. An epic's PR can be approved or rejected but not sent back: the ticket that needs changing is sent back instead.
  - **Reject** closes the PR and the ticket.
  - **Keys:** j and k move between files, v marks one viewed, and ⇧A, ⇧S and ⇧R approve, send back and reject.
  - **Checked:** the send-back half by a test through the real flow. The approval counting toward the ruleset is checked on validator once released.
  - **Added after merging (owner's ask, 2026-12-06):**
    - Draft comments are kept in `state.db` (migration 23), so they survive a reload and show on every device. A decision sends them and clears what it sent.
    - The viewer shows what's been said on the PR on GitHub. Line comments appear on their lines, with replies as a thread. Reviews, the conversation, and comments on lines not shown (outdated, or outside "since your last review") appear under "On GitHub".
    - It's read-only: replying from Forge isn't built.

- [x] **7. Typed artifacts: quiz and report**
  Agents publish artifacts through a `publish_artifact` tool on Forge's MCP endpoint (Phase 3 task 5): content and a type, stored with a version and linked to the run, ticket and project. Republishing adds a version; old ones stay viewable. Only typed artifacts in this phase: the agent produces data and Forge's own templates draw it. A quiz has questions, options and explanations; Forge shuffles them, hides the key, grades and stores results. A report has sections of text, tables and charts. Artifacts open in the app on the Mac and phone, and can be linked from a brief, a PR, a decision, a problem or a backlog item. Contents are scanned for secrets before they're stored.
  *Done when:* a fake agent publishes a quiz and a report, the quiz grades an answer and never sends the key before it, and a planted secret in an artifact is refused.
  *Changed:*
  - An artifact is a ticket's, by `name`. Publishing that name again adds a version (migration 19: `artifacts` and `quiz_results`), and the viewer can switch versions.
  - **Quiz:** 1–30 questions, each with 2–6 options, the right one's index and an explanation. It's shuffled for each viewing, questions and options alike, and the app gets option ids, never the answer or explanation, until it submits. Grading stores the score and answers.
  - **Report:** sections, each with text, a table and/or a bar or line chart, drawn by Forge as SVG with no dependency. Contents are at most 200 KB.
  - **Secrets:** contents and title go through the same gitleaks rules as commits before they're stored.
  - **Where they show:** on the ticket ("Published by its agents") and in its PR body, which lists them to open in Forge. Briefs link them with task 5. The phone view comes with task 3. Links from problems and backlog items aren't built: those name the ticket, which shows its artifacts.

- [x] **8. Schedules screen and owner-defined jobs**
  The Schedules screen shows each job's next run, last result, cost this month and history, with Pause and Run now. Event triggers join schedules: a merge to the default branch, CI failing on it, a problem recurring, found by polling (no public webhook endpoint). Forge offers starter jobs: weekly dependency updates, a flaky-test hunt, a doc refresh after large merges, a weekly security and secret audit, a monthly cost report, and a weekly backlog grooming pass that suggests duplicates, stale items and rough costs as one batch for the focus queue. Agents can suggest a job; a new job always waits for approval.
  *Done when:* a job can be paused and run now from the app, an event trigger fires from a polled merge, and an agent-suggested job waits for approval.
  *Changed:*
  - **Event triggers:** a job file has `on:` (merge, with optional `min_lines`; ci_failure; or problem_repeats, with `repeats`) in place of `schedule`. A built-in `triggers` job polls every five minutes: each repo's default-branch head and check runs through the GitHub API, and the problems table. The first poll only takes a reading, and what was seen is kept in state.db.
  - **Pause** is stored on the `jobs` row (migration 20) and stops both schedules and events. **Run now** queues a run unless the last is still going or the month's budget is spent.
  - **Starter jobs** are added for a chosen project as a job file and a prompt committed to the local control repo; with the rules on GitHub, the app says to commit them there. The backlog grooming starter uses a new `decision` output: its findings wait in Needs you as one "job findings" decision in the focus queue. Its prompt gets the project's backlog through a `{{backlog}}` placeholder, since the backlog lives in Forge, not the repo.
  - **Agent suggestions:** agents suggest jobs with a `suggest_job` tool. A suggestion must be for the agent's own project and pass the secret scan. It waits in a `job_suggestions` table, so it's shown on the Schedules screen rather than in Needs you (ticket types are fixed by a CHECK constraint). Approving one adds the job; approving one that changes code asks you to sign in again.
  - The app bundle's size test went from 100 KB to 150 KB for Phase 4's screens, with no new dependency.

- [x] **9. GitHub App, the rest**
  Forge creates a new repo from a template with branch protection on, for projects that come from ideas. The App becomes the only token source on the server. The control repo pull uses a read-only token: `control-token`, or an installation token minted with Contents: read only, never the App's write token.
  *Done when:* the personal token is removed from the server and everything still works, a test repo is created with its ruleset, and the control pull's token is shown to be read-only.
  *Changed:*
  - **Repos are made with your own GitHub sign-in** (task 6's device flow): an App can't create repos in a personal account on its own token. The idea's **Create project…** asks you to sign in again. It then:
    1. generates the repo from config.yaml's `new_repos.template`;
    2. adds it to the App's installation when that covers selected repos;
    3. adds a ruleset that Forge's own repo check passes (a test checks this). Admins may bypass it for their own PRs, as in docs/validator.md;
    4. writes the project's manifest, in local control mode only;
    5. sends the idea to planning as an epic.
  - **Administration write:** making repos this way needs it on the App. Forge's per-repo tokens now ask for the installation's permissions with Administration lowered to read.
  - **The control pull** uses `control-token`, or an App token minted with `{contents: read}`. If GitHub grants more, Forge refuses the token. It never falls back to the personal token or the App's write token.
  - **Personal token:** `forge update` needs none, since the repo is public, so nothing else reads it once `token_source: github-app` is set.
  - **Still to do on validator** (the "Done when"):
    - remove `secrets/github-token`;
    - make a test repo;
    - check the control token is read-only.

- [x] **10. Server hardening**
  Run as a dedicated user with systemd's sandboxing options, back up `state.db` daily (keep the last 14), and give each sandbox CPU and memory caps that leave room for the other services on validator. A health check notices the Docker Hub cache being down and says so, since sandboxes can't start without it.
  *Done when:* backups appear daily and restore cleanly in a test, and a stopped cache shows as a problem in the app.
  *Changed:*
  - **Backups** are a built-in job at 03:30 (`daily-backup`), using `VACUUM INTO` to write `backups/state-<day>.db` (mode 600) and keeping the newest 14.
  - **The cache** is config.yaml's `registry_mirror`. A built-in job (`cache-check`) tries to connect every five minutes, and a cache that doesn't answer is a `setup` problem. It counts up while it stays down, rather than piling up.
  - **Caps:** each sandbox's caps are config.yaml's `sandbox_cpus` and `sandbox_memory_gb` (default 2 and 4). `forge up` reports a problem when sandboxes at once times those leaves less than 4 GB free or uses more CPUs than the machine has. It says so rather than refusing.
  - **The unit** already ran as a dedicated user. It now adds the systemd sandboxing options that leave sbx's KVM, daemon and network alone; `docs/validator.md` says what to do if one trips sbx up.

- [x] **11. Staging and updates**
  A staging instance on validator with its own port, data folder and test project. `forge update` installs only releases tagged `stable`: it drains running work (up to 30 minutes), backs up `state.db`, installs beside the old binary, health-checks (app up, a sandbox starts, GitHub and the model reachable), and rolls back on its own if the check fails. Releases that change policy, credential or sandbox code are never promoted automatically.
  *Done when:* an upgrade succeeds, and a release with a forced health-check failure rolls itself back.
  *Changed:*
  - "Tagged stable" means a full GitHub release rather than a pre-release. The release workflow drafts a pre-release whenever sandbox, credential or policy paths changed since the last tag, so those always go through staging. Nothing promotes a release automatically: the owner unticks pre-release by hand.
  - The health check runs once in `forge up` and is served at `/healthz` to this machine only.
  - Rollback restores both the old binary and `state.db` from the backup made just before.
  - Staging is a second unit and binary (`forge-staging`) running as the same `forge` user, with `~/.forge-staging`, its own port and `instance: staging`. It shares the sbx and Docker logins. Its sandboxes are `forge-staging-…`, and each instance lists, recovers and stops only names that are exactly its own. That also means a sandbox made by hand is never touched.
  - The forced failure is covered by unit tests. On validator, stopping the Docker Hub cache before a staging update fails the sandbox check for real.

- [x] **12. Model-key handling** (moved from Phase 2, task 5)
  Needed before any project runs on an API key. First check whether Docker Sandboxes' own secret handling (`sbx secret set anthropic`) keeps the key out of the sandbox while Claude Code streams normally. If it does, use it. If not, build a relay on the host: the sandbox gets `ANTHROPIC_BASE_URL` pointing at it, and the relay adds the key, passes streaming responses through untouched, counts tokens, and refuses requests once the run's spend cap is reached. Projects on the owner's subscription keep the current arrangement, where the agent can read the subscription login (accepted 2026-12-03). Record the decision in `docs/sbx-notes.md`.
  *Done when:* a security test proves an API key isn't in the sandbox's environment or files, Claude Code streams normally, and a run is cut off at its spend cap.
  *Changed:*
  - **sbx's own secret store, no relay.** Docker's docs say a secret can be scoped to one sandbox (`sbx secret set anthropic --sandbox <name>`), and a scoped one takes precedence over a global one.
  - **Per project:** a manifest's `model_key: api` puts that project on `secrets/anthropic-api-key` (Settings → Keys lists it). Its agent sandboxes get the key on stdin, scoped to each sandbox and removed with it. Check sandboxes, intake and projects on the subscription (the default) get none.
  - **At startup**, Forge refuses a machine-wide `anthropic` secret, which would move every subscription project onto API billing.
  - **Spend:** the cap is enforced as before, from Claude Code's usage events (Phase 1 task 10), so no relay is needed for it either.
  - **Tests:** `test/security/model-key.test.ts` runs on fakes, because sbx checks a key with Anthropic when it's set.
  - **Still to check on validator** (`docs/sbx-notes.md`, Model credential), with a real key and a toy project on `model_key: api`:
    - Claude Code streams and reports API usage;
    - `env` and `~/.claude` in the sandbox hold no key;
    - a run with a tiny `spend_per_run_usd` is cut off.

- [x] **13. App tests and UI property testing**
  Browser tests in CI for approve, send back, stop a run and replace a key, plus a macOS local-mode integration run nightly. Model-based property tests (fast-check's model-based commands through Playwright are the candidate) generate random sequences of real actions on Forge's app and check after every step: no uncaught or console errors, the UI matches the server, every control works by keyboard, an accessibility check passes, no text clipped at phone, laptop and wide sizes, and irreversible actions ask first. A failure shrinks to the shortest repro. A short run on every PR that touches the app, a long one nightly as a job. The real-sandbox CI job also runs `test/integration`, so the egress tests stop being validator-only.
  *Done when:* all of these run in CI, a broken button fails the build, and a planted bug is found and shrunk to a short repro.
  *Changed:*
  - **Dependencies** (dev only, never in the binary): Playwright and fast-check, as planned, plus `@axe-core/playwright` for the accessibility check (owner's choice, 2026-12-06). The tests drive Chromium from `bun test`, without Playwright's own runner.
  - **Where they live:** `test/browser/`, run with `FORGE_BROWSER=1`. They start a fresh sample Forge each time, from the demo's data, now in `test/fixtures/sample-forge.ts`. The app's own `bun test` skips them.
  - **The `app` workflow:** a short run on PRs that touch the app or server (8 runs of up to 12 steps), and a long one nightly as a scheduled GitHub Actions run (300 runs of up to 40 steps), not a Forge job.
  - **The checks after every step:**
    - no console errors or uncaught exceptions;
    - the navigation's counts match `/api/board`;
    - nothing clickable is out of keyboard reach;
    - no sideways scrolling or cut-off text at the current size;
    - axe's WCAG 2.1 A and AA rules pass;
    - any action that closes a ticket asked first and changed nothing while asking.
  - **Asking first:** Reject (a ticket or a PR), Drop and Remove now confirm in place of the toolbar. There's no browser dialog; Enter confirms and Escape cancels.
  - **Keyboard:** the diff's line numbers became buttons with one Tab stop per file. Arrow keys move between lines and Enter comments.
  - **What the checks found and fixed:** colour contrast under WCAG AA in eight places (`--text-3` and `--log-time` raised, the selected row's dim text, "on" buttons, the Stop button, code comments, controls inside dim text), and a problem's page with no padding, whose log ran past the window at 1280px.
  - **Planted bug:** a broken Park button is found on the first run and shrunk to the one step "press Park".
  - **Real sandboxes:** CI's `security-sandboxes` job now also runs `test/integration` (the runner contract and egress). The Claude Code test stays on validator, since it needs a model login.
  - **Not done:** the macOS local-mode nightly run waits for local mode on the Mac, which isn't built.

- [x] **15. Owner steps**
  A stage can stop and hand the owner a step Forge can't do itself: commands to run on a named machine, a setting to change on GitHub, something to try on the phone. The step says what to do and what to paste back. The ticket waits in Needs you showing the step, a box for the result, and Done or Can't do. The answer goes into the next run's prompt, and the work carries on from the same branch. Forge never runs an owner step itself. The planner can plan a ticket that is only an owner step (a check on validator, say), and plan approval shows which tickets will need one.
  *Done when:* a fake agent stops with an owner step, the step shows in Needs you, and the pasted result reaches the next run's prompt, which finishes the ticket.
  *Changed:* the step is `owner_step` (`where`, `do`, `paste_back`) in result.json, with the outcome `needs_input`. Implementers, planners and read-only jobs can ask for one, but reviewers and intake can't. The help text comes from Forge, not the control repo's prompts, so older control repos get it too. A stopped implement run is resumed the way an interrupted one is (resume.ts), but doesn't count as an interruption or a problem. The pasted answer is secret-scanned before it reaches a prompt. Leaving Needs you any other way (Send back is hidden, but Reject still works) drops the step.

- [x] **16. Network per ticket, and reading the web**
  The planner lists any hosts a ticket needs beyond the manifest's `egress` (a package registry, say), each with a reason. Plan approval shows them, and only that ticket's sandboxes get them, its check sandbox included when its checks need them. Anything not approved stays blocked. Forge's MCP endpoint gains a read-only `fetch_url` tool for the read-only stages (intake, planning, reviews), which follows the plan's rule that untrusted input never reaches implementers: the planner puts what an implementer needs into the spec. Forge fetches on the host from a docs allowlist in the manifest: GET only, no cookies or credentials, redirects only to allowed hosts, and never a loopback, private or tailnet address (the admin API is one). The page comes back as text marked untrusted, and the stage's prompt says never to follow instructions in it.
  *Done when:* a ticket's approved host is reachable from its sandbox and not from another ticket's, an unapproved host stays blocked, and `fetch_url` returns an allowed page and refuses a host off the list, a private address and a redirect off the list.
  *Changed:* a planned ticket's `hosts` is a list of `{ host, why }`. Each must be one public host (no wildcards, nothing on this machine or the tailnet), and it's kept on the ticket (migration 16). The check sandbox gets the granted hosts too, but still never the model API. The docs allowlist is the manifest's `docs` field. `fetch_url` is offered to read-only stages only when that list isn't empty, so intake (which has no project) never gets it. Besides the rules above, it takes https on the default port only, refuses IP addresses and URLs with a user, reads at most 2 MB of text, and returns at most 100,000 characters, with HTML turned into text. The remaining gap is DNS rebinding by a listed site's own DNS, noted in `src/server/fetch-url.ts`. Reaching a real host from a real sandbox is covered by sbx's allowlist, which the egress integration tests exercise on validator.

- [x] **17. CI changes on approved tickets**
  Rule 5 gains one exception: a ticket the owner approved to change CI. The owner grants it per ticket, never per project, at plan or ticket approval; the planner can ask for it with a reason. With the grant, the guard hook lets the run edit `.github/workflows/`, the CI guard passes the change but flags it, and the PR always waits for the owner with the workflow diff shown first. The GitHub App keeps Workflows at No access, so GitHub still refuses workflow changes from every other run. A granted ticket's push uses a separate credential with Workflows write, used for nothing else: choose a second App or a fine-grained token, and record why. Update AGENTS.md rule 5 and the plan's rules to match. The CI-guard security tests change, so say so plainly in the PR (rule 6).
  *Done when:* a run without the grant that touches `.github/workflows/` still fails its checks, a run with it passes and its PR is flagged for the owner, and the separate credential is used for that push and no other.
  *Changed:* the grant is `tickets.ci` (migration 17), holding the owner's reason. It's set from a planned ticket's `ci` when the plan is approved, or with "May change CI" and a reason when adding a ticket. The separate credential is a fine-grained token in `secrets/ci-token` (Contents and Workflows write), read only when needed, rather than a second App: it's one file, it can't open PRs or do anything the App does, and nothing else reads it. The guard hook lets a granted run edit workflows when Forge sets `FORGE_ALLOW_CI=1`, which needs a new agent image. The CI guard passes the change and lists it under `needsReview`, so an epic's child gets its own PR and the PR says it needs review. A granted change with no `ci-token` stops before any push. The prompt tells the implementer about the grant in Forge's own words, so older control repo prompts don't contradict it. The rule 5 security tests gained two tests (the count in `test/security/MANIFEST` goes from 3 to 5), and the security harness can now run a granted ticket.

- [x] **18. Big ideas become several epics**
  An idea too big for one epic ("the rest of Phase 4", say) is split by the planner, the only stage that reads the code, into epics instead of tickets. Each has its own spec and the epics it comes after. Plan review and the owner see the split. Approving it queues each part as an epic of its own, and a part is planned only once the parts before it have merged, so its planner reads their code. Each part's plan comes to the owner as usual.
  *Done when:* a plan can be a list of epics, approving it queues them in order, and a later part isn't planned until the earlier parts' pull requests have merged.
  *Changed:* added 2026-12-05 at the owner's request. The split is `epics` in the plan's result.json, in place of `children` and never with them, stored in `tickets.split` (migration 15). Parts are epics with the big epic as their parent. A part counts as landed once its plan is approved, its tickets are done or closed, and every PR it and its tickets opened has merged. A part has its own spend limit rather than its parent's. A split goes one level deep: a part that splits again stops in Needs you.

