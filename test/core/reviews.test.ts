import { describe, expect, test } from "bun:test";
import { ticketEvents } from "../../src/core/events";
import { Loop } from "../../src/core/loop";
import { getRun } from "../../src/core/runs";
import { addIdea, getTicket, sendBack, setSpec, transition } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge, stagedAgent, type ToyOptions } from "../fixtures";

const PLAN = { version: 2, stage: "plan", outcome: "success", summary: "One ticket.", children: [{ key: "hello", title: "Add hello.txt", body: "", paths: ["site/hello.txt"], accept: null, depends_on: [] }] };
const verdict = (stage: "plan_review" | "code_review", v: "approve" | "reject", comments: object[] = []) => ({ version: 2, stage, outcome: "success", summary: v === "approve" ? "Looks right." : "Not yet.", verdict: v, comments });
const COMMIT = "cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello";
const DONE = { version: 2, stage: "implement", outcome: "success", summary: "Added hello.txt." };

/** The toy Forge with reviews on, its ticket set aside or used, and a loop over a staged agent. */
async function forge(stages: Parameters<typeof stagedAgent>[0], opts: ToyOptions = {}) {
  const s = await makeToyForge({ reviews: ["plan", "code"], planner: "opus", reviewer: "opus-review", ...opts });
  const agent = stagedAgent(stages);
  const github = new FakeGitHubClient();
  const loop = new Loop({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github, maxAgents: () => 1 });
  /** An epic with a spec, queued for planning. */
  const epic = () => {
    transition(s.db, s.ticketId, "needs_you");
    const idea = addIdea(s.db, "Greet people.");
    setSpec(s.db, idea.id, { project: "toy", new_project: null, title: "Say hello", body: "Add hello.txt." });
    s.db.run("UPDATE tickets SET type = 'epic' WHERE id = ?", [idea.id]);
    return idea.id;
  };
  /** The toy ticket, back in the queue for the implement flow. */
  const ticket = () => {
    transition(s.db, s.ticketId, "needs_you");
    transition(s.db, s.ticketId, "queued");
    return s.ticketId;
  };
  const pushed = async () => (await git(s.origin, ["for-each-ref", "--format=%(refname)", "refs/heads/agent/"])).trim();
  return { ...s, agent, github, loop, epic, ticket, pushed };
}

describe("plan review", () => {
  test("an approved plan goes to the owner, reviewed on the reviewer's model with the plan in its prompt", async () => {
    const f = await forge({ plan: { result: PLAN }, plan_review: { script: "grep -q '^## The plan' .forge/prompt.md && grep -q 'site/hello.txt' .forge/prompt.md", result: verdict("plan_review", "approve") } });
    const id = f.epic();
    expect(await f.loop.runOnce()).toMatchObject({ state: "needs_you", reason: "plan ready: 1 ticket; the plan reviewer approved it" });
    expect(f.agent.runs.map((r) => r.model)).toEqual(["opus", "opus-review"]);
    expect(getTicket(f.db, id)?.plan).not.toBeNull();
  });

  test("a rejected plan goes back to the planner with the comments, and the second plan goes to the owner", async () => {
    const f = await forge({
      plan: { script: "if [ -f ../.forge-plan-runs ] && [ \"$(cat ../.forge-plan-runs)\" = 2 ]; then grep -q 'Split the work' .forge/prompt.md; fi", result: PLAN },
      plan_review: { result: [verdict("plan_review", "reject", [{ text: "Split the work." }]), verdict("plan_review", "approve")] },
    });
    const id = f.epic();
    expect(await f.loop.runOnce()).toMatchObject({ state: "queued", reason: "the plan reviewer asked for changes; trying again with its comments" });
    expect(getTicket(f.db, id)?.note).toBe("The plan reviewer asked for changes: Not yet.\n- Split the work.");
    // The planner's second run reads the comments (checked inside its sandbox), and the reviewer approves.
    expect(await f.loop.runOnce()).toMatchObject({ state: "needs_you", reason: "plan ready: 1 ticket; the plan reviewer approved it" });
  });

  test("rejected twice, it waits for the owner; the owner's Send back starts the count again", async () => {
    const f = await forge({ plan: { result: PLAN }, plan_review: { result: verdict("plan_review", "reject", [{ text: "Too big." }]) } });
    const id = f.epic();
    await f.loop.runOnce();
    expect(await f.loop.runOnce()).toMatchObject({ state: "needs_you", reason: "the plan reviewer rejected it again: Not yet." });
    sendBack(f.db, id, "Keep it to one file.");
    expect(await f.loop.runOnce()).toMatchObject({ state: "queued" });
  });
});

