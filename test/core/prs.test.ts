import { describe, expect, test } from "bun:test";
import { openState } from "../../src/core/db";
import { ticketEvents } from "../../src/core/events";
import { originOf } from "../../src/core/provenance";
import { recordPr, refreshPrs, ticketPrs } from "../../src/core/prs";
import { MAX_LOG_LINES, RunLog, runLogAfter } from "../../src/core/runlog";
import { startRun } from "../../src/core/runs";
import { addTicket } from "../../src/core/tickets";
import { FakeGitHubClient, type GitHubClient } from "../../src/git/github";
import { tempDir } from "../helpers";

function withPr() {
  const db = openState(tempDir());
  const t = addTicket(db, { project: "site", title: "Add RSS" });
  const run = startRun(db, t.id, "implement");
  recordPr(db, { ticketId: t.id, runId: run.id, repo: "you/site", number: 7, url: "https://github.com/you/site/pull/7" });
  return { db, t, run };
}

describe("pull requests", () => {
  test("a merged PR is recorded once, with an event", async () => {
    const { db, t } = withPr();
    const github = new FakeGitHubClient();
    expect(await refreshPrs(db, github)).toEqual({ changed: 0, errors: [] });
    expect(ticketPrs(db, t.id)[0]?.state).toBe("open");

    github.states.set("you/site#7", "merged");
    expect(await refreshPrs(db, github)).toEqual({ changed: 1, errors: [] });
    expect(ticketPrs(db, t.id)[0]?.state).toBe("merged");
    expect(ticketEvents(db, t.id).at(-1)).toMatchObject({ kind: "pr.state", data: { repo: "you/site", number: 7, state: "merged" } });
    // Settled PRs aren't asked about again.
    expect(await refreshPrs(db, github)).toEqual({ changed: 0, errors: [] });
  });

  test("a PR GitHub won't answer for stays open", async () => {
    const { db, t } = withPr();
    const broken: GitHubClient = {
      createPullRequest: () => Promise.reject(new Error("unused")),
      pullRequestState: () => Promise.reject(new Error("HTTP 502")),
      mergeCommit: () => Promise.reject(new Error("unused")),
      getJson: () => Promise.reject(new Error("unused")),
      commentReview: () => Promise.reject(new Error("unused")),
      ownerReview: () => Promise.reject(new Error("unused")),
      closePullRequest: () => Promise.reject(new Error("unused")),
    };
    expect(await refreshPrs(db, broken)).toEqual({ changed: 0, errors: ["you/site#7: HTTP 502"] });
    expect(ticketPrs(db, t.id)[0]?.state).toBe("open");
  });
});

describe("merge commits (commit_origins)", () => {
  const SQUASH = "5".repeat(40);

  test("a squash-merged PR's merge commit is recorded as pr_merge for its ticket and run", async () => {
    const { db, t, run } = withPr();
    const github = new FakeGitHubClient();
    github.mergeCommits.set("you/site#7", SQUASH);
    await refreshPrs(db, github);
    expect(originOf(db, "you/site", SQUASH)).toBeNull();

    github.states.set("you/site#7", "merged");
    expect(await refreshPrs(db, github)).toEqual({ changed: 1, errors: [] });
    expect(originOf(db, "you/site", SQUASH)).toMatchObject({ ticket: t.id, run: run.id, kind: "pr_merge" });
    // Recorded once; not asked about again.
    github.mergeCommitErrors.set("you/site#7", new Error("should not be asked"));
    expect(await refreshPrs(db, github)).toEqual({ changed: 0, errors: [] });
  });

  test("a closed PR has no merge commit to record", async () => {
    const { db } = withPr();
    const github = new FakeGitHubClient();
    github.states.set("you/site#7", "closed");
    github.mergeCommitErrors.set("you/site#7", new Error("should not be asked"));
    expect(await refreshPrs(db, github)).toEqual({ changed: 1, errors: [] });
    expect(db.query("SELECT COUNT(*) AS n FROM commit_origins").get()).toEqual({ n: 0 });
  });

  test("a failed lookup keeps the merge and is tried again on the next poll", async () => {
    const { db, t } = withPr();
    const github = new FakeGitHubClient();
    github.states.set("you/site#7", "merged");
    github.mergeCommitErrors.set("you/site#7", new Error("HTTP 502"));
    expect(await refreshPrs(db, github)).toEqual({ changed: 1, errors: ["you/site#7: merge commit: HTTP 502"] });
    expect(ticketPrs(db, t.id)[0]?.state).toBe("merged");
    expect(originOf(db, "you/site", SQUASH)).toBeNull();

    github.mergeCommitErrors.delete("you/site#7");
    github.mergeCommits.set("you/site#7", SQUASH);
    expect(await refreshPrs(db, github)).toEqual({ changed: 0, errors: [] });
    expect(originOf(db, "you/site", SQUASH)).toMatchObject({ ticket: t.id, kind: "pr_merge" });
  });
});

describe("run log", () => {
  test("keeps lines in order and stops at the cap with a note", () => {
    const { db, run } = withPr();
    const log = new RunLog(db, run.id);
    for (let i = 0; i < MAX_LOG_LINES + 5; i++) log.add("output", `line ${i}`);
    const all = runLogAfter(db, run.id, 0, MAX_LOG_LINES + 10);
    expect(all).toHaveLength(MAX_LOG_LINES + 1);
    expect(all[0]?.line).toBe("line 0");
    expect(all.at(-1)).toMatchObject({ kind: "note", line: `log stopped after ${MAX_LOG_LINES} lines` });
    expect(runLogAfter(db, run.id, all[9]!.id, 2).map((l) => l.line)).toEqual(["line 10", "line 11"]);
  });
});
