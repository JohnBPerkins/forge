import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addToBacklog, promote } from "../../src/core/backlog";
import { claimNext, manifestPerRepo } from "../../src/core/loop";
import { paths } from "../../src/core/paths";
import { overlaps, queueOrder } from "../../src/core/scheduler";
import { addIdea, addTicket, getTicket, runNext, sendBack, transition, type Ticket } from "../../src/core/tickets";
import { makeToyForge } from "../fixtures";

/** The toy Forge with its ticket set aside, a second project "other", and room for many sandboxes. */
async function setup(perRepo = 1) {
  const s = await makeToyForge();
  transition(s.db, s.ticketId, "needs_you");
  const yaml = readFileSync(join(paths(s.home).projects, "toy.yaml"), "utf8");
  writeFileSync(join(paths(s.home).projects, "other.yaml"), yaml.replace("project: toy", "project: other"));
  const add = (title: string, declared: string[] = [], project = "toy") => {
    const t = addTicket(s.db, { project, title });
    s.db.run("UPDATE tickets SET paths = ? WHERE id = ?", [JSON.stringify(declared), t.id]);
    return t.id;
  };
  const claim = () => claimNext(s.db, { ...s.config, sandboxes: 10 }, () => 10, () => [], () => null, () => perRepo)?.id ?? null;
  const finish = (id: number) => transition(s.db, id, "done");
  return { ...s, add, claim, finish };
}

describe("writers", () => {
  test("two tickets whose declared paths overlap run one after the other", async () => {
    const s = await setup(5);
    const a = s.add("Feed route", ["site/feed"]);
    const b = s.add("Feed tests", ["site/feed/feed.test.ts"]);
    expect(s.claim()).toBe(a);
    expect(s.claim()).toBeNull(); // b overlaps a, which is running
    s.finish(a);
    expect(s.claim()).toBe(b);
  });

  test("writers on separate paths run together when the repo allows more than one", async () => {
    const s = await setup(2);
    const a = s.add("Feed", ["site/feed.ts"]);
    const b = s.add("Search", ["site/search.ts"]);
    expect([s.claim(), s.claim()]).toEqual([a, b]);
  });

  test("by default, one writer per repo, even on separate paths", async () => {
    const s = await setup();
    const a = s.add("Feed", ["site/feed.ts"]);
    s.add("Search", ["site/search.ts"]);
    expect([s.claim(), s.claim()]).toEqual([a, null]);
  });

  test("a ticket that declares no paths touches its whole project", async () => {
    const s = await setup(5);
    const a = s.add("Something broad");
    s.add("Feed", ["site/feed.ts"]);
    const other = s.add("Elsewhere", ["site/x.ts"], "other");
    expect(s.claim()).toBe(a);
    expect(s.claim()).toBe(other); // a different project isn't affected
    expect(s.claim()).toBeNull();
  });

  test("readers (intake and planning) run alongside writers", async () => {
    const s = await setup();
    const w = s.add("Something broad");
    const idea = addIdea(s.db, "An idea.").id;
    expect([s.claim(), s.claim()]).toEqual([w, idea]);
  });

  test("overlap is by path prefix, within one project", () => {
    const t = (project: string, p: string[]) => ({ project, type: "ticket", paths: JSON.stringify(p) }) as Ticket;
    expect(overlaps(t("a", ["site/src"]), t("a", ["site/src/x.ts"]))).toBe(true);
    expect(overlaps(t("a", ["site/src/"]), t("a", ["site/src"]))).toBe(true);
    expect(overlaps(t("a", ["site/src"]), t("a", ["site/srcs"]))).toBe(false);
    expect(overlaps(t("a", []), t("a", ["api/x"]))).toBe(true);
    expect(overlaps(t("a", ["site/x"]), t("b", ["site/x"]))).toBe(false);
  });
});

describe("order", () => {
  test("round-robin between projects: the one that started work least recently goes first", async () => {
    const s = await setup(5);
    const toy1 = s.add("toy 1", ["site/1"]);
    const toy2 = s.add("toy 2", ["site/2"]);
    const toy3 = s.add("toy 3", ["site/3"]);
    const other1 = s.add("other 1", ["site/1"], "other");
    // Oldest first to begin with; then other, which hasn't started anything, before toy's older tickets.
    expect(s.claim()).toBe(toy1);
    expect(s.claim()).toBe(other1);
    expect(s.claim()).toBe(toy2);
    expect(s.claim()).toBe(toy3);
  });

  test("Run next goes first, then work the owner just unblocked, then the rest", async () => {
    const s = await setup(5);
    const old = s.add("Old", ["site/a"]);
    const back = s.add("Sent back", ["site/b"]);
    const next = s.add("Run next", ["site/c"]);
    transition(s.db, back, "running");
    transition(s.db, back, "needs_you");
    sendBack(s.db, back, "Try again.");
    runNext(s.db, next);
    const item = addToBacklog(s.db, "", "A parked idea");
    promote(s.db, item.id);
    const order = queueOrder(s.db, s.db.query<Ticket, []>("SELECT * FROM tickets WHERE state = 'queued'").all()).map((t) => t.id);
    expect(order[0]).toBe(next);
    expect(order.slice(1, 3).sort()).toEqual([back, item.id].sort()); // both unblocked by the owner, newest first
    expect(order.at(-1)).toBe(old);
    expect(s.claim()).toBe(next);
    expect(s.claim()).toBe(item.id);
    expect(getTicket(s.db, item.id)?.unblocked_at).toBeNull(); // cleared once it starts
  });
});

test("a project's implementers_per_repo comes from its manifest, 1 by default", async () => {
  const s = await setup();
  expect(manifestPerRepo(s.home)("toy")).toBe(1);
  const yaml = readFileSync(join(paths(s.home).projects, "toy.yaml"), "utf8");
  writeFileSync(join(paths(s.home).projects, "toy.yaml"), yaml.replace("  max_agents: 1", "  max_agents: 1\n  implementers_per_repo: 3"));
  expect(manifestPerRepo(s.home)("toy")).toBe(3);
  expect(manifestPerRepo(s.home)("missing")).toBe(1);
});