describe("code review", () => {
  test("an approved change is pushed, and the reviewer's comments are posted on the PR", async () => {
    const f = await forge({
      implement: { script: COMMIT, result: DONE },
      code_review: {
        script: "grep -q '^+hello' .forge/prompt.md && grep -q 'b/site/hello.txt' .forge/prompt.md",
        result: verdict("code_review", "approve", [{ file: "site/hello.txt", line: 1, text: "Fine greeting." }, { text: "Consider a newline." }]),
      },
    });
    const id = f.ticket();
    expect(await f.loop.runOnce()).toMatchObject({ state: "done" });
    expect(await f.pushed()).toBe(`refs/heads/agent/${id}`);
    expect(f.github.reviews).toHaveLength(1);
    expect(f.github.reviews[0]).toMatchObject({ repo: "you/site", number: 1, review: { comments: [{ path: "hello.txt", line: 1, body: "Fine greeting." }] } });
    expect(f.github.reviews[0]!.review.body).toContain("**Forge's code review** (approved): Looks right.");
    expect(f.github.reviews[0]!.review.body).toContain("- Consider a newline.");
    expect(f.agent.runs.map((r) => r.model)).toEqual(["sonnet", "opus-review"]);
  });

  test("a rejected change goes back to the implementer with the comments, and nothing is pushed until a review approves", async () => {
    const f = await forge({
      implement: { script: `if [ "$(cat ../.forge-implement-runs)" = 2 ]; then grep -q 'Say hello properly.' .forge/prompt.md; fi\n${COMMIT}`, result: DONE },
      code_review: { result: [verdict("code_review", "reject", [{ file: "site/hello.txt", line: 1, text: "Say hello properly." }]), verdict("code_review", "approve")] },
    });
    const id = f.ticket();
    const first = await f.loop.runOnce();
    expect(first).toMatchObject({ state: "queued", reason: "the code reviewer asked for changes; trying again with its comments" });
    expect(getRun(f.db, first!.runId)).toMatchObject({ stage: "implement", state: "failed", reason: "code review asked for changes" });
    expect(await f.pushed()).toBe("");
    expect(f.github.requests).toEqual([]);
    expect(getTicket(f.db, id)?.note).toBe("The code reviewer asked for changes: Not yet.\n- site/hello.txt:1: Say hello properly.");
    // The second attempt reads the comments (checked inside its sandbox) and is approved.
    expect(await f.loop.runOnce()).toMatchObject({ state: "done" });
    expect(await f.pushed()).toBe(`refs/heads/agent/${id}`);
  });

  test("rejected twice, it waits for the owner, still unpushed", async () => {
    const f = await forge({ implement: { script: COMMIT, result: DONE }, code_review: { result: verdict("code_review", "reject") } });
    f.ticket();
    await f.loop.runOnce();
    expect(await f.loop.runOnce()).toMatchObject({ state: "needs_you", reason: "the code reviewer rejected it again: Not yet." });
    expect(await f.pushed()).toBe("");
  });

  test("a review that doesn't finish doesn't hold the change back; the PR says so", async () => {
    const f = await forge({ implement: { script: COMMIT, result: DONE }, code_review: { result: { version: 2, stage: "code_review", outcome: "failed", summary: "Couldn't read the diff." } } });
    f.ticket();
    expect(await f.loop.runOnce()).toMatchObject({ state: "done" });
    expect(f.github.reviews[0]?.review.body).toBe("Forge's code review didn't finish: the agent reported failed: Couldn't read the diff.");
    expect(ticketEvents(f.db, f.ticketId).filter((e) => e.kind === "review.posted")).toHaveLength(1);
  });

  test("with reviews off, nothing extra runs", async () => {
    const f = await forge({ implement: { script: COMMIT, result: DONE } }, { reviews: [] });
    f.ticket();
    expect(await f.loop.runOnce()).toMatchObject({ state: "done" });
    expect(f.agent.runs).toHaveLength(1);
    expect(f.github.reviews).toEqual([]);
  });
});
