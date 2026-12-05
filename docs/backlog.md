# Backlog

Work that isn't in a phase yet. Each item says what it needs first; none of it starts before the phase it depends on is done. When an item is picked up, it moves into a phase file as tasks with "Done when" lines.

The first three items share one idea: agents can produce work faster than one person can understand it, so Forge has to manage the owner's attention and understanding as carefully as it manages spend.

## 1. Focus queue (cognitive load)

**Problem:** "Needs you" becomes a pile. Decisions arrive in random order, each needs context rebuilt from scratch, and switching between projects costs more than the decisions themselves.

**What it does:**

- **One thing at a time.** A focus mode shows a single decision, with Approve, Send back, Defer and Next. The list view still exists; focus mode is the default way to work through it.
- **Ordered by what it unblocks.** Rank by how much work is waiting on the decision (agents idle, tickets queued behind it), then risk (always-needs-you paths first), then age. Show the reason for each item's position.
- **Batched to cut switching.** Group decisions by project and kind, so all of one project's PRs come together, then its proposed tickets.
- **Prepared, not cold.** Each decision comes with a short brief written by a read-only stage: what changed and why, what could break, what to check, and the agent's recommendation. The brief cites files and lines; it never replaces the diff.
- **A time estimate.** Each item gets an estimated review time (from diff size and past review times), and the queue shows the total, for example "about 35 minutes of decisions waiting".
- **Defer with a reason and a date.** Deferred items come back on their date. An item can be deferred at most twice before it must be decided or dropped.
- **Back-pressure.** The owner sets a daily review budget in minutes. When waiting work exceeds a few days of that budget, Forge stops starting new epics (running work continues) and says why. This is a work-in-progress limit for the human.
- **Start and end of day.** A morning brief (what happened overnight, what needs you, what's stuck) and an evening summary (what shipped, what's still open). Pushed to the phone.
- **Quiet notifications.** Only items that block work notify immediately; everything else goes in the next brief. Quiet hours are respected.

**Needs first:** Phase 3 (epics, stages) and Phase 4 (app, phone, notifications).

**Open questions:** how review time is measured honestly (time with the item open is a rough signal); whether back-pressure should also pause running epics at some threshold.

## 2. Open problems tracker

**Problem:** things go wrong and get worked around, then quietly repeat: a flaky test, a check that fails every third run, a sent-back plan that comes back with the same mistake, a sandbox that times out on one repo.

**What it does:**

