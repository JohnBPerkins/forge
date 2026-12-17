import { describe, expect, test } from "bun:test";
import { FakeAgent } from "../../src/agents/fake";
import { addToBacklog, BacklogError, checkFields, editItem, park, promote, promotedSpec, revisitDue } from "../../src/core/backlog";
import { claimNext, Loop } from "../../src/core/loop";
import { recordPr } from "../../src/core/prs";
import { startRun } from "../../src/core/runs";
import { addIdea, getTicket, planOf, sendBack, setSpec, specOf, transition, TransitionError } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge } from "../fixtures";

describe("the backlog", () => {
  test("a waiting ticket is parked instead of rejected: it doesn't run and isn't in Needs you", async () => {
    const s = await makeToyForge();
    transition(s.db, s.ticketId, "needs_you", "the agent made no commits");
    const t = park(s.db, s.ticketId, { why: "Nice to have, not now.", size: "S", tags: ["site"] }, "owner@example.com");
    expect(t).toMatchObject({ state: "parked", reason: "parked in the backlog by owner@example.com", why: "Nice to have, not now.", size: "S", tags: '["site"]' });
    expect(claimNext(s.db, s.config, () => 5)).toBeNull();
  });

  test("the owner adds items straight to a project's backlog, or to the ideas backlog", async () => {
    const s = await makeToyForge();
    const a = addToBacklog(s.db, "toy", "Dark mode\nFor the docs pages.", { revisit_on: "2027-01-15" });
    expect(a).toMatchObject({ type: "idea", project: "toy", title: "Dark mode", body: "Dark mode\nFor the docs pages.", state: "parked", revisit_on: "2027-01-15" });
    expect(addToBacklog(s.db, "", "A podcast feed").project).toBe("");
  });

  test("an item comes back to Needs you on its revisit day, once", async () => {
    const s = await makeToyForge();
    const a = addToBacklog(s.db, "toy", "Dark mode", { revisit_on: "2027-01-15", why: "Readers asked for it." });
    expect(revisitDue(s.db, new Date("2027-01-14T23:00:00Z"))).toEqual([]);
    expect(revisitDue(s.db, new Date("2027-01-15T08:00:00Z")).map((t) => t.id)).toEqual([a.id]);
    expect(getTicket(s.db, a.id)).toMatchObject({ state: "needs_you", reason: "back from the backlog on its revisit day: Readers asked for it.", revisit_on: null });
    expect(revisitDue(s.db, new Date("2027-01-16T08:00:00Z"))).toEqual([]);
    // From Needs you it can be parked again with a new day.
    expect(park(s.db, a.id, { revisit_on: "2027-03-01" }).revisit_on).toBe("2027-03-01");
  });

  test("promoting an item without a project sends it to intake", async () => {
    const s = await makeToyForge();
    const a = addToBacklog(s.db, "", "A podcast feed");
    expect(promote(s.db, a.id)).toMatchObject({ type: "idea", state: "queued" });
  });

  test("promoting an item whose PRs all merged makes it done, not an epic to plan again", async () => {
    const s = await makeToyForge();
    const run = startRun(s.db, s.ticketId, "implement");
    recordPr(s.db, { ticketId: s.ticketId, runId: run.id, repo: "you/site", number: 61, url: "u" });
    transition(s.db, s.ticketId, "needs_you", "the agent made no commits");
    park(s.db, s.ticketId, {});
    // As for #29 on validator: merged on GitHub while it sat in the backlog.
    s.db.run("UPDATE prs SET state = 'merged'");
    const p = promote(s.db, s.ticketId, "owner@example.com");
    expect(p).toMatchObject({ type: "ticket", state: "done", reason: "its pull request was already merged on GitHub", spec: null });
    expect(claimNext(s.db, s.config, () => 5)).toBeNull();
  });

  test("promoting a project's item makes it an epic for planning, with its notes and links in the spec", async () => {
    const s = await makeToyForge();
    const a = addToBacklog(s.db, "toy", "Dark mode\nFor the docs pages.", { why: "Readers asked for it.", links: [{ kind: "ticket", ref: "12" }] });
    const p = promote(s.db, a.id, "owner@example.com");
    expect(p).toMatchObject({ type: "epic", state: "queued", plan: null });
    expect(specOf(p)).toEqual({
      project: "toy",
      new_project: null,
      title: "Dark mode",
      body: "Dark mode\nFor the docs pages.\n\n## Why it matters\n\nReaders asked for it.\n\n## Links\n\n- ticket: 12",
    });
  });

  test("end to end: an idea is parked, comes back on its day, and is promoted into a planned epic with its notes", async () => {
    const s = await makeToyForge({ planner: "opus" });
    transition(s.db, s.ticketId, "needs_you"); // the toy ticket isn't part of this
    // An idea intake placed in toy, whose plan the owner parks instead of rejecting.
    const idea = addIdea(s.db, "Greet people.");
    setSpec(s.db, idea.id, { project: "toy", new_project: null, title: "Say hello", body: "Add hello.txt." });
    s.db.run("UPDATE tickets SET type = 'epic', plan = '[]' WHERE id = ?", [idea.id]);
    transition(s.db, idea.id, "running");
    transition(s.db, idea.id, "needs_you", "plan ready: 1 ticket");
    park(s.db, idea.id, { why: "After the launch.", revisit_on: "2027-02-01" });
    expect(revisitDue(s.db, new Date("2027-02-01T09:00:00Z"))).toHaveLength(1);
    // Back in Needs you: park it again, then promote it straight away.
    park(s.db, idea.id, {});
    promote(s.db, idea.id);
    const plan = { version: 2, stage: "plan", outcome: "success", summary: "x", children: [{ key: "hello", title: "Add hello.txt", body: "", paths: ["site/hello.txt"], accept: null, depends_on: [] }] };
    // The planner reads the spec with the item's notes.
    const agent = new FakeAgent({ script: "grep -q 'After the launch.' .forge/prompt.md && grep -q 'Add hello.txt.' .forge/prompt.md", result: plan });
    const loop = new Loop({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github: new FakeGitHubClient(), maxAgents: () => 1 });
    expect(await loop.runOnce()).toMatchObject({ state: "needs_you", reason: "plan ready: 1 ticket" });
    expect(planOf(getTicket(s.db, idea.id)!)?.map((c) => c.key)).toEqual(["hello"]);
  });

  test("only queued, waiting or failed work can be parked, and only parked items promoted or edited", async () => {
    const s = await makeToyForge(); // its ticket is running
    expect(() => park(s.db, s.ticketId)).toThrow(TransitionError);
    expect(() => promote(s.db, s.ticketId)).toThrow(TransitionError);
    expect(() => editItem(s.db, s.ticketId, { size: "M" })).toThrow("isn't in the backlog");
    // And a parked item isn't sent back like a stopped ticket.
    const a = addToBacklog(s.db, "toy", "x");
    expect(() => sendBack(s.db, a.id, "")).toThrow(TransitionError);
  });

  test("fields from the API are checked", () => {
    expect(checkFields({ size: "M", tags: [" a ", "a", "b"], revisit_on: "2027-01-15", priority: 2 })).toEqual({ size: "M", tags: ["a", "b"], revisit_on: "2027-01-15", priority: 2 });
    for (const bad of [{ size: "XL" }, { revisit_on: "next week" }, { links: [{ kind: "email", ref: "x" }] }, { tags: [""] }, { colour: "red" }, { title: "two\nlines" }]) {
      expect(() => checkFields(bad)).toThrow(BacklogError);
    }
  });

  test("a spec without notes is promoted as it was", () => {
    const t = { title: "T", body: "B", why: null, links: "[]", spec: null, project: "toy" } as unknown as Parameters<typeof promotedSpec>[0];
    expect(promotedSpec(t)).toEqual({ project: "toy", new_project: null, title: "T", body: "B" });
  });
});
