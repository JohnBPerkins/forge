# Phase 5: cutover

> Final, 2026-12-05. Revised after Phases 1 and 2, with items pulled in from `docs/backlog.md`.
>
> **2026-12-06:** the main project is mostly paused. Its setup (its manifest, on an API key, and its repo check passing) is no longer a Phase 4 task: the owner onboards it when ready. The parts of this phase that move it off the old pipeline wait until then. Tuning from real data and keeping the owner's understanding up can go ahead on the projects Forge runs now.

**Goal:** the main project moves fully onto Forge, the old pipeline is turned off, Forge's limits and prompts are tuned from real data, and the owner's understanding of the code keeps up with what agents change.

**Done when:** the old pipeline has been off for two weeks with no missed or stuck work for the main project.

## Scope

In: finishing the parallel run, tuning limits and models, the benchmark baseline and the weekly learning pass, review-load tracking, problem escalation and the weekly digest, comprehension quizzes, turning off the old pipeline, reviewing deferred features.

Out, unless the data asks for them: auto-merge, file claims, epic notes, the merge-fixing agent, other agent tools (all in the backlog).

## Tasks

- [ ] **1. Parallel run**
  Once the owner has onboarded the main project, new work for it goes to Forge while the old pipeline finishes what it already has. Keep a short log of anything Forge handles worse than the old pipeline did; each entry is also a problem.
  *Done when:* the old pipeline has no work left and the log has no open items.

- [ ] **2. Tune from real data**
  Use the usage tables to set each project's spend caps, models per stage and sandbox count, starting from the limits in `docs/plan.md`. Record the reasoning next to the numbers in the manifests.
  *Done when:* no run has hit a cap for a reason other than real runaway work for two weeks.

- [ ] **3. Benchmark baseline and weekly learning pass**
  Store the benchmark's baseline (Phase 2 task 11, deferred) if it isn't already, from the prompts in use, and grow the cases toward about 10 from the main project's real tickets. A weekly job collects review comments, send-backs, failed checks and recurring problems, and proposes changes to prompts and skills as a reviewed change to the control repo. The benchmark runs on the change, and a regression blocks it.
  *Done when:* a baseline is stored, and one proposed change has gone through the benchmark and been accepted or rejected.

- [ ] **4. Review load**
  Show time to review and the size of Needs you over time in the Usage screen. If they keep growing, the next step is auto-merge paths (backlog), not more sandboxes.
  *Done when:* both appear in the app with at least two weeks of data.

- [ ] **5. Problem escalation and weekly digest**
  A problem seen three times in a week, or open longer than two weeks, becomes a decision in the focus queue: fix it (one action creates a ticket with the evidence attached), keep watching, or close it as won't fix with a reason. A weekly digest lists new, recurring and resolved problems and the oldest open ones. Recurring problems feed the learning pass (task 3).
  *Done when:* a problem reaching three occurrences appears in the focus queue, "fix it" creates a ticket with its evidence, and the digest arrives weekly.

- [ ] **6. Comprehension quizzes**
  Built on Phase 4's typed quiz artifacts, from the owner's `code-quiz` skill (add the saved `SKILL.md` and its shuffle script to `skills/code-quiz/` first). A read-only stage writes about five questions for each PR from the diff and the code around it: why the change was made, what breaks if a value is missing, what else is affected, where a follow-up would go. Every question rests on code the stage actually opened, and option order is shuffled by script. Per project in the manifest: required before approving PRs on always-needs-you paths, optional elsewhere, off for small diffs; passing is 80%, and a miss points to the files to reread and offers a retake with new questions. A short weekly quiz per active project covers the areas agents changed most since the owner last showed understanding there. Each project's main areas show when the owner last passed a question on them and how much has changed since; stale areas on always-needs-you paths add a quiz to the focus queue. Results are private to the owner and kept with dates.
  *Done when:* a quiz is required before approving an always-needs-you PR, a miss blocks approval and offers a retake, and the knowledge map marks an area stale after enough unreviewed change.
  *Links into the code viewer (backlog Ticket 36):* the quiz stage fills `cites` on each question (`{ repo, path, lines?, rev? }`, up to 10, checked against the manifest by `parseQuiz`), which is what a missed question already offers as "Reread these lines". The knowledge map builds on the same hook: a stale area on the map opens the viewer with `codeHref` from `src/app/code-link.ts`, with the repo, the path, and the line range of the changes since the owner's last pass there.

- [ ] **7. Turn off the old pipeline**
  Stop the old pipeline's workflows and leave it installed but idle for two weeks, then remove it.
  *Done when:* two weeks pass with nothing missed, and the old pipeline is removed.

- [ ] **8. Review the deferred features**
  Look at the conflict and collision records from the epic branches and the review-load data. Build auto-merge, file claims, epic notes or the merge-fixing agent only if they show real need. Same for other agent tools. Move each item from the backlog into a phase, or drop it with a reason.
  *Done when:* each deferred feature is either scheduled with a reason or explicitly dropped.
