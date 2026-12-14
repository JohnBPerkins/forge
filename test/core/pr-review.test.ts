import { describe, expect, test } from "bun:test";
import { FakeAgent } from "../../src/agents/fake";
import { ticketEvents } from "../../src/core/events";
import { runTicket } from "../../src/core/flow";
import { addDraft, decidePr, listDrafts, mergePrs, mergeReadiness, removeDraft, reviewNote, type PrDecision } from "../../src/core/pr-review";
import { ticketPrs } from "../../src/core/prs";
import { ticketDiff } from "../../src/core/review";
import { getTicket, transition } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import type { GitHubUserAuth } from "../../src/git/github-user";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge } from "../fixtures";

const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] };
const HELLO = 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "add hello"';

/** The owner's sign-in, signed in or not. */
const owner = (signedIn: boolean) => ({ token: async () => (signedIn ? "ghu_owner" : null) }) as unknown as GitHubUserAuth;

/** A toy ticket run to an open PR through the real flow, with fakes for the sandbox, agent and GitHub. */
async function shipped() {
  const s = await makeToyForge();
  const github = new FakeGitHubClient();
  const runner = new FakeRunner([s.home]);
  const out = await runTicket({ db: s.db, home: s.home, config: s.config, runner, agent: new FakeAgent({ script: HELLO, result: SUCCESS }), github }, s.ticketId);
  expect(out.state).toBe("done");
  const pr = ticketPrs(s.db, s.ticketId)[0]!;
  github.responses.set(`/repos/you/site/pulls/${pr.number}`, { head: { ref: `agent/${s.ticketId}` }, base: { ref: "main" } });
  const decide = (d: Partial<PrDecision>, signedIn = true) => decidePr({ db: s.db, home: s.home, github, user: owner(signedIn) }, s.ticketId, { action: "approve", note: "", comments: [], ...d }, "owner@example.com");
  return { ...s, github, runner, pr, decide };
}

/** What GitHub says about the shipped PR: by default open, mergeable, approved at its head `abc123`, with its check passed. */
function onGitHub(r: Awaited<ReturnType<typeof shipped>>, over: { pr?: Record<string, unknown>; reviews?: unknown[]; checks?: unknown[] } = {}) {
  const n = r.pr.number;
  r.github.responses.set(`/repos/you/site/pulls/${n}`, { state: "open", merged: false, draft: false, mergeable: true, head: { sha: "abc123", ref: `agent/${r.ticketId}` }, base: { ref: "main" }, ...over.pr });
  r.github.responses.set(`/repos/you/site/pulls/${n}/reviews?per_page=100`, over.reviews ?? [{ id: 1, state: "APPROVED", submitted_at: "2026-12-14T10:00:00Z", commit_id: "abc123", user: { login: "owner-gh" } }]);
  r.github.responses.set("/repos/you/site/commits/abc123/check-runs?per_page=100", { check_runs: over.checks ?? [{ name: "test", status: "completed", conclusion: "success" }] });
}

describe("reviewNote", () => {
  test("the owner's note, then each comment with where it is in the run folder", () => {
    const note = reviewNote(" Close, but the feed needs a date. ", [
      { repo: "you/site", path: "src/feed.ts", line: 7, side: "RIGHT", body: "Add pubDate here." },
      { repo: "you/site", path: "src/feed.ts", line: 9, start_line: 3, side: "RIGHT", body: "Escape the titles." },
      { repo: "you/site", path: "src/old.ts", line: 2, side: "LEFT", body: "Keep this check." },
    ], () => "site");
    expect(note).toBe(
      "Close, but the feed needs a date.\n\nComments on the pull request:\n- site/src/feed.ts, line 7: Add pubDate here.\n- site/src/feed.ts, lines 3-9: Escape the titles.\n- site/src/old.ts, line 2 of the old version: Keep this check.",
    );
  });
});

describe("draft comments", () => {
  test("are kept until a decision sends them, then cleared; only the fields GitHub takes are sent", async () => {
    const r = await shipped();
    const a = addDraft(r.db, r.ticketId, { repo: "you/site", path: "hello.txt", line: 1, side: "RIGHT", body: "  Use HELLO.  " }, new Date("2026-12-06T10:00:00Z"));
    const b = addDraft(r.db, r.ticketId, { repo: "you/site", path: "hello.txt", line: 3, start_line: 1, side: "RIGHT", body: "And here." });
    expect(listDrafts(r.db, r.ticketId)).toEqual([
      { id: a.id, repo: "you/site", path: "hello.txt", line: 1, side: "RIGHT", body: "Use HELLO.", at: "2026-12-06T10:00:00.000Z" },
      { id: b.id, repo: "you/site", path: "hello.txt", line: 3, start_line: 1, side: "RIGHT", body: "And here.", at: b.at },
    ]);
    removeDraft(r.db, r.ticketId, b.id);
    await r.decide({ action: "send_back", note: "Louder.", comments: listDrafts(r.db, r.ticketId) });
    expect(r.github.ownerReviews[0]!.review.comments).toEqual([{ path: "hello.txt", line: 1, side: "RIGHT", body: "Use HELLO." }]);
    expect(listDrafts(r.db, r.ticketId)).toEqual([]);
    expect(getTicket(r.db, r.ticketId)!.note).toContain("- site/hello.txt, line 1: Use HELLO.");
  });

  test("must be on a line of one of the ticket's open PRs", async () => {
    const r = await shipped();
    expect(() => addDraft(r.db, r.ticketId, { repo: "you/other", path: "a", line: 1, side: "RIGHT", body: "x" })).toThrow("no open pull request here");
    expect(() => addDraft(r.db, r.ticketId, { repo: "you/site", path: "a", line: 1, side: "RIGHT", body: " " })).toThrow("some text");
    expect(listDrafts(r.db, r.ticketId)).toEqual([]);
  });
});

