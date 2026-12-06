import { describe, expect, test } from "bun:test";
import { openState, type Db } from "../../src/core/db";
import { recordEvent } from "../../src/core/events";
import { DeferError, deferDecision, focusQueue, recordReview } from "../../src/core/focus";
import { recordPr } from "../../src/core/prs";
import { startRun } from "../../src/core/runs";
import { addTicket, getTicket, transition } from "../../src/core/tickets";
import { tempDir } from "../helpers";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const ago = (h: number) => new Date(NOW.getTime() - h * 3600_000);

/** A ticket Forge ran and stopped on, waiting `hoursAgo`. */
function stuck(db: Db, project: string, title: string, hoursAgo: number) {
  const t = addTicket(db, { project, title }, ago(hoursAgo + 1));
  transition(db, t.id, "running", undefined, ago(hoursAgo + 1));
  startRun(db, t.id, "implement", ago(hoursAgo + 1));
  return transition(db, t.id, "needs_you", "check failed", ago(hoursAgo));
}
function pr(db: Db, project: string, title: string, hoursAgo: number, lines?: number) {
  const t = addTicket(db, { project, title }, ago(hoursAgo + 1));
  transition(db, t.id, "running", undefined, ago(hoursAgo + 1));
  const run = startRun(db, t.id, "implement", ago(hoursAgo + 1));
  recordPr(db, { ticketId: t.id, runId: run.id, repo: "you/site", number: t.id, url: `https://github.com/you/site/pull/${t.id}` });
  recordEvent(db, { kind: "pr", ticketId: t.id, runId: run.id, data: { repo: "you/site", number: t.id, ...(lines !== undefined && { lines }) } });
  return transition(db, t.id, "done", undefined, ago(hoursAgo));
}
const ids = (q: ReturnType<typeof focusQueue>) => q.decisions.map((d) => d.title);
/** One sandbox busy, so agents aren't idle unless a test says so. */
function busy(db: Db) {
  const t = addTicket(db, { project: "other", title: "running" });
  transition(db, t.id, "running");
}

