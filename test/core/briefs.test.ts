import { describe, expect, test } from "bun:test";
import { openState, type Db } from "../../src/core/db";
import { openEpicPrIfDone } from "../../src/core/epics";
import { recordEvent, ticketEvents } from "../../src/core/events";
import { backPressure } from "../../src/core/focus";
import { claimNext, Loop } from "../../src/core/loop";
import { recordPr } from "../../src/core/prs";
import { parseResult } from "../../src/core/result";
import { startRun } from "../../src/core/runs";
import { setReviewBudget } from "../../src/core/settings";
import { markSeen, unseenSummary, writeSummary } from "../../src/core/summaries";
import { addIdea, addTicket, transition } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { board, ticketDetail } from "../../src/server/views";
import { makeToyForge, stagedAgent, type ToyOptions } from "../fixtures";
import { tempDir } from "../helpers";

const BRIEF = { changed: "Adds hello.txt with a greeting.", risks: "None: a new file.", check: "site/hello.txt:1, the greeting's text.", recommendation: "Merge: it's what the ticket asked." };
const COMMIT = "cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello";
const DONE = { version: 2, stage: "implement", outcome: "success", summary: "Added hello.txt." };

async function run(stages: Parameters<typeof stagedAgent>[0], opts: ToyOptions) {
  const s = await makeToyForge({ reviewer: "opus-review", ...opts });
  transition(s.db, s.ticketId, "needs_you");
  transition(s.db, s.ticketId, "queued");
  const agent = stagedAgent(stages);
  const github = new FakeGitHubClient();
  const loop = new Loop({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github, maxAgents: () => 1 });
  const outcome = await loop.runOnce();
  return { ...s, agent, github, outcome };
}

