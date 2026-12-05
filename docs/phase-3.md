# Phase 3: loops and gates

> Final, 2026-12-05. Revised after Phases 1 and 2, with items pulled in from `docs/backlog.md` (see "What Phases 1 and 2 changed" at the end).

**Goal:** a one-sentence idea becomes an approved epic, its child tickets run on their own, and the owner is asked only for the epic and the final PR, plus anything on an always-needs-you path. Ideas that aren't for now wait in a backlog, recurring problems are recorded instead of forgotten, and a project's architecture rules are checked on every run.

**Done when:**
- a real idea ships as merged work with only two approvals from the owner: the epic and the PR;
- the nightly sweep runs as the first job on Forge's scheduler;
- a failure that happens twice shows up as one problem with two occurrences.

## Scope

In: stages and models per stage, the idea inbox and intake, the backlog in Forge, epics, the agent API and MCP gateway, review stages, the work scheduler, epic branches, model step-up, resumable runs, the job scheduler and nightly sweeps, automatic problem capture, architecture rules as checks.

Out:
- the settings window, Usage screen, phone view, focus queue, diff viewer and artifacts (Phase 4);
- the Schedules screen, event triggers and owner-defined jobs (Phase 4);
- problem escalation and the weekly digest (Phase 5);
- file claims, epic notes and the merge-fixing agent, until real collisions show they're needed;
- new CLI commands. Everything here gets app screens and admin API routes (AGENTS.md: the CLI only installs and runs Forge).

## Tasks

- [x] **1. Stages and models per stage**
  Define stages as data: intake, planner, plan reviewer, implementer, code reviewer. Each has a prompt file in the control repo (`prompts/<stage>.md`), a model from the manifest's `agents` (`planner`, `implementer`, `reviewer`), read-only or read-write access, and its own `result.json` shape: a spec, a plan with child tickets, a review verdict, an implementation summary. Bump the result schema to version 2 and keep reading version 1. The control repo check validates every stage prompt, not only `implement.md`. Forge discards anything a read-only stage commits.
  *Done when:* each stage runs with `FakeAgent`, each uses the model its manifest names, and read-only stages provably can't commit.
  *Changed:*
  - **Names.** Stages are named as runs already stored them: `intake`, `plan`, `plan_review`, `implement`, `code_review` (`src/core/stages.ts`), with prompts `intake.md`, `plan.md`, `plan-review.md`, `implement.md`, `code-review.md`.
  - **Models.** `agents.planner` and `agents.reviewer` are optional and default to the implementer's model, so existing manifests stay valid; `forge init`'s example names Opus for both.
  - **Prompts.** Only `implement.md` is required in the control repo, as before. Any other stage prompt that's missing falls back to Forge's built-in one (`src/core/templates.ts`), and one that's there must not be empty. `forge init` writes all five.
  - **"Can't commit"** means nothing a read-only stage commits reaches anything: `runStage` (`src/core/flow.ts`) never fetches its branch into Forge's copy of the repo, runs no checks, pushes nothing, and deletes its run folder and that copy when it ends. The sandbox's mount is still writable, since sbx mounts read-write. `test/core/flow.test.ts` ("a read-only stage can't commit") shows a committing reviewer leaving no branch, push, PR or folder behind.
  - **Intake** runs against a ticket for now; task 2 decides how an idea without a project runs.

- [x] **2. Idea inbox and intake**
  The main window's quick-entry box stores an idea, through the admin API. The intake stage reads the list of projects, picks one or proposes a new project, and writes a spec.
  *Done when:* an idea becomes a stored spec tied to a project, or a proposed new project waiting for the owner.
  *Changed:*
  - **Ideas are tickets** with `type: idea` (migration 5) and project `""` until intake picks one, so runs, events, history, Send back and Reject work on them unchanged. The type also allows `epic`, for task 4. Quick entry has "An idea: Forge picks the project" in its project list; `POST /api/ideas` stores one.
  - **Intake runs without a manifest** (`src/core/intake.ts`): an empty run folder, no repos cloned, the projects and their repos listed in the prompt, egress to the model API only. Its model is config.yaml's `intake_agent` (default `claude-code/opus`); its limits are fixed at 15 minutes and $2, under the machine's monthly cap. The loop sends a claimed idea there instead of the implement flow.
  - **Every finished intake waits in Needs you**, with its spec shown: "spec ready for <project>", or "proposes a new project". A project Forge doesn't run is refused. Task 4 makes a spec with a known project go straight to planning instead; Send back reruns intake with the owner's note.
  - **Approving a new project** (creating its manifest and repo) isn't built: the owner adds the project, then sends the idea back.