describe("decidePr", () => {
  test("approve submits the owner's approval, as them, for the head they saw", async () => {
    const r = await shipped();
    const head = (await git(r.origin, ["rev-parse", `agent/${r.ticketId}`])).trim();
    const t = await r.decide({ action: "approve", heads: { "you/site": head }, comments: [{ repo: "you/site", path: "hello.txt", line: 1, side: "RIGHT", body: "Nice." }] });
    expect(t.state).toBe("done");
    expect(r.github.ownerReviews).toEqual([
      { repo: "you/site", number: r.pr.number, as: "owner", review: { event: "APPROVE", body: "Approved in Forge.", commit_id: head, comments: [{ path: "hello.txt", line: 1, side: "RIGHT", body: "Nice." }] } },
    ]);
    expect(ticketEvents(r.db, r.ticketId).at(-1)).toMatchObject({ kind: "pr.reviewed", data: { action: "approve", as: "owner", by: "owner@example.com" } });
    // It's marked reviewed, so "since your last review" starts here.
    expect((await ticketDiff({ db: r.db, home: r.home, github: r.github }, r.ticketId)).reviewed_at).not.toBeNull();
  });

  test("approving without the owner's GitHub sign-in is refused", async () => {
    const r = await shipped();
    await expect(r.decide({ action: "approve" }, false)).rejects.toThrow("your own GitHub sign-in");
    expect(r.github.ownerReviews).toEqual([]);
  });

  test("send back: the comments reach the next run's prompt, which carries on from the PR and updates it", async () => {
    const r = await shipped();
    const t = await r.decide({ action: "send_back", note: "Say it louder.", comments: [{ repo: "you/site", path: "hello.txt", line: 1, side: "RIGHT", body: "Use HELLO." }] });
    expect(t).toMatchObject({ state: "queued", note: "Say it louder.\n\nComments on the pull request:\n- site/hello.txt, line 1: Use HELLO." });
    expect(r.github.ownerReviews[0]).toMatchObject({ as: "owner", review: { event: "REQUEST_CHANGES", body: "Say it louder." } });

    // The next run: the agent sees the note, and its working copy already has the PR's commit.
    transition(r.db, r.ticketId, "running");
    const agent = new FakeAgent({ script: 'test -f site/hello.txt && cp .forge/prompt.md site/prompt-seen.md && cd site && echo HELLO > loud.txt && git add -A && git commit -qm "louder"', result: SUCCESS });
    const out = await runTicket({ db: r.db, home: r.home, config: r.config, runner: r.runner, agent, github: r.github }, r.ticketId);
    expect(out).toMatchObject({ state: "done" });
    const prompt = await git(r.origin, ["show", `agent/${r.ticketId}:prompt-seen.md`]);
    expect(prompt).toContain("- site/hello.txt, line 1: Use HELLO.");
    expect(await git(r.origin, ["log", "--format=%s", `main..agent/${r.ticketId}`])).toBe("louder\nadd hello\n");
    // The same PR, updated.
    expect(ticketPrs(r.db, r.ticketId).map((p) => p.number)).toEqual([r.pr.number]);
    const since = await ticketDiff({ db: r.db, home: r.home, github: r.github }, r.ticketId, "since");
    expect(since.repos[0]!.files.map((f) => f.path).sort()).toEqual(["loud.txt", "prompt-seen.md"]);
  });

  test("send back without the owner's sign-in comments as the App", async () => {
    const r = await shipped();
    await r.decide({ action: "send_back", note: "Again." }, false);
    expect(r.github.ownerReviews[0]).toMatchObject({ as: "app", review: { event: "COMMENT" } });
    expect(getTicket(r.db, r.ticketId)!.state).toBe("queued");
  });

  test("reject closes the PR and the ticket", async () => {
    const r = await shipped();
    const t = await r.decide({ action: "reject", note: "Not needed." }, false);
    expect(t).toMatchObject({ state: "closed", reason: "Rejected by owner@example.com" });
    expect(r.github.closed).toEqual([`you/site#${r.pr.number}`]);
    expect(ticketPrs(r.db, r.ticketId)[0]!.state).toBe("closed");
    await expect(r.decide({ action: "approve" })).rejects.toThrow("no open pull request");
  });

  test("a PR merged on GitHub since Forge last looked isn't sent back, reviewed or closed", async () => {
    for (const action of ["send_back", "approve", "reject"] as const) {
      const r = await shipped();
      r.github.states.set(`you/site#${r.pr.number}`, "merged");
      await expect(r.decide({ action, note: "Again." })).rejects.toThrow(`you/site#${r.pr.number} was already merged on GitHub`);
      expect(r.github.ownerReviews).toEqual([]);
      expect(r.github.closed).toEqual([]);
      expect(getTicket(r.db, r.ticketId)!.state).toBe("done");
      // Recorded, so it leaves Needs you now rather than at the next poll.
      expect(ticketPrs(r.db, r.ticketId)[0]!.state).toBe("merged");
    }
  });

  test("merge: as the owner, of the head Forge checked; the PR leaves Needs you at once", async () => {
    const r = await shipped();
    onGitHub(r);
    const t = await mergePrs({ db: r.db, home: r.home, github: r.github, user: owner(true) }, r.ticketId, "owner@example.com");
    expect(t.state).toBe("done");
    expect(r.github.merged).toEqual([{ repo: "you/site", number: r.pr.number, sha: "abc123" }]);
    expect(ticketPrs(r.db, r.ticketId)[0]!.state).toBe("merged");
    expect(ticketEvents(r.db, r.ticketId).at(-1)).toMatchObject({ kind: "pr.state", data: { state: "merged", by: "owner@example.com" } });
  });

  test("merge waits for an approval at the head, no changes asked for, no conflicts and every check passed", async () => {
    let id = 0;
    const approved = (commit_id: string, state = "APPROVED", login = "owner-gh") => ({ id: ++id, state, submitted_at: "2026-12-14T10:00:00Z", commit_id, user: { login } });
    const check = (status: string, conclusion: string | null, name = "test") => ({ name, status, conclusion });
    const cases: [Parameters<typeof onGitHub>[1], string][] = [
      [{ reviews: [] }, "isn't approved at its latest commit"],
      [{ reviews: [approved("old456")] }, "isn't approved at its latest commit"],
      [{ reviews: [approved("abc123"), approved("abc123", "CHANGES_REQUESTED", "other")] }, "other asked for changes"],
      [{ checks: [] }, "no checks have reported"],
      [{ checks: [check("completed", "success"), check("in_progress", null, "security-sandboxes")] }, "waiting for security-sandboxes"],
      [{ checks: [check("completed", "failure")] }, "test failed"],
      [{ pr: { mergeable: false } }, "conflicts with its base branch"],
      [{ pr: { mergeable: null } }, "still working out whether"],
      [{ pr: { draft: true } }, "is a draft"],
    ];
    // One shipped PR for every case: a refused merge changes nothing, and a run per case is too slow for CI.
    const r = await shipped();
    for (const [over, why] of cases) {
      onGitHub(r, over);
      await expect(mergePrs({ db: r.db, home: r.home, github: r.github, user: owner(true) }, r.ticketId, "owner@example.com")).rejects.toThrow(why);
      expect((await mergeReadiness(r.github, ticketPrs(r.db, r.ticketId))).ready).toBe(false);
      expect(r.github.merged).toEqual([]);
      expect(ticketPrs(r.db, r.ticketId)[0]!.state).toBe("open");
    }
  });

  test("merge needs the owner's own GitHub sign-in; the App never merges", async () => {
    const r = await shipped();
    onGitHub(r);
    await expect(mergePrs({ db: r.db, home: r.home, github: r.github, user: owner(false) }, r.ticketId, "owner@example.com")).rejects.toThrow("your own GitHub sign-in");
    await expect(mergePrs({ db: r.db, home: r.home, github: r.github, user: null }, r.ticketId, "owner@example.com")).rejects.toThrow("your own GitHub sign-in");
    expect(r.github.merged).toEqual([]);
  });

  test("bad comments and unknown actions are refused before anything is posted", async () => {
    const r = await shipped();
    await expect(r.decide({ action: "send_back", comments: [{ repo: "you/other", path: "a", line: 1, side: "RIGHT", body: "x" }] })).rejects.toThrow("no open pull request here");
    await expect(r.decide({ action: "send_back", comments: [{ repo: "you/site", path: "a", line: 0, side: "RIGHT", body: "x" }] })).rejects.toThrow("each comment needs");
    await expect(r.decide({ action: "send_back", comments: [{ repo: "you/site", path: "a", line: 2, start_line: 5, side: "RIGHT", body: "x" }] })).rejects.toThrow("range");
    await expect(r.decide({ action: "merge" as "approve" })).rejects.toThrow("unknown action");
    expect(r.github.ownerReviews).toEqual([]);
  });
});
