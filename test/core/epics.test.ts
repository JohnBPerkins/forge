import { describe, expect, test } from "bun:test";
import { FakeAgent, type FakeAgentScript } from "../../src/agents/fake";
import { approveEpic, EpicError, epicSpend, runPlan } from "../../src/core/epics";
import { claimNext, Loop } from "../../src/core/loop";
import { getRun } from "../../src/core/runs";
import { addIdea, dependsOn, getTicket, listTickets, pathsOf, planOf, sendBack, setSpec, transition } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge, type ToyOptions } from "../fixtures";

const SPEC = { project: "toy", new_project: null, title: "RSS feed", body: "Serve /feed.xml with every post." };
const child = (key: string, over: object = {}) => ({ key, title: `Do ${key}`, body: `Body of ${key}.`, paths: [`site/${key}.ts`], accept: `test -f site/${key}.ts`, depends_on: [], ...over });
const planResult = (children: object[]) => ({ version: 2, stage: "plan", outcome: "success", summary: "A plan.", children });

/** The toy Forge with an epic made from an idea by intake, in `state`. Its own toy ticket is set aside. */
async function epicIn(state: "queued" | "running", opts: ToyOptions = {}) {
  const s = await makeToyForge({ planner: "opus", ...opts });
  transition(s.db, s.ticketId, "needs_you");
  const idea = addIdea(s.db, "An RSS feed for the site.");
  setSpec(s.db, idea.id, SPEC);
  s.db.run("UPDATE tickets SET type = 'epic' WHERE id = ?", [idea.id]);
  if (state === "running") transition(s.db, idea.id, "running");
  const deps = (agent: FakeAgent) => ({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github: new FakeGitHubClient() });
  return { ...s, epicId: idea.id, deps };
}

async function planned(children: object[], script: Partial<FakeAgentScript> = {}, opts: ToyOptions = {}) {
  const s = await epicIn("running", opts);
  const agent = new FakeAgent({ result: planResult(children), ...script });
  const outcome = await runPlan(s.deps(agent), s.epicId);
  return { ...s, agent, outcome, epic: getTicket(s.db, s.epicId)! };
}

describe("planning an epic", () => {
  test("the planner reads the spec and the idea, on its model, and the plan waits for the owner", async () => {
    // Checked inside the sandbox: the prompt has the spec, then the idea, and the project's repo is there to read.
    const r = await planned([child("feed"), child("route", { depends_on: ["feed"] })], {
      script: "grep -q 'Serve /feed.xml with every post.' .forge/prompt.md && grep -q '## The idea it came from' .forge/prompt.md && test -d site/.git",
    });
    expect(r.outcome).toMatchObject({ state: "needs_you", reason: "plan ready: 2 tickets" });
    expect(r.agent.runs[0]?.model).toBe("opus");
    expect(getRun(r.db, r.outcome.runId)?.stage).toBe("plan");
    expect(planOf(r.epic)?.map((c) => c.key)).toEqual(["feed", "route"]);
  });

  test("a plan bigger than the epic's limit says the rest will wait", async () => {
    const r = await planned([child("a"), child("b"), child("c")], {}, { limitsExtra: "  child_tickets_per_epic: 2\n" });
    expect(r.outcome.reason).toBe("plan ready: 3 tickets (the epic's limit is 2; the rest will wait for you)");
  });

  test("a plan with paths outside the project's repos can't be used", async () => {
    const r = await planned([child("a", { paths: ["other/x.ts"] })]);
    expect(r.outcome).toMatchObject({ state: "needs_you" });
    expect(r.outcome.reason).toContain(`"a" declares paths outside the project's repos (site): other/x.ts`);
    expect(r.epic.plan).toBeNull();
  });

  test("a planner that can't plan leaves the epic waiting with its reason", async () => {
    const r = await planned([], { result: { version: 2, stage: "plan", outcome: "needs_input", summary: "x", notes: "Atom or RSS?" } });
    expect(r.outcome).toMatchObject({ state: "needs_you", reason: "the agent reported needs_input: Atom or RSS?" });
  });
});