describe("the focus queue", () => {
  test("puts what unblocks most first, then risk, then age, and says why", () => {
    const db = openState(tempDir());
    busy(db);
    const old = stuck(db, "a", "old and harmless", 48);
    const blocker = stuck(db, "b", "two tickets wait on this", 2);
    for (const n of [1, 2]) {
      const w = addTicket(db, { project: "b", title: `waits ${n}` });
      db.run("UPDATE tickets SET depends_on = ? WHERE id = ?", [JSON.stringify([blocker.id]), w.id]);
    }
    const risky = stuck(db, "c", "changes CI", 1);
    db.run("UPDATE tickets SET ci = 'lint job' WHERE id = ?", [risky.id]);
    const q = focusQueue(db, NOW, 1);
    expect(ids(q)).toEqual(["two tickets wait on this", "changes CI", "old and harmless"]);
    expect(q.decisions.map((d) => d.why)).toEqual([
      "unblocks 2 tickets; waiting 2 hours",
      "changes paths you always review; waiting 1 hour",
      "waiting 2 days",
    ]);
    expect(old.id).toBeGreaterThan(0);
  });

  test("an epic's plan counts the tickets it would queue", () => {
    const db = openState(tempDir());
    busy(db);
    const t = addTicket(db, { project: "site", title: "Site search" }, ago(3));
    db.run("UPDATE tickets SET type = 'epic', state = 'needs_you', plan = ?, updated_at = ? WHERE id = ?", [JSON.stringify([{}, {}, {}]), ago(3).toISOString(), t.id]);
    stuck(db, "blog", "older but blocks nothing", 30);
    const q = focusQueue(db, NOW, 1);
    expect(q.decisions[0]).toMatchObject({ title: "Site search", kind: "plan", unblocks: 3, why: "unblocks 3 tickets; waiting 3 hours" });
  });

  test("groups one project's decisions of one kind together, groups in the order of their best", () => {
    const db = openState(tempDir());
    busy(db);
    pr(db, "site", "site PR, newer", 1);
    const blocker = stuck(db, "blog", "blog: blocks one", 5);
    const w = addTicket(db, { project: "blog", title: "waits" });
    db.run("UPDATE tickets SET depends_on = ? WHERE id = ?", [JSON.stringify([blocker.id]), w.id]);
    stuck(db, "site", "site stuck", 10);
    pr(db, "site", "site PR, older", 20);
    const q = focusQueue(db, NOW, 1);
    expect(q.decisions.map((d) => [d.group, d.title])).toEqual([
      ["blog · stopped work", "blog: blocks one"],
      ["site · pull requests", "site PR, older"],
      ["site · pull requests", "site PR, newer"],
      ["site · stopped work", "site stuck"],
    ]);
  });

  test("with agents idle and nothing queued, a decision that makes work comes before a pull request", () => {
    const db = openState(tempDir());
    pr(db, "site", "a pull request", 30);
    stuck(db, "site", "stopped work", 1);
    const q = focusQueue(db, NOW, 2);
    expect(ids(q)).toEqual(["stopped work", "a pull request"]);
    expect(q.decisions[0]!.why).toBe("agents are idle; waiting 1 hour");
  });

  test("estimates review time from defaults, a pull request's size, and past review times, with a total", () => {
    const db = openState(tempDir());
    busy(db);
    const small = pr(db, "site", "small", 2, 40);
    pr(db, "site", "big", 3, 800);
    stuck(db, "blog", "stuck", 4);
    let q = focusQueue(db, NOW, 1);
    expect(Object.fromEntries(q.decisions.map((d) => [d.title, d.estimate_min]))).toEqual({ small: 6, big: 15, stuck: 3 });
    expect(q.total_min).toBe(24);
    // Past reviews of pull requests took 9 minutes (median of 3).
    for (const min of [2, 9, 30]) recordReview(db, small.id, "pr", min * 60_000);
    q = focusQueue(db, NOW, 1);
    expect(q.decisions.find((d) => d.title === "small")!.estimate_min).toBe(10);
  });

  test("a deferred decision leaves the queue until its date, then comes back", () => {
    const db = openState(tempDir());
    busy(db);
    const t = stuck(db, "site", "can wait", 2);
    deferDecision(db, t.id, "2026-12-12", "after the release", NOW);
    let q = focusQueue(db, NOW, 1);
    expect(ids(q)).toEqual([]);
    expect(q.later).toEqual([{ id: t.id, title: "can wait", until: "2026-12-12", reason: "after the release" }]);
    q = focusQueue(db, new Date("2026-12-12T09:00:00.000Z"), 1);
    expect(ids(q)).toEqual(["can wait"]);
    expect(q.decisions[0]!.deferred).toBe(1);
  });

  test("a third defer is refused: decide it or drop it", () => {
    const db = openState(tempDir());
    const t = stuck(db, "site", "keeps waiting", 2);
    deferDecision(db, t.id, "2026-12-11", "busy", NOW);
    deferDecision(db, t.id, "2026-12-13", "still busy", new Date("2026-12-11T12:00:00.000Z"));
    expect(() => deferDecision(db, t.id, "2026-12-20", "again", new Date("2026-12-13T12:00:00.000Z"))).toThrow(new DeferError(`#${t.id} has been deferred 2 times already; decide it or drop it`));
  });

  test("defer needs a later day and a reason, and a decision that's dealt with starts fresh", () => {
    const db = openState(tempDir());
    const t = stuck(db, "site", "x", 2);
    expect(() => deferDecision(db, t.id, "2026-12-10", "today", NOW)).toThrow("a day after today");
    expect(() => deferDecision(db, t.id, "2026-12-11", " ", NOW)).toThrow("say why");
    deferDecision(db, t.id, "2026-12-11", "busy", NOW);
    transition(db, t.id, "queued");
    expect(getTicket(db, t.id)).toMatchObject({ deferred_until: null, defer_reason: null, defer_count: 0 });
  });
});

describe("admin API: the focus queue", () => {
  test("serves the queue, defers with a reason, refuses a third defer, and records review times", async () => {
    const { startAdminServer, OWNER_HEADER, WRITE_HEADER } = await import("../../src/server/admin");
    const home = tempDir();
    const db = openState(home);
    const t = stuck(db, "site", "a decision", 2);
    let clock = NOW;
    const server = startAdminServer({ db, home, owners: ["o@example.com"], sandboxes: 1, now: () => clock }, 0);
    try {
      const h = { [OWNER_HEADER]: "o@example.com", [WRITE_HEADER]: "1", "Content-Type": "application/json" };
      const queue = async () => (await (await fetch(`${server.url}/api/focus`, { headers: h })).json()) as ReturnType<typeof focusQueue>;
      const defer = (until: string) => fetch(`${server.url}/api/tickets/${t.id}/defer`, { method: "POST", headers: h, body: JSON.stringify({ until, reason: "busy" }) });
      expect((await queue()).decisions.map((d) => d.title)).toEqual(["a decision"]);
      expect((await defer("2026-12-11")).status).toBe(200);
      expect((await queue()).later.map((l) => l.id)).toEqual([t.id]);
      clock = new Date("2026-12-11T12:00:00.000Z");
      expect((await defer("2026-12-12")).status).toBe(200);
      clock = new Date("2026-12-12T12:00:00.000Z");
      const third = await defer("2026-12-13");
      expect(third.status).toBe(409);
      expect(((await third.json()) as { error: string }).error).toContain("decide it or drop it");
      const r = await fetch(`${server.url}/api/focus/reviewed`, { method: "POST", headers: h, body: JSON.stringify({ id: t.id, kind: "stuck", ms: 120_000 }) });
      expect(r.status).toBe(200);
      expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'focus.reviewed'").get()).toEqual({ n: 1 });
    } finally {
      await server.stop();
    }
  });
});
