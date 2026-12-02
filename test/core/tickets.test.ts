import { describe, expect, test } from "bun:test";
import { openState } from "../../src/core/db";
import { ticketEvents } from "../../src/core/events";
import {
  addTicket,
  getTicket,
  listTickets,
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

  test("an unknown ticket throws", () => {
    const db = openState(tempDir());
    expect(() => transition(db, 99, "running")).toThrow("ticket 99 not found");
  });

  test("the database rejects a state outside the list", () => {
    const db = openState(tempDir());
    const t = addTicket(db, { project: "site", title: "x" });
    expect(() => db.run("UPDATE tickets SET state = 'approved' WHERE id = ?", [t.id])).toThrow();
  });
});
