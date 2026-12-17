import { describe, expect, test } from "bun:test";
import { openState } from "../../src/core/db";
import { ticketEvents } from "../../src/core/events";
import { startRun } from "../../src/core/runs";
import {
  addTicket,
  editQueued,
  getTicket,
  TicketEditError,
  listTickets,
  runNext,
  sendBack,
  TICKET_STATES,
  transition,
  TransitionError,
  type TicketState,
} from "../../src/core/tickets";
import { tempDir } from "../helpers";

const ALLOWED: [TicketState, TicketState][] = [
  ["queued", "running"],
  ["running", "done"],
  ["running", "needs_you"],
  ["running", "failed"],
  ["needs_you", "queued"],
  ["failed", "queued"],
  ["queued", "closed"],
  ["needs_you", "closed"],
  ["failed", "closed"],
  ["running", "queued"],
  ["queued", "needs_you"],
  ["needs_you", "done"],
  ["queued", "parked"],
  ["needs_you", "parked"],
  ["failed", "parked"],
  ["parked", "queued"],
  ["parked", "needs_you"],
  ["parked", "closed"],
];

/** A ticket already moved into `state` along allowed steps. */
function ticketIn(state: TicketState) {
  const db = openState(tempDir());
  const t = addTicket(db, { project: "site", title: "Add RSS" });
  const path: Record<TicketState, TicketState[]> = {
    queued: [],
    running: ["running"],
    done: ["running", "done"],
    needs_you: ["running", "needs_you"],
    failed: ["running", "failed"],
    closed: ["closed"],
    parked: ["parked"],
  };
  for (const s of path[state]) transition(db, t.id, s);
  return { db, id: t.id };
}

describe("tickets", () => {
  test("a new ticket is queued with its fields and an event", () => {
    const db = openState(tempDir());
    const t = addTicket(db, { project: "site", title: "Add RSS", body: "At /feed.xml", accept: "bun test feed" });
    expect(t).toMatchObject({ project: "site", title: "Add RSS", body: "At /feed.xml", accept: "bun test feed", state: "queued" });
    expect(getTicket(db, t.id)).toEqual(t);
    expect(ticketEvents(db, t.id).map((e) => e.kind)).toEqual(["ticket.added"]);
  });

  test("listTickets filters by state, oldest first", () => {
    const db = openState(tempDir());
    const a = addTicket(db, { project: "site", title: "a" });
    const b = addTicket(db, { project: "site", title: "b" });
    transition(db, a.id, "running");
    expect(listTickets(db).map((t) => t.title)).toEqual(["a", "b"]);
    expect(listTickets(db, "queued").map((t) => t.title)).toEqual(["b"]);
    expect(listTickets(db, "running").map((t) => t.title)).toEqual(["a"]);
  });

  for (const [from, to] of ALLOWED) {
    test(`${from} → ${to} is allowed and logged`, () => {
      const { db, id } = ticketIn(from);
      const t = transition(db, id, to, "because");
      expect(t.state).toBe(to);
      expect(t.reason).toBe("because");
      expect(ticketEvents(db, id).at(-1)).toMatchObject({ kind: "ticket.state", data: { from, to, reason: "because" } });
    });
  }

  for (const from of TICKET_STATES) {
    for (const to of TICKET_STATES) {
      if (ALLOWED.some(([f, t]) => f === from && t === to)) continue;
      test(`${from} → ${to} throws and changes nothing`, () => {
        const { db, id } = ticketIn(from);
        const events = ticketEvents(db, id).length;
        expect(() => transition(db, id, to)).toThrow(TransitionError);
        expect(getTicket(db, id)?.state).toBe(from);
        expect(ticketEvents(db, id)).toHaveLength(events);
      });
    }
  }

  test("a done ticket moves only while its PR is open (Phase 4 task 6)", () => {
    for (const to of ["queued", "closed"] as const) {
      const { db, id } = ticketIn("done");
      const run = startRun(db, id, "implement");
      db.run("INSERT INTO prs (ticket_id, run_id, repo, number, url, state) VALUES (?, ?, 'you/site', 3, 'u', 'merged')", [id, run.id]);
      expect(() => transition(db, id, to)).toThrow(TransitionError);
      db.run("UPDATE prs SET state = 'open'");
      expect(transition(db, id, to).state).toBe(to);
    }
  });

  test("a queued, failed or parked ticket goes straight to done only once all its PRs have merged", () => {
    for (const from of ["queued", "failed", "parked"] as const) {
      const { db, id } = ticketIn(from);
      // Without a PR: no.
      expect(() => transition(db, id, "done")).toThrow(TransitionError);
      const run = startRun(db, id, "implement");
      db.run("INSERT INTO prs (ticket_id, run_id, repo, number, url, state) VALUES (?, ?, 'you/site', 3, 'u', 'merged')", [id, run.id]);
      db.run("INSERT INTO prs (ticket_id, run_id, repo, number, url, state) VALUES (?, ?, 'you/api', 4, 'u', 'open')", [id, run.id]);
      // One of its PRs still open: no.
      expect(() => transition(db, id, "done")).toThrow(TransitionError);
      db.run("UPDATE prs SET state = 'merged'");
      expect(transition(db, id, "done").state).toBe("done");
    }
  });

  test("an unknown ticket throws", () => {
    const db = openState(tempDir());
    expect(() => transition(db, 99, "running")).toThrow("ticket 99 not found");
  });

  test("the database rejects a state outside the list", () => {
    const db = openState(tempDir());
    const t = addTicket(db, { project: "site", title: "x" });
    expect(() => db.run("UPDATE tickets SET state = 'approved' WHERE id = ?", [t.id])).toThrow();
  });

  test("send back queues the ticket again with the owner's note", () => {
    const { db, id } = ticketIn("needs_you");
    const t = sendBack(db, id, "  Use the fake clock.  ");
    expect(t).toMatchObject({ state: "queued", note: "Use the fake clock.", reason: null });
    expect(ticketEvents(db, id).at(-1)).toMatchObject({ kind: "ticket.sent_back", data: { note: "Use the fake clock." } });
    // A blank note clears the old one.
    transition(db, id, "running");
    transition(db, id, "failed");
    expect(sendBack(db, id, " ").note).toBeNull();
  });

  test("send back only works on a ticket Forge stopped on", () => {
    const { db, id } = ticketIn("running");
    expect(() => sendBack(db, id, "x")).toThrow(TransitionError);
    expect(getTicket(db, id)?.note).toBeNull();
  });

  test("run next puts a queued ticket at the front of the queue", () => {
    const db = openState(tempDir());
    const [a, b, c] = ["a", "b", "c"].map((title) => addTicket(db, { project: "site", title }).id) as [number, number, number];
    runNext(db, c);
    expect(listTickets(db, "queued").map((t) => t.title)).toEqual(["c", "a", "b"]);
    runNext(db, b);
    expect(listTickets(db, "queued").map((t) => t.title)).toEqual(["b", "c", "a"]);
    expect(ticketEvents(db, b).at(-1)?.kind).toBe("ticket.run_next");
    transition(db, a, "running");
    expect(() => runNext(db, a)).toThrow(TransitionError);
  });
});