- [x] **3. Backlog in Forge**
  A backlog per project, plus one for ideas without a project. Items are accepted but not scheduled: they don't run, don't use budget and don't appear in Needs you. The path is inbox → backlog → epic: any idea, proposed ticket or sent-back plan can be parked with one action instead of rejected, and promoting an item sends it to planning with its notes and links. An item holds a title, why it matters, rough size, priority, tags, links to tickets, PRs and problems, and an optional "revisit on" date that brings it back to Needs you. App screens only. Once this works, `docs/backlog.md` is imported as the forge project's backlog and the file is retired.
  *Done when:* an idea can be parked, comes back on its revisit date, and is promoted into a planned epic with its notes carried along.
  *Changed:*
  - **Built after task 4,** whose planner promotion needs.
  - **A backlog item is a ticket in a new `parked` state** (migration 7 rebuilds the table for it and adds `why`, `size`, `tags`, `links`, `revisit_on`; priority is the ticket's existing one). Park works from Needs you, the queue or a failed ticket; Promote, Revisit and Drop are the ways out (`src/core/backlog.ts`). Items without a project (`""`) are the ideas backlog.
  - **Promote** sends an item without a project to intake, and one in a project to planning as an epic, with its spec (or text), "Why it matters" and links in what the planner reads. A parked plan is planned afresh.
  - **Revisit** runs on the loop's poll for now (task 11's scheduler takes it over): on its day, an item goes back to Needs you once.
  - **The app** has a Backlog view (highest priority first), Park on waiting and queued work, Promote and Drop with the item's fields edited in place, and "Park in the backlog" in quick entry. Links can be set through the API (`POST /api/tickets/:id/backlog`) but not yet in the app.
  - **Importing `docs/backlog.md`** is a one-off script, `bun run import-backlog [--project forge]`, run on validator (docs/validator.md). Done on validator on 2026-12-05; the file, the script and its test were then removed.

- [x] **4. Epics**
  The planner turns a spec into an epic of child tickets, each with declared paths, an acceptance test, and dependencies. The main window shows each epic with Approve, Send back and Reject, through the admin API. Approval covers every child inside the epic's scope and limits (`spend_per_epic_usd`, `child_tickets_per_epic`, `ticket_depth`).
  *Done when:* an approved epic queues its children in dependency order, a sent-back epic returns to the planner with the owner's note, and a child that would break the epic's limits waits in Needs you.
  *Changed:*
  - **Built before task 3,** since task 3's "promoted into a planned epic" needs the planner.
  - **An epic is the idea's own row** (`type: epic`, migration 6 adds `parent_id`, `depends_on`, `paths` and `plan`). Intake that places an idea in a project Forge runs turns it into an epic and hands it straight to planning (`running → queued`, a new transition for one stage handing on to the next); the loop runs the planner on a claimed epic (`src/core/epics.ts`). The planner gets the spec, with the idea below it, and the project's repos.
  - **A plan waits in Needs you** with its tickets shown and an Approve button (`POST /api/tickets/:id/approve`). A plan whose paths fall outside the project's repos isn't offered for approval.
  - **Approving** creates the children as tickets in dependency order, with their paths, dependencies and acceptance commands, and marks the epic done (`needs_you → done`, new). Children beyond `child_tickets_per_epic` (default 5) are created in Needs you (`queued → needs_you`, new).
  - **Limits while children run:** a child isn't claimed until what it depends on is done, and once the epic's spend (planning and children) reaches `spend_per_epic_usd` (default $40) a queued child moves to Needs you instead of starting. `ticket_depth` waits for task 5, where proposals create deeper tickets. Overlapping paths are task 7.
  - **Send back** on a waiting plan reruns the planner with the note; Send back now refuses a running ticket explicitly, since `running → queued` is allowed.
  - `test/core/epics.test.ts` ends with an idea going through intake, planning, one approval and implement to a PR, through the real loop.

