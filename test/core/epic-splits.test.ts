import { describe, expect, test } from "bun:test";
import { FakeAgent, type FakeAgentScript } from "../../src/agents/fake";
import { approveEpic, epicLanded, runPlan } from "../../src/core/epics";
import { claimNext } from "../../src/core/loop";
import { recordPr } from "../../src/core/prs";
import { parseResult } from "../../src/core/result";
import { startRun } from "../../src/core/runs";
import { addIdea, addTicket, dependsOn, getTicket, setSpec, specOf, splitOf, transition } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge, type ToyOptions } from "../fixtures";

const SPEC = { project: "toy", new_project: null, title: "The rest of the phase", body: "Everything left in phase 4." };
const part = (key: string, over: object = {}) => ({ key, title: `Part ${key}`, body: `Spec of ${key}.`, depends_on: [], ...over });
const splitResult = (epics: object[]) => ({ version: 2, stage: "plan", outcome: "success", summary: "Too big; split.", epics });
const child = (key: string) => ({ key, title: `Do ${key}`, body: "", paths: [`site/${key}.ts`], accept: null, depends_on: [] });

async function bigEpic(opts: ToyOptions = {}) {
  const s = await makeToyForge({ planner: "opus", ...opts });
  transition(s.db, s.ticketId, "needs_you"); // the toy ticket isn't part of this
  const idea = addIdea(s.db, "Do the rest of phase 4.");
  setSpec(s.db, idea.id, SPEC);
  s.db.run("UPDATE tickets SET type = 'epic' WHERE id = ?", [idea.id]);
  transition(s.db, idea.id, "running");
  const deps = (agent: FakeAgent) => ({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github: new FakeGitHubClient() });
  const plan = (result: object, script: Partial<FakeAgentScript> = {}, id = idea.id) => runPlan(deps(new FakeAgent({ result, ...script })), id);
  const claim = () => claimNext(s.db, { ...s.config, sandboxes: 5 }, () => 5, () => [], () => 1);
  return { ...s, epicId: idea.id, plan, claim };
}