describe("what a ticket starts after, and editing it while it's queued", () => {
  test("a ticket can start after others in its project, never a closed one, another project's or one that doesn't exist", () => {
    const db = openState(tempDir());
    const a = addTicket(db, { project: "site", title: "a" }).id;
    const b = addTicket(db, { project: "site", title: "b", after: [a, a] });
    expect(JSON.parse(b.depends_on)).toEqual([a]);
    expect(ticketEvents(db, b.id).at(-1)?.data).toMatchObject({ after: [a] });
    const other = addTicket(db, { project: "forge", title: "other" }).id;
    const gone = addTicket(db, { project: "site", title: "gone" }).id;
    transition(db, gone, "closed");
    expect(() => addTicket(db, { project: "site", title: "x", after: [other] })).toThrow("is in forge, not site");
    expect(() => addTicket(db, { project: "site", title: "x", after: [gone] })).toThrow("would never start");
    expect(() => addTicket(db, { project: "site", title: "x", after: [999] })).toThrow("there's no ticket #999");
  });

  test("a queued ticket's title, text, acceptance command and what it starts after can change; nothing else, and not once it runs", () => {
    const db = openState(tempDir());
    const a = addTicket(db, { project: "site", title: "a" }).id;
    const b = addTicket(db, { project: "site", title: "b", after: [a] }).id;
    const t = editQueued(db, a, { title: " Add the feed ", body: "Use the posts loader.", accept: "bun test feed" });
    expect(t).toMatchObject({ title: "Add the feed", body: "Use the posts loader.", accept: "bun test feed", state: "queued" });
    expect(ticketEvents(db, a).at(-1)).toMatchObject({ kind: "ticket.edited", data: { changed: ["title", "body", "accept"] } });
    expect(editQueued(db, a, { accept: "  " }).accept).toBeNull();
    // Nothing changed: no event.
    const events = ticketEvents(db, a).length;
    editQueued(db, a, { title: "Add the feed" });
    expect(ticketEvents(db, a)).toHaveLength(events);

    // Neither would ever start: a waits for b, which waits for a.
    expect(() => editQueued(db, a, { after: [b] })).toThrow("already waits for");
    expect(() => editQueued(db, a, { after: [a] })).toThrow("after itself");
    expect(() => editQueued(db, a, { title: "two\nlines" })).toThrow(TicketEditError);
    expect(JSON.parse(editQueued(db, b, { after: [] }).depends_on)).toEqual([]);

    transition(db, a, "running");
    expect(() => editQueued(db, a, { title: "late" })).toThrow("only a queued ticket can be edited");
  });
});