- [x] **5. Agent API and MCP gateway**
  The agent API gets its own listener, separate from the admin API: reachable only from sandboxes, and neither API can call the other's routes. Forge adds the listener to each sandbox's egress itself, as it does the model API. Forge serves MCP to each sandbox over it: `report` and `propose_ticket` first. Proposals inside the epic's scope and limits become tickets; anything else lands in Needs you. The same endpoint forwards calls to external MCP servers listed in the manifest's `mcp`, adding their credentials on Forge's side and exposing only the tools listed for that stage. Every call is logged.
  *Done when:* tests show proposals inside and outside scope handled correctly, depth and count limits enforced, an unlisted MCP tool refused, and a real sandbox reaching the agent API but not the admin API.
  *Changed:*
  - **How a sandbox reaches it:** the agent API (`src/server/agent.ts`) listens on 127.0.0.1 on a port of its own, picked when `forge up` starts. An agent sandbox's policy allows `localhost:<port>`, which sbx's proxy serves as `host.docker.internal:<port>` inside; nothing else of the host is reachable, and check sandboxes don't get it. `test/security/agent-api.test.ts` checks this in real sandboxes in CI.
  - **A token per run,** valid only while it runs, names the run, ticket and stage, so a sandbox acts only as itself. It isn't a GitHub credential (rule 1).
  - **MCP** is a small JSON-RPC-over-HTTP implementation (`src/server/mcp.ts`, `mcp-upstream.ts`), no new dependency. Claude Code gets it through `--mcp-config` with `--strict-mcp-config`, and may call `mcp__forge`.
  - **Scope** for a proposal (`src/core/proposals.ts`): an approved epic, paths inside its plan's paths and the project's repos, depth up to `ticket_depth` (new, default 2; planned children are depth 1), the epic under `child_tickets_per_epic` and `spend_per_epic_usd`. Outside that, the ticket is still created, waiting in Needs you with the reasons.
  - **External servers** are the manifest's `mcp` map: `url` (https), an optional `secret` file in `secrets/` sent as a Bearer token, and the `stages` and `tools` allowed. They appear to the agent as `<server>__<tool>`.

- [x] **6. Review stages**
  Plan review runs before implementation; a rejected plan goes back to the planner once, then to the owner. Code review runs after checks pass; Forge posts the reviewer's comments on the PR.
  *Done when:* both approve-and-continue and reject-and-return paths are covered by tests.
  *Changed:*
  - **Code review runs before anything is pushed,** not after the PR opens: an approved change is pushed and its PR opened, then the reviewer's comments are posted on it as a commenting review (inline where they name a line, in the review's body otherwise or if GitHub refuses a line). A rejected change goes back to the implementer once with the comments as its note, unpushed; rejected again, it waits for the owner. A review that doesn't finish doesn't hold the change back: the PR says so.
  - **Plan review** runs right after planning; a rejected plan goes back to the planner once, then to the owner, who can still Approve it. The owner's Send back starts the count again (`src/core/reviews.ts`).
  - **The reviewer reads** the plan, or the change's diff from Forge's own copy of the repo (cut at 200,000 characters), at the end of its prompt.
  - **Reviews are a manifest setting,** `reviews: [plan, code]`, both on by default: each is a run on the reviewer's model, so a project can turn either off. Tests turn them off unless they test them.
  - The prompt's note heading is now "Note on the last attempt", since a reviewer can write one too.