describe("a plan split into epics", () => {
  test("result.json takes epics instead of children, never both, with the same key rules", () => {
    expect(parseResult(JSON.stringify(splitResult([part("a"), part("b", { depends_on: ["a"] })])), "plan")).toMatchObject({ ok: true, value: { children: [], epics: [{ key: "a" }, { key: "b", depends_on: ["a"] }] } });
    const both = parseResult(JSON.stringify({ ...splitResult([part("a")]), children: [child("x")] }), "plan");
    expect(both).toEqual({ ok: false, errors: [`a plan is "children" or "epics", not both`] });
    const bad = parseResult(JSON.stringify(splitResult([part("a", { depends_on: ["b"] }), part("b", { depends_on: ["a"], body: "" })])), "plan");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors).toContain(`"epics[1].body" must be this part's spec, a non-empty string`);
      expect(bad.errors).toContain(`"epics": dependencies go round in a circle: a -> b -> a`);
    }
  });

  test("waits for the owner with the split, not a ticket plan", async () => {
    const f = await bigEpic();
    const out = await f.plan(splitResult([part("a"), part("b", { depends_on: ["a"] })]));
    expect(out).toMatchObject({ state: "needs_you", reason: "plan ready: split into 2 epics" });
    const epic = getTicket(f.db, f.epicId)!;
    expect(epic.plan).toBeNull();
    expect(splitOf(epic)?.map((e) => e.key)).toEqual(["a", "b"]);
  });

  test("approving it queues each part as an epic of its own, in order, and the big epic is done", async () => {
    const f = await bigEpic();
    // Listed out of order: b comes after a.
    await f.plan(splitResult([part("b", { depends_on: ["a"] }), part("a")]));
    const [a, b] = approveEpic(f.db, f.home, f.epicId);
    expect([a, b].map((e) => [e!.title, e!.type, e!.state, e!.parent_id])).toEqual([
      ["Part a", "epic", "queued", f.epicId],
      ["Part b", "epic", "queued", f.epicId],
    ]);
    expect(specOf(a!)).toEqual({ project: "toy", new_project: null, title: "Part a", body: "Spec of a." });
    expect(a!.body).toContain("Part 1 of 2 of epic");
    expect(a!.body).toContain("Everything left in phase 4.");
    expect(dependsOn(b!)).toEqual([a!.id]);
    expect(getTicket(f.db, f.epicId)).toMatchObject({ state: "done", reason: "approved: split into 2 epics, each planned once the parts before it have merged" });
  });

  test("a part is planned from its own spec, with the whole spec beside it", async () => {
    const f = await bigEpic();
    await f.plan(splitResult([part("a")]));
    const [a] = approveEpic(f.db, f.home, f.epicId);
    expect(f.claim()?.id).toBe(a!.id);
    const out = await f.plan({ version: 2, stage: "plan", outcome: "success", summary: "s", children: [child("x")] }, { script: "grep -q 'Spec of a.' .forge/prompt.md && grep -q 'Everything left in phase 4.' .forge/prompt.md" }, a!.id);
    expect(out).toMatchObject({ state: "needs_you", reason: "plan ready: 1 ticket" });
  });

  test("a later part waits until the parts before it have merged", async () => {
    const f = await bigEpic();
    await f.plan(splitResult([part("a"), part("b", { depends_on: ["a"] })]));
    const [a, b] = approveEpic(f.db, f.home, f.epicId);
    expect(f.claim()?.id).toBe(a!.id);
    expect(f.claim()).toBeNull(); // b waits for a

    // a is planned and approved, and its one ticket ships into a PR that's still open.
    transition(f.db, a!.id, "needs_you");
    f.db.run("UPDATE tickets SET plan = ? WHERE id = ?", [JSON.stringify([child("x")]), a!.id]);
    const [x] = approveEpic(f.db, f.home, a!.id);
    transition(f.db, x!.id, "running");
    transition(f.db, x!.id, "done");
    const run = startRun(f.db, x!.id, "implement");
    recordPr(f.db, { ticketId: a!.id, runId: run.id, repo: "you/site", number: 7, url: "https://github.com/you/site/pull/7" });
    expect(epicLanded(f.db, a!.id)).toBe(false);
    expect(f.claim()).toBeNull();

    f.db.run("UPDATE prs SET state = 'merged' WHERE number = 7");
    expect(epicLanded(f.db, a!.id)).toBe(true);
    expect(f.claim()?.id).toBe(b!.id);
  });

  test("a part spends from its own budget, not its parent's", async () => {
    const f = await bigEpic({ limitsExtra: "  spend_per_epic_usd: 1\n" });
    await f.plan(splitResult([part("a")]));
    const [a] = approveEpic(f.db, f.home, f.epicId);
    // The big epic's planning has already spent more than one epic's limit.
    const run = startRun(f.db, f.epicId, "plan");
    f.db.run("INSERT INTO spend (at, project, ticket_id, run_id, stage, model, api_cost_usd) VALUES (?, 'toy', ?, ?, 'plan', 'opus', 3)", [new Date().toISOString(), f.epicId, run.id]);
    expect(f.claim()?.id).toBe(a!.id);
  });

  test("a part can't be split again", async () => {
    const f = await bigEpic();
    await f.plan(splitResult([part("a")]));
    const [a] = approveEpic(f.db, f.home, f.epicId);
    f.claim();
    const out = await f.plan(splitResult([part("deeper")]), {}, a!.id);
    expect(out.state).toBe("needs_you");
    expect(out.reason).toContain("already a part of epic");
    expect(getTicket(f.db, a!.id)!.split).toBeNull();
  });

  test("re-planning as tickets after a split drops the split", async () => {
    const f = await bigEpic();
    await f.plan(splitResult([part("a")]));
    transition(f.db, f.epicId, "queued");
    transition(f.db, f.epicId, "running");
    await f.plan({ version: 2, stage: "plan", outcome: "success", summary: "s", children: [child("x")] });
    expect(getTicket(f.db, f.epicId)).toMatchObject({ split: null });
    expect(getTicket(f.db, f.epicId)!.plan).not.toBeNull();
  });

  test("an ordinary ticket still waits only for its dependencies to be done", async () => {
    const f = await bigEpic();
    const first = addTicket(f.db, { project: "toy", title: "first" });
    const second = addTicket(f.db, { project: "toy", title: "second" });
    f.db.run("UPDATE tickets SET depends_on = ? WHERE id = ?", [JSON.stringify([first.id]), second.id]);
    transition(f.db, f.epicId, "needs_you");
    expect(f.claim()?.id).toBe(first.id);
    expect(f.claim()).toBeNull();
    transition(f.db, first.id, "done");
    expect(f.claim()?.id).toBe(second.id);
  });
});