describe("briefs", () => {
  test("code review writes the brief in the same run; it heads the PR and shows on the decision", async () => {
    const r = await run(
      { implement: { script: COMMIT, result: DONE }, code_review: { result: { version: 2, stage: "code_review", outcome: "success", summary: "Fine.", verdict: "approve", comments: [], brief: BRIEF } } },
      { reviews: ["code"] },
    );
    expect(r.outcome).toMatchObject({ state: "done" });
    // Two runs only: no separate brief run when the review wrote one.
    expect(r.agent.runs.map((x) => x.model)).toEqual(["sonnet", "opus-review"]);
    expect(r.github.requests[0]!.body).toContain("## Brief\n\n**What changed.** Adds hello.txt with a greeting.");
    expect(r.github.requests[0]!.body).toContain("**What to check.** site/hello.txt:1, the greeting's text.");
    expect(ticketDetail(r.db, r.home, r.ticketId)?.brief).toEqual({ ...BRIEF, by: "code_review" });
  });

  test("with code review off, the brief comes from its own read-only run when reviews include brief", async () => {
    const r = await run({ implement: { script: COMMIT, result: DONE }, brief: { result: { version: 2, stage: "brief", outcome: "success", summary: "A greeting.", brief: BRIEF } } }, { reviews: ["brief"] });
    expect(r.outcome).toMatchObject({ state: "done" });
    expect(r.agent.runs.map((x) => x.model)).toEqual(["sonnet", "opus-review"]);
    expect(ticketDetail(r.db, r.home, r.ticketId)?.brief).toMatchObject({ by: "brief", recommendation: BRIEF.recommendation });
  });

  test("a brief that won't come is logged and never holds the change back", async () => {
    const r = await run({ implement: { script: COMMIT, result: DONE }, brief: { result: { version: 2, stage: "brief", outcome: "success", summary: "x" } } }, { reviews: ["brief"] });
    expect(r.outcome).toMatchObject({ state: "done" });
    expect(r.github.requests).toHaveLength(1);
    expect(ticketEvents(r.db, r.ticketId).find((e) => e.kind === "brief.failed")?.data.reason).toContain('"brief" is required');
  });

  test("with no reviews at all, nothing extra runs and there's no brief", async () => {
    const r = await run({ implement: { script: COMMIT, result: DONE } }, { reviews: [] });
    expect(r.agent.runs).toHaveLength(1);
    expect(ticketDetail(r.db, r.home, r.ticketId)?.brief).toBeNull();
  });

  test("an epic's PR carries its tickets' briefs, and the epic gets them as its brief", async () => {
    const db = openState(tempDir());
    const epic = addIdea(db, "Greet people.");
    db.run("UPDATE tickets SET type = 'epic', state = 'done' WHERE id = ?", [epic.id]);
    for (const n of [1, 2]) {
      const k = addTicket(db, { project: "toy", title: `Part ${n}` });
      db.run("UPDATE tickets SET parent_id = ?, state = 'done' WHERE id = ?", [epic.id, k.id]);
      const run = startRun(db, k.id, "implement");
      recordEvent(db, { kind: "epic.merged", ticketId: k.id, runId: run.id, data: { repo: "you/site", defaultBranch: "main" } });
      recordEvent(db, { kind: "brief", ticketId: k.id, runId: run.id, data: { ...BRIEF, changed: `Part ${n} changes.`, by: "brief" } });
    }
    const github = new FakeGitHubClient();
    await openEpicPrIfDone(db, github, epic.id, startRun(db, epic.id, "plan").id);
    expect(github.requests[0]!.body).toContain("### Briefs");
    expect(github.requests[0]!.body).toContain("- What changed: Part 2 changes.");
    expect(ticketEvents(db, epic.id).find((e) => e.kind === "brief")?.data.changed).toMatch(/#\d+: Part 1 changes\.\n#\d+: Part 2 changes\./);
  });

  test("result.json: the brief stage needs a brief; code review's is optional but checked", () => {
    expect(parseResult(JSON.stringify({ version: 2, stage: "brief", outcome: "success", summary: "s", brief: BRIEF }), "brief")).toMatchObject({ ok: true, value: { brief: BRIEF } });
    expect(parseResult(JSON.stringify({ version: 2, stage: "brief", outcome: "success", summary: "s", brief: { changed: "x" } }), "brief")).toMatchObject({ ok: false });
    const review = (brief?: object) => JSON.stringify({ version: 2, stage: "code_review", outcome: "success", summary: "s", verdict: "approve", comments: [], ...(brief !== undefined && { brief }) });
    expect(parseResult(review(), "code_review")).toMatchObject({ ok: true });
    expect(parseResult(review({ changed: "", risks: "r", check: "c", recommendation: "m" }), "code_review")).toEqual({ ok: false, errors: [`"brief.changed" must be a non-empty string`] });
  });
});

describe("back-pressure", () => {
  /** n stopped tickets waiting on the owner, each about 3 minutes in the focus queue. */
  function waiting(db: Db, n: number) {
    for (let i = 0; i < n; i++) {
      const t = addTicket(db, { project: "site", title: `stuck ${i}` });
      transition(db, t.id, "running");
      startRun(db, t.id, "implement");
      transition(db, t.id, "needs_you", "check failed");
    }
  }

  test("past the days of review budget, a new epic waits and says why, while a ticket still starts", async () => {
    const s = await makeToyForge();
    transition(s.db, s.ticketId, "needs_you");
    waiting(s.db, 3);
    const epic = addIdea(s.db, "Search.");
    s.db.run("UPDATE tickets SET type = 'epic', project = 'toy', spec = '{}' WHERE id = ?", [epic.id]);
    const ticket = addTicket(s.db, { project: "toy", title: "a ticket" });
    const claim = () => claimNext(s.db, { ...s.config, sandboxes: 5 }, () => 5);

    // No budget set: no back-pressure.
    expect(backPressure(s.db, new Date(), 5)).toBeNull();
    setReviewBudget(s.db, 5, 1);
    const why = backPressure(s.db, new Date(), 5);
    expect(why).toContain("more than 1 day of your 5-minute daily review budget, so new epics wait");
    expect(board(s.db, s.home, 5).machine.epics_held).toBe(why);
    // The epic is older in the queue, but the ticket is what starts.
    expect(claim()?.id).toBe(ticket.id);
    expect(claim()).toBeNull();
    setReviewBudget(s.db, 60, 1);
    expect(claim()?.id).toBe(epic.id);
  });

  test("the budget is checked when it's set", () => {
    const db = openState(tempDir());
    expect(() => setReviewBudget(db, 0, 2)).toThrow("whole number of minutes");
    expect(() => setReviewBudget(db, 30, 0)).toThrow("from 1 to 30");
  });
});

describe("daily summaries", () => {
  const MORNING = new Date("2026-12-10T07:00:00.000Z");

  test("written only when something changed since the last one", () => {
    const db = openState(tempDir());
    expect(writeSummary(db, "morning", MORNING, 3)).toBeNull();
    // Overnight a ticket shipped, its PR merged, and another stopped.
    const shippedT = addTicket(db, { project: "site", title: "Add an RSS feed" }, new Date("2026-12-10T01:00:00Z"));
    transition(db, shippedT.id, "running", undefined, new Date("2026-12-10T01:00:00Z"));
    const run = startRun(db, shippedT.id, "implement");
    transition(db, shippedT.id, "done", undefined, new Date("2026-12-10T02:00:00Z"));
    recordPr(db, { ticketId: shippedT.id, runId: run.id, repo: "you/site", number: 31, url: "u" });
    // As the PR poll records a merge.
    db.run("UPDATE prs SET state = 'merged' WHERE number = 31");
    recordEvent(db, { kind: "pr.state", ticketId: shippedT.id, data: { repo: "you/site", number: 31, state: "merged" } }, new Date("2026-12-10T03:00:00Z"));
    const stopped = addTicket(db, { project: "site", title: "Fix the drain test" }, new Date("2026-12-10T04:00:00Z"));
    transition(db, stopped.id, "running", undefined, new Date("2026-12-10T04:00:00Z"));
    startRun(db, stopped.id, "implement");
    transition(db, stopped.id, "needs_you", "check failed", new Date("2026-12-10T05:00:00Z"));

    const m = writeSummary(db, "morning", MORNING, 3)!;
    expect(m.sections.map((x) => x.heading)).toEqual(["Overnight", "Needs you", "Stuck"]);
    expect(m.sections[0]!.lines).toContain(`Merged: you/site #31, #${shippedT.id} Add an RSS feed`);
    expect(m.sections[0]!.lines).toContain(`Waiting on you: #${stopped.id} Fix the drain test: check failed`);
    expect(m.sections[1]!.lines[0]).toMatch(/^1 decision, about \d+ min in all/);

    // Nothing new since the morning: no evening summary.
    expect(writeSummary(db, "evening", new Date("2026-12-10T18:00:00Z"), 3)).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM summaries").get()).toEqual({ n: 1 });
  });

  test("the evening says what shipped and what's still open; seen ones leave Needs you", () => {
    const db = openState(tempDir());
    const t = addTicket(db, { project: "site", title: "Dark mode" }, new Date("2026-12-10T09:00:00Z"));
    transition(db, t.id, "running", undefined, new Date("2026-12-10T09:00:00Z"));
    transition(db, t.id, "done", undefined, new Date("2026-12-10T10:00:00Z"));
    const e = writeSummary(db, "evening", new Date("2026-12-10T18:00:00Z"), 3)!;
    expect(e.sections).toEqual([
      { heading: "Shipped today", lines: ["1 ticket finished"] },
      { heading: "Still open", lines: ["0 running, 0 queued.", "Nothing needs you."] },
    ]);
    expect(unseenSummary(db)?.id).toBe(e.id);
    markSeen(db, e.id);
    expect(unseenSummary(db)).toBeNull();
  });
});
