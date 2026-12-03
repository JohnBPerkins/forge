# Phase 5: cutover

> Draft. Revise it at the start of Phase 5.

**Goal:** The main project moves fully onto Forge, the old pipeline is turned off, and Forge's limits and prompts are tuned from real data.

**Done when:** The old pipeline has been off for two weeks with no missed or stuck work for the main project.

## Scope

In: the main project's setup, the parallel run, tuning limits and models, the weekly learning pass, review-load tracking, auto-merge paths if chosen, turning off the old pipeline.

Out, unless the data asks for them: file claims, epic notes, the merge-fixing agent, other agent tools.

## Tasks

- [ ] **1. The main project's setup**
  Write the main project's manifest in the control repo with its final always-needs-you list, limits, models per stage and MCP servers. Use an API key, not a subscription. Fix every gap Forge's GitHub repo check (Phase 2) reports for the main project's repos.
  *Done when:* the manifest validates and the GitHub check passes on every repo of the main project.

- [ ] **2. Parallel run**
  New work for the main project goes to Forge while the old pipeline finishes what it already has. Keep a short log of anything Forge handles worse than the old pipeline did.
  *Done when:* The old pipeline has no work left and the log has no open items.

- [ ] **3. Tune from real data**
  Use the usage tables to set each project's spend caps, models per stage and sandbox count. Record the reasoning next to the numbers in the manifests.
  *Done when:* no run has hit a cap for a reason other than real runaway work for two weeks.

- [ ] **4. Weekly learning pass**
  A weekly job collects review comments, send-backs and failed checks, and proposes changes to prompts and skills as a reviewed change to the control repo. The benchmark must pass before the change is accepted.
  *Done when:* one proposed change has gone through the benchmark and been accepted or rejected.

- [ ] **5. Review load**
  Show time to review and the size of Needs you over time in the Usage screen. If they keep growing, the next step is auto-merge paths, not more sandboxes.
  *Done when:* both appear in the app with at least two weeks of data.

- [ ] **6. Auto-merge paths (only if chosen)**
  For paths the owner approves (for example docs or tests in low-risk repos), merge on their own once every check passes. Never for always-needs-you paths.
  *Done when:* an eligible PR merges by itself and an ineligible one waits.

- [ ] **7. Turn off the old pipeline**
  Stop the old pipeline's workflows and leave the old pipeline installed but idle for two weeks, then remove it.
  *Done when:* two weeks pass with nothing missed, and the old pipeline is removed.

- [ ] **8. Review the deferred features**
  Look at the conflict and collision records from the epic branches. Build file claims, epic notes or the merge-fixing agent only if they show real need. Same for other agent tools.
  *Done when:* each deferred feature is either scheduled with a reason or explicitly dropped.
