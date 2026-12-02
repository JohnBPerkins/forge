/** The audit log: every action Forge takes writes one event. */
import type { Db } from "./db";

export interface EventInput {
  kind: string;
  ticketId?: number;
  runId?: number;
  data?: Record<string, unknown>;
}

export interface ForgeEvent {
  id: number;
  at: string;
  ticket_id: number | null;
  run_id: number | null;
  kind: string;
  data: Record<string, unknown>;
}

export function recordEvent(db: Db, e: EventInput, at: Date = new Date()): void {
  db.run("INSERT INTO events (at, ticket_id, run_id, kind, data) VALUES (?, ?, ?, ?, ?)", [
    at.toISOString(),
    e.ticketId ?? null,
    e.runId ?? null,
    e.kind,
    JSON.stringify(e.data ?? {}),
  ]);
}

/** A ticket's events, oldest first. */
export function ticketEvents(db: Db, ticketId: number): ForgeEvent[] {
  return db
    .query<Omit<ForgeEvent, "data"> & { data: string }, [number]>(
      "SELECT id, at, ticket_id, run_id, kind, data FROM events WHERE ticket_id = ? ORDER BY id",
    )
    .all(ticketId)
    .map((r) => ({ ...r, data: JSON.parse(r.data) as Record<string, unknown> }));
}