describe("approving an epic", () => {
  test("queues its children in dependency order, with their paths, dependencies and acceptance commands", async () => {
    // Listed out of order: "route" depends on "feed".
    const r = await planned([child("route", { depends_on: ["feed"] }), child("feed")]);
    const kids = approveEpic(r.db, r.home, r.epicId);
    expect(kids.map((k) => [k.title, k.state, k.parent_id])).toEqual([
      ["Do feed", "queued", r.epicId],
      ["Do route", "queued", r.epicId],
    ]);
    expect(dependsOn(kids[1]!)).toEqual([kids[0]!.id]);
    expect(pathsOf(kids[0]!)).toEqual(["site/feed.ts"]);
    expect(kids[0]).toMatchObject({ type: "ticket", project: "toy", accept: "test -f site/feed.ts", body: "Body of feed." });
    expect(getTicket(r.db, r.epicId)).toMatchObject({ state: "done", reason: "approved: 2 tickets queued" });
  });

  test("children over the epic's limit wait in Needs you", async () => {
    const r = await planned([child("a"), child("b"), child("c")], {}, { limitsExtra: "  child_tickets_per_epic: 2\n" });
    const kids = approveEpic(r.db, r.home, r.epicId);
    expect(kids.map((k) => k.state)).toEqual(["queued", "queued", "needs_you"]);
    expect(kids[2]?.reason).toBe(`over epic #${r.epicId}'s limit of 2 tickets; queue it if you want it`);
    expect(getTicket(r.db, r.epicId)?.reason).toBe("approved: 2 tickets queued, 1 waiting for you");
  });

  test("only an epic with a plan waiting can be approved", async () => {
    const s = await epicIn("queued");
    expect(() => approveEpic(s.db, s.home, s.epicId)).toThrow(EpicError);
    expect(() => approveEpic(s.db, s.home, s.ticketId)).toThrow("isn't an epic");
  });

  test("a sent-back epic returns to the planner with the owner's note", async () => {
    const r = await planned([child("a")]);
    sendBack(r.db, r.epicId, "Split the route into its own ticket.");
    const agent = new FakeAgent({ script: "grep -q 'Split the route into its own ticket.' .forge/prompt.md", result: planResult([child("a"), child("route")]) });
    const loop = new Loop({ ...r.deps(agent), maxAgents: () => 1 });
    const o = await loop.runOnce();
    expect(o).toMatchObject({ state: "needs_you", reason: "plan ready: 2 tickets" });
    expect(getRun(r.db, o!.runId)?.stage).toBe("plan");
  });
});

describe("running an approved epic's children", () => {
  test("a child waits until what it depends on is done", async () => {
    const r = await planned([child("feed"), child("route", { depends_on: ["feed"] })]);
    const [feed, route] = approveEpic(r.db, r.home, r.epicId);
    const claim = () => claimNext(r.db, { ...r.config, sandboxes: 5 }, () => 5);
    expect(claim()?.id).toBe(feed!.id);
    expect(claim()).toBeNull(); // route waits for feed
    transition(r.db, feed!.id, "done");
    expect(claim()?.id).toBe(route!.id);
  });

  test("once the epic's spend reaches its limit, queued children wait for the owner", async () => {
    const r = await planned([child("a")], {}, { limitsExtra: "  spend_per_epic_usd: 1\n" });
    const [a] = approveEpic(r.db, r.home, r.epicId);
    r.db.run(
      "INSERT INTO spend (at, project, ticket_id, run_id, stage, model, api_cost_usd) VALUES (?, 'toy', ?, ?, 'plan', 'opus', 1.25)",
      [new Date().toISOString(), r.epicId, r.outcome.runId],
    );
    expect(epicSpend(r.db, r.epicId)).toBe(1.25);
    expect(claimNext(r.db, r.config, () => 5, () => [], () => 1)).toBeNull();
    expect(getTicket(r.db, a!.id)).toMatchObject({ state: "needs_you", reason: `epic #${r.epicId} has spent $1.25 of its $1 limit` });
    expect(listTickets(r.db, "running")).toEqual([]);
  });
});

test("end to end: an idea becomes an epic, its plan is approved, and its ticket ships as a PR", async () => {
  const s = await makeToyForge({ planner: "opus" });
  transition(s.db, s.ticketId, "needs_you"); // the toy ticket isn't part of this
  const json = (o: object) => `'${JSON.stringify(o)}'`;
  const intakeJson = json({ version: 2, stage: "intake", outcome: "success", summary: "A greeting.", spec: { project: "toy", new_project: null, title: "Say hello", body: "Add hello.txt." } });
  const planJson = json(planResult([child("hello", { paths: ["site/hello.txt"], accept: 'test "$(cat site/hello.txt)" = hello' })]));
  const doneJson = json({ version: 2, stage: "implement", outcome: "success", summary: "Added hello.txt." });
  // One scripted agent for every stage: it answers by the prompt it was given.
  const agent = new FakeAgent({
    script: [
      `if grep -q '^# Turn an idea into a spec' .forge/prompt.md; then printf %s ${intakeJson} > .forge/result.json`,
      `elif grep -q '^# Plan an epic' .forge/prompt.md; then printf %s ${planJson} > .forge/result.json`,
      `else cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello && cd .. && printf %s ${doneJson} > .forge/result.json; fi`,
    ].join("\n"),
  });
  const github = new FakeGitHubClient();
  const loop = new Loop({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github, maxAgents: () => 1 });
  const idea = addIdea(s.db, "Greet people.");

  expect(await loop.runOnce()).toMatchObject({ state: "queued", reason: "spec ready for toy; planning next" });
  expect(await loop.runOnce()).toMatchObject({ state: "needs_you", reason: "plan ready: 1 ticket" });
  // The first of the owner's two approvals.
  const [kid] = approveEpic(s.db, s.home, idea.id);
  expect(await loop.runOnce()).toMatchObject({ state: "done" });
  expect(getTicket(s.db, kid!.id)?.state).toBe("done");
  expect(github.requests).toHaveLength(1);
  // The child was merged into the epic's branch, and the epic got the one PR, from that branch.
  expect(github.requests[0]).toMatchObject({ title: "Say hello", head: `agent/epic-${idea.id}`, base: "main" });
  expect(agent.runs.map((r) => r.model)).toEqual(["opus", "opus", "sonnet"]);
});
