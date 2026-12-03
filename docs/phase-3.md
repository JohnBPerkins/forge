# Phase 3: loops and gates

> Draft. Revise it at the start of Phase 3 using what Phases 1 and 2 taught.

**Goal:** a one-sentence idea becomes an approved epic, its child tickets run on their own, and the owner is asked only for the epic and the final PR, plus anything on an always-needs-you path.

**Done when:** a real idea ships as merged work with only two approvals from the owner: the epic and the PR.

## Scope

In: stages, the idea inbox, epics, the agent API and MCP gateway, review stages, the smarter scheduler, epic branches, model step-up, resumable runs, nightly sweeps.

Out: the settings window, Usage screen and phone view (Phase 4). Ideas, epics and approvals use the app's main window and admin API from Phase 2, not the CLI. File claims, epic notes and the merge-fixing agent wait until real collisions show they're needed.

## Tasks

- [ ] **1. Stages**
  Define stages as data: intake, planner, plan reviewer, implementer, code reviewer. Each has a prompt file, a model from the manifest, read-only or read-write access, and its own `result.json` shape (a spec; a plan with child tickets; a review verdict; an implementation summary). Bump the result schema to version 2 and keep reading version 1.
  *Done when:* each stage runs with `FakeAgent`, and read-only stages provably can't commit.

- [ ] **2. Idea inbox and intake**
  The main window's quick-entry box stores an idea, through the admin API. The intake agent reads the list of projects, picks one or proposes a new project, and writes a spec.
  *Done when:* an idea becomes a stored spec tied to a project, or a proposed new project waiting for the owner.

- [ ] **3. Epics**
  The planner turns a spec into an epic of child tickets, each with declared paths, an acceptance test, and dependencies. The main window shows each epic with Approve, Send back and Reject, through the admin API. Approval covers every child inside the epic's scope and budget.
  *Done when:* an approved epic queues its children in dependency order, and a sent-back epic returns to the planner with the owner's note.

- [ ] **4. Agent API and MCP gateway**
  The agent API gets its own listener, separate from the admin API (moved from Phase 2, task 1): reachable only from sandboxes, and neither API can call the other's routes. Forge serves MCP to each sandbox over it: `report` and `propose_ticket` first. Proposals inside the epic's scope and limits become tickets; anything else lands in "needs you". The same endpoint forwards calls to external MCP servers listed in the manifest, adding their credentials on Forge's side and exposing only the tools listed for that stage. Every call is logged.
  *Done when:* tests show proposals inside and outside scope handled correctly, depth and count limits enforced, and an unlisted MCP tool refused.

- [ ] **5. Review stages**
  Plan review runs before implementation; a rejected plan goes back to the planner once, then to the owner. Code review runs after checks pass; Forge posts the reviewer's comments on the PR.
  *Done when:* both approve-and-continue and reject-and-return paths are covered by tests.

- [ ] **6. Scheduler**
  Never run two writers whose declared paths overlap; respect dependencies; per-project `max_agents` and `implementers_per_repo`; round-robin between projects; work the owner just unblocked goes first.
  *Done when:* tests cover each rule, including two overlapping tickets running one after the other.

- [ ] **7. Epic branches**
  Children branch from `agent/epic-<id>` and merge into it after their checks. A dependent ticket branches from the ticket it depends on. Every few minutes Forge dry-runs a merge of active branches (`git merge-tree`) and records a conflict the moment two collide. When all children are in, Forge opens one PR from the epic branch.
  *Done when:* an end-to-end test merges three children into an epic branch and a planted conflict is detected before any PR.

- [ ] **8. Model step-up**
  After two failed check runs, the next attempt uses the manifest's larger model. Tickets touching always-needs-you paths use it from the start.
  *Done when:* tests show both rules and the model used is recorded per run.

- [ ] **9. Resumable runs**
  After a crash or a drain, a run that had committed work resumes from its branch instead of starting over.
  *Done when:* a run killed mid-way resumes and finishes with its earlier commits intact.

- [ ] **10. Nightly sweeps**
  A scheduled pass retries runs stuck past their time limit, flags tickets waiting on the owner longer than a set number of days, and writes a short summary to the log.
  *Done when:* each case is covered by a test with a fake clock.
