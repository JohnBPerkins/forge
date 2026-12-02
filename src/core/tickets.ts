/** Tickets and their states. The only way a ticket changes state is `transition`. */
import type { Db } from "./db";
import { recordEvent } from "./events";

export const TICKET_STATES = ["queued", "running", "needs_you", "done", "failed"] as const;
export type TicketState = (typeof TICKET_STATES)[number];

export interface Ticket {
  id: number;
  project: string;
  title: string;
  body: string;
  accept: string | null;
  state: TicketState;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

/** Every allowed state change. Anything else throws. */
const ALLOWED: Record<TicketState, readonly TicketState[]> = {
  queued: ["running"],
  running: ["done", "needs_you", "failed"],
  needs_you: ["queued"],
  failed: ["queued"],
  done: [],
};

export class TransitionError extends Error {
  constructor(
    readonly ticketId: number,
    readonly from: TicketState,
    readonly to: TicketState,
  ) {
    super(`ticket ${ticketId}: can't go from ${from} to ${to}`);
    this.name = "TransitionError";
  }
}

export interface NewTicket {
  project: string;
  title: string;
  body?: string;
  accept?: string;
}

export function addTicket(db: Db, t: NewTicket, at: Date = new Date()): Ticket {
  const now = at.toISOString();
  return db.transaction(() => {
    const row = db
      .query<Ticket, [string, string, string, string | null, string, string]>(
        `INSERT INTO tickets (project, title, body, accept, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?) RETURNING *`,
      )
      .get(t.project, t.title, t.body ?? "", t.accept ?? null, now, now) as Ticket;
    recordEvent(db, { kind: "ticket.added", ticketId: row.id, data: { project: t.project, title: t.title } }, at);
    return row;
  })();
}

export function getTicket(db: Db, id: number): Ticket | null {
  return db.query<Ticket, [number]>("SELECT * FROM tickets WHERE id = ?").get(id);
}

export function listTickets(db: Db, state?: TicketState): Ticket[] {
  return state === undefined
    ? db.query<Ticket, []>("SELECT * FROM tickets ORDER BY id").all()
    : db.query<Ticket, [string]>("SELECT * FROM tickets WHERE state = ? ORDER BY id").all(state);
}

/** Move a ticket to a new state, with an optional reason, and log it. Throws on a disallowed change. */
export function transition(db: Db, id: number, to: TicketState, reason?: string, at: Date = new Date()): Ticket {
  return db.transaction(() => {
    const t = getTicket(db, id);
    if (t === null) throw new Error(`ticket ${id} not found`);
    if (!ALLOWED[t.state].includes(to)) throw new TransitionError(id, t.state, to);
    const row = db
      .query<Ticket, [string, string | null, string, number]>(
        "UPDATE tickets SET state = ?, reason = ?, updated_at = ? WHERE id = ? RETURNING *",
      )
      .get(to, reason ?? null, at.toISOString(), id) as Ticket;
    recordEvent(db, { kind: "ticket.state", ticketId: id, data: { from: t.state, to, reason: reason ?? null } }, at);
    return row;
  })();
}