- [x] **7. Work scheduler**
  Never run two writers whose declared paths overlap; respect dependencies; per-project `max_agents`; round-robin between projects; work the owner just unblocked goes first. Readers (intake, planning, review) may run alongside writers.
  *Done when:* tests cover each rule, including two overlapping tickets running one after the other.
  *Changed:*
  - **Writers** are tickets the implement flow runs; ideas and epics (intake, planning, their reviews) are readers and aren't held by the writer rules (`src/core/scheduler.ts`).
  - **Everything runs in parallel up to `max_agents`** unless two writers' declared paths overlap. Planners declare paths for every ticket they plan. A ticket the owner added declares none and isn't held: it gets its own PR off the default branch, so a clash shows up there as a merge conflict. No per-repo writer limit (the plan's "one writer per repo by default" was dropped, 2026-12-05).
  - **"Just unblocked"** is when the owner last sent a ticket back, approved its epic or promoted it (`unblocked_at`, migration 9, cleared when it starts). The order is Run next, then those, newest first, then the project that started work least recently, then oldest. The app's queue positions use the same order, though a ticket that has to wait is passed over.
  - Dependencies and the epic's spend limit were already checked at claim time (task 4).

- [x] **8. Epic branches**
  Children branch from `agent/epic-<id>` and merge into it after their checks. A dependent ticket branches from the ticket it depends on. Every few minutes Forge dry-runs a merge of active branches (`git merge-tree`) and records a conflict the moment two collide; each conflict is also a problem (task 12). When all children are in, Forge opens one PR from the epic branch. Every branch stays inside `agent/*` (AGENTS.md rule 3).
  *Done when:* an end-to-end test merges three children into an epic branch, and a planted conflict is detected and recorded before any PR.
  *Changed:*
  - **Rule 3** now allows `agent/epic-<epic-id>` besides `agent/<ticket-id>`; both are built from ids, never taken from an agent, and an epic's branch is never force-pushed. `test/security/rule3-agent-branches.test.ts` gained the cases for it.
  - **When the merge happens:** a child is merged into its epic's branch once its checks and code review pass, in Forge's trusted copy (`src/git/epic-branch.ts`), after a dry run with `git merge-tree`; a conflict is recorded as `epic.conflict` and the child waits in Needs you, nothing written or pushed. The first child to finish creates the branch at the commit it started from. A child pushes no branch of its own and gets no PR; when every child that isn't closed is done, the epic opens one PR per repo from its branch.
  - **No dry runs of work in progress.** The spec's every-few-minutes dry run of active branches would mean running git in agents' own `.git` while they run, which Forge never does (Phase 1's trusted-repo rule). Collisions are found at merge time instead, before any PR. Conflict records become problems in task 12.
  - **Dependent tickets** start from the epic's branch rather than their dependency's branch: a child only starts once what it depends on is done, and done means merged into the epic's branch, so the branch already holds it.
  - **A child's code review** isn't posted anywhere, as it has no PR; it stays in the child's history. Needs git 2.38 or later on the server.
  - **Children that finish together merge one at a time** (a lock per epic branch in Forge's process, added 2026-12-05 once writers run in parallel), so they don't race to push; the one retry stays as a backstop for a change pushed from elsewhere.

- [x] **9. Model step-up**
  After two failed check runs, the next attempt uses the manifest's larger model. Tickets touching always-needs-you paths use it from the start.
  *Done when:* tests show both rules, and the model used is recorded per run.
  *Changed:* "The manifest's larger model" is the planner's (`agents.planner`, Opus by the 2026-12-05 decision); when it's the same as the implementer's there's nothing to step up to. A failed check run is an implement run that ended on a failed check; other failures (no commits, a refused result, a code review's rejection) don't count. "Touching an always-needs-you path" is judged from the ticket's declared paths, so a ticket the owner added without paths doesn't step up for it. Each run's model is in `runs.model` (migration 10), and a step-up is logged with its reason (`src/core/step-up.ts`).

- [x] **10. Resumable runs**
  After a crash or a drain, a run that had committed work resumes from its branch instead of starting over.
  *Done when:* a run killed mid-way resumes and finishes with its earlier commits intact.
  *Changed:*
  - **Interrupted tickets go back to the queue** instead of failing: on a drain (shutdown) and when Forge finds a run left running after a crash (`recover`). Phase 1 failed them. After three interruptions a ticket fails, so one that keeps bringing Forge down can't loop. A run the owner stopped still waits for them, and its next attempt starts afresh.
  - **Resuming** (`src/core/resume.ts`): the interrupted run's folder is kept; the next run collects its agent's commits from it the same way any run's end does (`.git` reset, then fetched into Forge's own copy, with hooks off), starts its working copy from them, and deletes the old folders. Those commits count as the new run's, so every check covers them. Each run's workspace event now records each repo's starting commit, which is what lets a later run rebuild it.
  - Intake and planning runs keep nothing to resume from: an interrupted one goes back to the queue and runs again.

- [x] **11. Job scheduler and nightly sweeps**
  One scheduler for recurring work, so Forge's own schedules and the owner's later jobs share it. A job is a file in the control repo (`jobs/<name>.yaml`): a name, a project, a schedule in the owner's time zone, the stage prompt to run, its access (read-only by default), a budget per run and per month, and where its output goes (a PR through the normal checks, a problem, a backlog item, or only the job's history). Jobs run at lower priority than ticket work and wait for a free sandbox; on a subscription a job can wait for room in the 5-hour window, from the limit readings Forge already stores. If the previous run is still going, the next is skipped, not stacked. A run missed while Forge was down runs once or is skipped, set per job. The nightly sweep is built in as the first job: it retries runs stuck past their time limit, flags tickets waiting on the owner longer than a set number of days, and writes a short summary to the log.
  *Done when:* tests with a fake clock cover firing on schedule, skip-not-stack, both missed-run settings, the monthly budget, and each sweep case.
  *Changed:*
  - **A job file** (`src/core/jobs.ts`) has `schedule` (cron, read in config.yaml's new `time_zone`), `project`, `prompt` (the job's instructions, in `prompts/`), `access`, `output` (a read-only job's: `history` or `backlog`; a read-write job's is always a PR), `missed` (`skip` by default, or `run-once`), `budget` (`per_run_usd`, `per_month_usd`) and `wait_for_window`. The control repo check refuses a broken one. Cron is parsed by Forge itself, with `Intl` for time zones: no dependency.
  - **A due job queues a ticket** at priority -1, behind ticket work: a read-write job's goes through the implement flow and its checks to a PR; a read-only job's (a new `job` ticket type and stage, migration 11) reports its findings to the ticket's history, the project's backlog, or (since task 12) problems.
  - **Skip, not stack:** a firing while the job's last ticket is queued or running is skipped and logged. A firing before this Forge started counts as missed. `wait_for_window` holds a firing while the latest reading shows the 5-hour window 80% used or more.
  - **Built-in jobs:** the nightly sweep (03:00 in the owner's time zone) and the backlog's revisit days (every minute, taking over from the loop's poll).
  - **The sweep** (`src/core/sweep.ts`) calls a run stuck 15 minutes past its time limit, restarts it through task 10's bounded requeue (a restart counts as an interruption), flags tickets waiting on the owner more than `flag_waiting_days` (new config, default 3), and writes a summary event and log line.

- [x] **12. Problems, captured automatically**
  Problems are records separate from tickets: a title, a signature, first seen, last seen, a count, linked runs and tickets, and a status (open, watching, resolved, won't fix). Failed checks, retries, send-backs with a reason, merge conflicts, limit hits and agent-reported blockers each create or update one, matched by signature (same check, same test, same error shape) so repeats add occurrences instead of duplicates. A resolved problem reopens if its signature appears again. The app lists problems, and "Note a problem" records one the owner noticed.
  *Done when:* the same failure in two runs gives one problem with two occurrences, two different failures give two problems, and a resolved problem reopens on a repeat.
  *Changed:*
  - **A signature** (`src/core/problems.ts`) is the kind, the project, and the shape of what went wrong: lowercased, with numbers, hashes, durations and temp paths taken out. For a failed check it's the failing test where the output names one (bun's `(fail)`, `FAIL`, `--- FAIL:`, TAP's `not ok`), else the check's summary.
  - **Captured from:** failed checks, an agent's `failed` or `needs_input` result (blockers), time, spend and cap stops (limits), a reviewer's rejection (the retries a review sends back), the owner's send-back with a note, a conflict with an epic's branch, runs the sweep found stuck, and runs Forge interrupted. A read-only job can also have `output: problem`.
  - **Statuses:** a resolved problem reopens on a repeat; won't fix needs a reason and keeps counting repeats without reopening. Each occurrence keeps its ticket, run and detail, and the ticket's history notes the problem.
  - **The app** has a Problems view (open first, then watching, then the rest), each problem with its occurrences and status buttons, and "Note a problem". Escalation into the owner's attention and the weekly digest are Phase 5.

- [x] **13. Architecture rules as checks**
  Rules a machine checks, kept in each repo under `.forge/rules/`: structural rules with ast-grep (banned calls, no `any`, size limits) and import boundaries between folders. Forge runs them as one more check in the check sandbox, with ast-grep pinned in the check template. The rules come from the repo's default branch, never the agent's branch, and `.forge/rules/` counts as an always-needs-you path, so an agent can't relax a rule to get its work through. Existing violations are recorded as a baseline and only new ones fail. A failure names the rule, the file and the line. Forge's own repo adopts it first. `src/core` imports from `runner`, `agents` and `git` today, so that boundary starts as a baseline, not a clean rule. "No comments" isn't adopted; it stays in the backlog.
  *Done when:* a planted violation fails the check with the rule, file and line; a baseline violation doesn't; and a run that edits `.forge/rules/` waits for the owner.
  *Changed:*
  - **Both kinds are ast-grep rules:** an import boundary is a rule with `files` and an import pattern, so there's one tool. ast-grep 0.51.3 is pinned by checksum in both templates (`templates/tools.sh`).
  - **The baseline is computed per run,** not stored: the check scans the commit the agent started from and its branch, and only violations the starting commit didn't have fail (matched by rule, file and matched code, so moved lines don't count as new) (`src/checks/rules.ts`). Rules that won't run (a broken rule file) fail the check rather than passing it.
  - **"Waits for the owner":** `.forge/rules/` is added to every project's always-needs-you paths, so its PR is flagged for review; and an epic's child that touches an always-needs-you path now gets its own PR instead of merging into the epic's branch (the plan's "waits for review, even inside an epic").
  - **Forge's own rules** (`.forge/rules/`): no `any`, processes started only from `src/runner` and `src/git`, and `src/core` not importing from `runner`, `agents` or `git` (its existing imports are the baseline). The security suite runs them with the real ast-grep over Forge's own source in CI.

## What Phases 1 and 2 changed

- **Docker Hub's pull limit.** sbx fetches each sandbox's kit manifest from Docker Hub on every create, against the account's 200 pulls an hour. Runs wait at the limit instead of failing, and validator runs a local Docker Hub cache. Epics start many sandboxes, so keep both in mind when raising `sandboxes`.
- **Sandbox templates.** Forge's own images pin Claude Code and remove sudo. A stage that needs a new tool in the sandbox changes `templates/`, which changes the template's hash, and the next release carries it.
- **The GitHub App** came early (Phase 2 task 9). Pushes and PRs are the App's, so the owner can approve them and the ruleset gives Forge no bypass.
- **Acceptance commands** run from the run folder, so paths need the repo folder in front (`forge/README.md`). The planner writes child tickets' acceptance commands, so its prompt must say so.
- **The agent sees the acceptance command,** test included, in its prompt. Hidden tests would need their own mechanism; none is planned.
- **The repo check** misread `pull_request` branch filters (fixed in PR #13). Epic branches may bring new workflow triggers into play; extend the check's tests when they do.
- **Costs per ticket** haven't been measured across enough runs to set limits. The starting limits are in `docs/plan.md`; Phase 5 tunes them.
- **The guard hook** inside the sandbox matches text, so it's a second line of defence. Anything a stage must not do needs a check outside the sandbox.