- **Problems are first-class records,** separate from tickets: a title, a signature, first seen, last seen, how many times, linked runs and tickets, and a status (open, watching, resolved, won't fix).
- **Captured automatically.** Failed checks, retries, send-backs with a reason, merge conflicts, limit hits and agent-reported blockers each create or update a problem. Repeats are matched by signature (same check, same test, same error shape) so they collect occurrences instead of duplicating.
- **Captured by hand too.** "Note a problem" from anywhere in the app or with `forge problem add "..."`, for things the owner notices.
- **Escalation.** A problem seen three times in a week, or open longer than two weeks, moves into the focus queue as a decision: fix it (one action creates a ticket with the evidence attached), keep watching, or close it as won't fix with a reason.
- **Resolution is verified.** A problem marked resolved reopens on its own if its signature appears again.
- **Weekly digest** of new, recurring and resolved problems, and the oldest open ones.
- **Feeds the learning pass.** Recurring problems are input to the weekly learning pass from Phase 5.

**Needs first:** Phase 3 (retries, send-backs, conflict checks produce most of the signals). Manual capture could start earlier from the CLI.

**Open questions:** how to build signatures that group real repeats without merging different problems; whether resolved problems should require a passing re-run as proof.

## 3. Comprehension quizzes

**Problem:** reviewing a PR feels like understanding it. With agents writing most of the code, the owner's mental model of each project drifts out of date without anyone noticing, which makes later reviews and decisions worse.

**What it does:** builds the `code-quiz` skill (written in a separate chat, Nov 23) into Forge.

- **Diff quizzes on PRs.** For each PR, a read-only stage writes a short quiz (about 5 questions) from the diff and the code around it: why the change was made, what breaks if a value is missing, which other code is affected, where a follow-up change would go. Taken in the app or on the phone.
- **Required where it matters.** Per project in the manifest: required before approving PRs on always-needs-you paths, optional elsewhere, off for small diffs. Passing is 80%. A miss points to the exact files to reread and offers a retake with new questions.
- **Fair questions.** Every question rests on code the stage actually opened. Question and option order are shuffled by script, the correct option must not be the longest by habit, and the answer key is never shown before the answer.
- **Keeping current.** A short weekly quiz on each active project covers the areas agents changed most since the owner last showed understanding there, including auto-merged work the owner never reviewed.
- **Knowledge map.** Each project's main areas show when the owner last passed a question on them and how much has changed since, so "stale" areas are visible. Stale areas on always-needs-you paths add a quiz to the focus queue.
- **Onboarding mode.** A new project (including one created from an idea) gets a levelled onboarding quiz: orientation, core flows, making changes.
- **Weak topics feed back.** Repeated misses on an area become a focus-queue item: read this, or ask for a walkthrough.
- **Results are private to the owner** and stored with dates, so progress is visible over time.

**Needs first:** Phase 3 (stages), Phase 4 (app) and typed quiz artifacts (item 7), which the quizzes are built on. Add the saved `code-quiz` SKILL.md and its shuffle script to `skills/code-quiz/` when this is picked up.

**Open questions:** how to grade short-answer questions fairly with a model; whether a failed quiz should block approval or only warn.

## 4. Review in Forge: diff viewer, PR review and code viewer

**Problem:** review happens on GitHub, away from everything that makes it faster: the brief, the quiz, the run log, the problem history and the epic the change belongs to. GitHub's diff view is also cramped on a phone.

**Diff viewer**

- Unified and side-by-side views, syntax highlighting, and word-level changes within lines.
- Files ordered by importance, not alphabetically: always-needs-you paths and the files the brief marks as risky come first; lockfiles, generated files and snapshots are collapsed.
- One view across every repo a ticket or epic touched.
- "Viewed" marks per file that persist, and a "changes since my last review" view, so after a send-back you see only the agent's new commits.
- On the phone, one file at a time with swipe between files.

**PR review**

- Comment on a line or a range. Comments are structured (file, lines, text), and on Send back they become the note the next agent reads, so feedback lands exactly where it applies.
- Approve, Send back and Reject from the same screen, with the brief, checks, quiz and run log beside the diff.
- Keyboard-first on the Mac: next and previous file, next comment, mark viewed, approve.
- GitHub stays the record: Forge posts the comments and the review to the PR, so branch protection and history keep working.

**Code viewer**

- Browse any project repo read-only, at any branch or commit, with search across all of a project's repos.
- Go to definition and find references.
- Blame that knows Forge: each line links to the ticket, run, spec and brief that produced it, so "why is this here" has an answer.
- Opened from everywhere else: a diff line, a problem, a missed quiz question ("reread these lines" opens the viewer with them highlighted), and stale areas on the knowledge map.

**Needs first:** Phase 4 (the app). The diff viewer is the natural first slice, then review, then the code viewer.

**Open questions:**

- Branch protection counts only reviews from a person, so approving in Forge has to submit the GitHub review as the owner. That needs a user-level authorization through the GitHub App, not the app's own token.
- Build or reuse: candidates to check include Shiki for highlighting and an existing diff renderer, against writing a small one.
- How code navigation works: tree-sitter indexes are lighter; language servers are more accurate but heavier to run on the server.
- Performance on very large diffs.

## 5. Backlog in Forge

**Problem:** good ideas that aren't for now have nowhere to live. The idea inbox is for things to act on, "needs you" is for decisions, and this file is outside Forge entirely. Parked work gets lost or clutters the places meant for current work.

**What it does:**

- **A backlog per project,** plus one for ideas that don't belong to a project yet. Items are accepted but not scheduled: they don't run, don't use budget and don't appear in "needs you".
- **A clear path through Forge:** inbox (raw, not yet looked at) → backlog (accepted, not now) → epic (approved, running). Any idea, proposed ticket or send-back can be parked in the backlog with one action instead of rejected.
- **What an item holds:** title, why it matters, rough size, priority, tags, links to related problems, PRs and tickets, and an optional "revisit when" condition or date.
- **Promote when ready.** Promoting an item sends it to intake and planning as an epic, with its notes and links carried along.
- **Agent grooming, limited.** A weekly read-only pass suggests duplicates to merge, items that are stale or already done by other work, and rough cost estimates from similar past tickets. Suggestions arrive as one batch in the focus queue; nothing changes without approval.
- **Revisit triggers.** Items with a "revisit when" date or condition (a problem recurring, a project reaching a phase) resurface in the focus queue when it's met.
- **Fed by the other systems.** "Fix later" on a problem, "not now" on a proposed ticket and deferred review comments all land here with their context.
- **Forge's own backlog lives here too.** Once this exists, this file is imported into Forge's project backlog and retired.

**Needs first:** Phase 3 (ideas, intake and epics). A CLI-only version (`forge backlog add|list|promote`) could come earlier.

**Open questions:** whether priority is a simple order or a score; how aggressive grooming should be about closing stale items.

## 6. Scheduled jobs

**Problem:** a lot of useful agent work is recurring, not ticket-shaped: updating dependencies, hunting flaky tests, refreshing docs, checking for security issues. Without a scheduler, it happens only when someone remembers. Forge also already needs internal schedules (nightly sweeps, the weekly learning pass, backlog grooming, keep-current quizzes), and those should share one mechanism.

**What it does:**

- **Jobs as files.** Each job is a file in the control repo: a name, a project, a schedule, the stage prompt or skill to run, what it may do (read-only by default), a budget per run and per month, and where its output goes. Changing a job goes through the same review as any policy change.
- **Three kinds of trigger:** a schedule ("Mondays at 6:00"), an event (a merge to `main`, CI failing on `main`, a problem recurring, a new release of a key dependency) and one-off runs ("tonight at 2:00, run the benchmark").
- **Output goes where it belongs:**
  - Code changes become a PR through the normal checks and gates. Jobs never merge on their own unless the path is on an auto-merge list.
  - Findings become a report in the morning brief, a problem in the tracker, or a backlog item.
  - Nothing found means nothing to look at; empty runs only appear in the job's history.
- **Good neighbours.** Jobs run at lower priority than ticket work and wait for a free sandbox. On a subscription they can be told to run only when the 5-hour window has room, using the limit readings Forge already stores. If a previous run is still going, the next one is skipped, not stacked.
- **Downtime handled.** After a restart, a missed run either runs once or is skipped, set per job. Times are in the owner's time zone.
- **Visible and controllable.** A Schedules screen shows each job's next run, last result, cost this month and history, with pause and run-now. CLI: `forge job list|run|pause|resume`.
- **Agents can suggest jobs** ("this check fails every Monday; schedule a fix-up"), but a new job always waits for approval.

**Starter jobs to offer:** weekly dependency updates, flaky test hunt, doc refresh after large merges, weekly security and secret audit, monthly cost report, plus Forge's own sweeps, learning pass, grooming and quizzes.

**Needs first:** Phase 3. Build the scheduler core as part of Phase 3's nightly sweeps task, so the sweeps are the first job on it; user-defined jobs and the Schedules screen follow once the app exists in Phase 4.

**Open questions:** whether event triggers need GitHub webhooks (a public endpoint) or can poll; how to stop a noisy job from flooding the brief.

## 7. Artifacts

**Problem:** a lot of what agents should hand the owner isn't a PR or a line of text: a quiz, a report with charts, a walkthrough of a tricky change, a design mockup, a comparison of two approaches. Today there's nowhere in Forge to put it, so it either gets squeezed into a PR description or lost.

**What it does:**

- **Agents publish artifacts through Forge.** A `publish_artifact` tool on Forge's MCP endpoint takes the content and a type, stores it with a version, and links it to the run, ticket and project that made it. Republishing creates a new version; old ones stay viewable.
- **Hosted in the app.** Each artifact opens inside Forge on the Mac and the phone, and can be linked from a brief, a PR, a focus-queue item, a problem or the backlog.
- **Typed artifacts first.** For common kinds, the agent produces only data and Forge's own trusted templates draw it, so the result is safe and matches the app's design:
  - **Quiz:** questions, options and explanations; Forge shuffles, hides the key, grades and stores results. The comprehension quizzes are built on this.
  - **Report:** sections of text, tables and charts from the data the agent attaches (cost reports, scheduled-job findings, weekly digests).
  - **Walkthrough:** an ordered tour of a change, each step pointing at files and lines in the code viewer.
  - **Comparison:** two or more options against the same criteria, for decisions the agent wants the owner to make.
- **Free-form pages when needed.** An agent can also publish its own HTML, CSS and JavaScript, for mockups, prototypes or one-off visualisations.
- **Small, declared capabilities.** An artifact can save its own state (quiz answers, a checklist's ticks) and send a result back to Forge (an answer, a choice between options), only through a narrow artifact API it declares when published. A choice made in an artifact arrives in the focus queue like any other decision.
- **Comments and housekeeping.** The owner can comment on an artifact, and comments go back to the agent as feedback. Artifacts not opened for a set time are archived.

**Security:** agent-written JavaScript runs in the owner's browser, where the admin session lives, so this needs care.

- Free-form artifacts are served from a separate origin, inside a sandboxed frame with a strict content security policy.
- They have no network access except the narrow artifact API, and can never reach the admin API or another artifact's data.
- Typed artifacts avoid most of this, which is why they come first.
- Artifacts are tailnet-only like the rest of the app, and contents are scanned for secrets before they're stored.

**Needs first:** Phase 4 (the app). Typed quiz and report artifacts first, then walkthroughs and comparisons, then free-form pages.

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

**Needs first:** Phase 3 (stages) for the project stage. The Forge models can start any time after Phase 1, beginning with the ticket state machine.

**Open questions:** Lean 4 for everything, or TLA+ for concurrency and scheduling, where model checking is cheaper than proof; how much model-writing agents can do reliably on real code; keeping Lean toolchains cached so sandbox runs stay fast.

## 9. UI property testing

**Problem:** example-based UI tests check the paths someone scripted. Agents change UIs often, and the bugs tend to sit in sequences nobody scripted: approve, go back, send back, reload.

**What it does:**

- **Model-based testing:** a property-testing library (fast-check's model-based commands are a candidate) generates random sequences of real user actions, runs them in a browser through Playwright, and checks invariants after every step.
- **Invariants checked:**
  - no uncaught errors or console errors;
  - what the UI shows matches what the server has;
  - every control can be reached and used with the keyboard;
  - an automated accessibility check passes;
  - no text is clipped or overflowing at phone, laptop and wide sizes;
  - actions that can't be undone ask before acting.
- **Shrinking:** a failure is reduced to the shortest sequence that reproduces it, which goes into the PR or the problem tracker as a ready-made repro.
- **For Forge's app:** runs in CI on every PR that touches the front end.
- **For projects:** a manifest can turn on `ui: property` for a web app. For UI changes, a stage writes or extends the model and its invariants, and Forge runs the suite as an acceptance check.

**Needs first:** Phase 4 for Forge's app; Phase 3 stages for projects.

**Open questions:** keeping runs fast enough for every PR (a short run per PR, a long one nightly as a scheduled job); seeding test data so random sequences stay meaningful.

## 10. Enforceable architecture

**Problem:** rules written as prose in `AGENTS.md` are suggestions. Agents follow them most of the time and drift the rest, and checking by hand doesn't scale. Rules a machine checks are followed every time, because breaking one fails the run.

**What it does:**

- **Rules as code,** kept in each repo under `.forge/rules/` and run by Forge as a check on every agent run, on the host, before the PR. A broken rule sends the work back with the rule's name, the file and the line.
- **Kinds of rule:**
  - **Style:** for example no comments in code (except license headers and tool directives), no `any`, no disabled lint rules without a reason, size limits for files and functions.
  - **Boundaries:** which modules may import which. In Forge, `core` imports nothing from `runner`, `agents` or `git`, and only `src/git/` may push.
  - **Banned calls:** for example no `fetch` outside the GitHub client, and no `Bun.spawn` outside the runner.
  - **Dependencies:** an allowlist of packages; a new one needs approval.
  - **Structure:** where tests live, naming, one component per file.
- **Tooling:** a linter's custom rules for one language; ast-grep for structural rules that work across languages; a dependency-graph checker for module boundaries.
- **Rules change through review.** Editing `.forge/rules/` counts as an always-needs-you path, so an agent can't relax a rule to get its work through.
- **Rules start strict on new code.** Existing violations are recorded as a baseline and only new ones fail, with a scheduled job proposing small cleanups.

**Needs first:** nothing beyond Phase 1's checks; Forge's own repo could adopt it right away. If "no comments" applies to Forge's repo, the starter code's doc comments should be removed and the rule added to `AGENTS.md` and `.forge/rules/` at the same time.

**Open questions:** which rules apply to every project and which are per project; how to express "why" for a rule without comments (the rule file itself carries the reason).

## 11. Deferred from the plan

| Item | Why it waits | Revisit when |
| --- | --- | --- |
| File claims, epic notes, merge-fixing agent | One implementer per repo may make them unnecessary | Phase 5 review of conflict records |
| Codex and Cursor adapters | Claude Code is the only planned agent tool | Claude Code falls short on a real task type |
| Open-weight models through a model gateway | Out of scope for now | Cost or availability makes a cheaper model worth testing |
| Apple's `container` tool on the Mac | Docker Sandboxes covers the Mac | Docker Sandboxes can't be used on a machine |
| Installable Mac app wrapper | The web app works first | The app is in daily use |
| Auto-merge tiers beyond simple paths | Needs trust built from real data | Review load keeps growing in Phase 5 |
| A permanent name for Forge | Working name for now | Before anyone else uses it |
