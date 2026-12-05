# Backlog

Work that isn't in a phase yet. Each item says what it needs first; none of it starts before the phase it depends on is done. When an item is picked up, it moves into a phase file as tasks with "Done when" lines, and a line here says where it went. Phase 3 task 3 builds the backlog into Forge, and this file is imported there and retired.

The first items share one idea: agents can produce work faster than one person can understand it, so Forge has to manage the owner's attention and understanding as carefully as it manages spend.

New features get app screens, never CLI commands (AGENTS.md), so the CLI versions some items suggested (`forge problem add`, `forge backlog …`, `forge job …`) were dropped when they were picked up.

## Picked up on 2026-12-05

| Item | Where it went |
| --- | --- |
| 1. Focus queue | Phase 4 task 4 (focus mode, ordering, batching, estimates, defer) and task 5 (briefs, back-pressure, daily summaries); quiet notifications in task 3 |
| 2. Open problems tracker | Phase 3 task 12 (records, automatic capture, "Note a problem", reopening); Phase 5 task 5 (escalation, weekly digest); feeding the learning pass in Phase 5 task 3 |
| 3. Comprehension quizzes | Phase 5 task 6, except onboarding mode (below) |
| 4. Review in Forge | Phase 4 task 6 (diff viewer and PR review); the code viewer stays (below) |
| 5. Backlog in Forge | Phase 3 task 3; grooming as a starter job in Phase 4 task 8 |
| 6. Scheduled jobs | Phase 3 task 11 (the scheduler core, jobs as files, nightly sweeps); Phase 4 task 8 (Schedules screen, event triggers, starter jobs, suggested jobs) |
| 7. Artifacts | Phase 4 task 7 (typed quiz and report); the rest stays (below) |
| 9. UI property testing | Phase 4 task 13 for Forge's own app; projects stay (below) |
| 10. Enforceable architecture | Phase 3 task 13, without "no comments" (below) |

## 3. Comprehension quizzes: onboarding mode

A new project, including one created from an idea, gets a levelled onboarding quiz: orientation, core flows, making changes.

**Needs first:** Phase 5 task 6 (quizzes) and Phase 4 task 9 (projects created from ideas).

## 4. Code viewer

- Browse any project repo read-only, at any branch or commit, with search across all of a project's repos.
- Go to definition and find references.
- Blame that knows Forge: each line links to the ticket, run, spec and brief that produced it, so "why is this here" has an answer.
- Opened from everywhere else: a diff line, a problem, a missed quiz question ("reread these lines" opens the viewer with them highlighted), and stale areas on the knowledge map.

**Needs first:** Phase 4 task 6 (diff viewer).

**Open questions:** how code navigation works: tree-sitter indexes are lighter; language servers are more accurate but heavier to run on the server. Performance on very large repos.

## 7. Artifacts: walkthroughs, comparisons and free-form pages

- **Walkthrough:** an ordered tour of a change, each step pointing at files and lines in the code viewer.
- **Comparison:** two or more options against the same criteria, for decisions the agent wants the owner to make.
- **Free-form pages:** an agent publishes its own HTML, CSS and JavaScript, for mockups, prototypes or one-off visualisations.
- **Small, declared capabilities:** an artifact can save its own state and send a result back to Forge (an answer, a choice between options) only through a narrow artifact API it declares when published. A choice made in an artifact arrives in the focus queue like any other decision.
- **Comments and housekeeping:** the owner can comment on an artifact, and comments go back to the agent as feedback. Artifacts not opened for a set time are archived.

**Security:** agent-written JavaScript runs in the owner's browser, where the admin session lives. Free-form artifacts are served from a separate origin, inside a sandboxed frame with a strict content security policy, with no network access except the narrow artifact API, and can never reach the admin API or another artifact's data. Artifacts are tailnet-only like the rest of the app.

**Needs first:** Phase 4 task 7 (typed artifacts); the code viewer for walkthroughs.

**Open questions:** how to give free-form artifacts a separate origin on the tailnet (a second hostname through Tailscale Serve may be enough); whether artifacts can be shared outside the owner, and how; how long versions are kept.

## 8. Formal verification: Lean and state-machine proofs

**Problem:** tests show the cases someone thought of. For the few places where a mistake is costly (Forge's own safety rules, and state machines in projects such as billing or auth), a proof shows the rule holds in every case.

**For Forge itself:**

- **Model the core state machines** (ticket states, run lifecycle, scheduler, budget accounting) in Lean 4, and prove the invariants that matter:
  - a ticket never reaches `done` without passing checks;
  - two writers with overlapping paths never run at once;
  - spend never exceeds a cap by more than one model call;
  - nothing is pushed to a branch outside `agent/*`;
  - every state is reachable and none is a dead end.
- **Keep the code tied to the proof.** The TypeScript state machine is generated from, or tested against, the same transition table the Lean model uses. Real event logs from Forge are replayed against the model (trace checking), so a code path the proof doesn't cover shows up as a failed replay.

**For projects (a verification stage):**

- A manifest can mark modules as `verify: proof`. For changes there, a stage writes or updates a Lean model of the logic and its key properties, and Forge's checks require the proof to build.
- The proof covers the model, so the stage also writes property tests that link the model to the real code. The brief says plainly what was proved and what was only tested.
- Proof results appear in the PR and the brief; a broken proof sends the work back like any failed check.

**Needs first:** Phase 3 (stages) for the project stage. The Forge models can start any time, beginning with the ticket state machine (`src/core/tickets.ts`).

**Open questions:** Lean 4 for everything, or TLA+ for concurrency and scheduling, where model checking is cheaper than proof; how much model-writing agents can do reliably on real code; keeping Lean toolchains cached so sandbox runs stay fast.

## 9. UI property testing for projects

A manifest can turn on `ui: property` for a web app. For UI changes, a stage writes or extends the model and its invariants (as Phase 4 task 13 does for Forge's own app), and Forge runs the suite as an acceptance check.

**Needs first:** Phase 4 task 13 and Phase 3 stages.

**Open questions:** seeding test data so random sequences stay meaningful.

## 10. "No comments" as an architecture rule

A style rule allowing no comments in code (except license headers and tool directives). Phase 3 task 13 builds the rules; this one isn't adopted for Forge's repo, because its code is documented with comments throughout. If it's ever adopted, remove the comments and add the rule to `AGENTS.md` and `.forge/rules/` in the same change, and carry each rule's "why" in the rule file itself.

**Needs first:** Phase 3 task 13.

## 11. Deferred from the plan

| Item | Why it waits | Revisit when |
| --- | --- | --- |
| Auto-merge, for any paths | Needs trust built from real data; the owner chose to wait (2026-12-05) | Review load keeps growing in Phase 5 (task 4) |
| File claims, epic notes, merge-fixing agent | One implementer per repo may make them unnecessary | Phase 5 review of conflict records |
| Codex and Cursor adapters | Claude Code is the only planned agent tool | Claude Code falls short on a real task type |
| Open-weight models through a model gateway | Out of scope for now | Cost or availability makes a cheaper model worth testing |
| Apple's `container` tool on the Mac | Docker Sandboxes covers the Mac | Docker Sandboxes can't be used on a machine |
| Installable Mac app wrapper | The web app works first | The app is in daily use |
| A permanent name for Forge | Working name for now | Before anyone else uses it |
| Hidden acceptance tests for the benchmark | The agent sees the acceptance command on every ticket, so the benchmark matches production | The benchmark stops telling prompts apart |
