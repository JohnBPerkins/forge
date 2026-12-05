/** Runs: one attempt at one stage of a ticket. */
import type { Db } from "./db";
import { recordEvent } from "./events";

export type RunState = "running" | "succeeded" | "failed" | "stopped";

export interface Run {
  id: number;
  ticket_id: number;
  stage: string;
  state: RunState;
  reason: string | null;
  started_at: string;
  ended_at: string | null;
  /** The model its agent ran on; null before the agent starts. */
  model: string | null;
}

export function startRun(db: Db, ticketId: number, stage: string, at: Date = new Date()): Run {
  return db.transaction(() => {
    const run = db
      .query<Run, [number, string, string]>("INSERT INTO runs (ticket_id, stage, state, started_at) VALUES (?, ?, 'running', ?) RETURNING *")
      .get(ticketId, stage, at.toISOString()) as Run;
    recordEvent(db, { kind: "run.start", ticketId, runId: run.id, data: { stage } }, at);
    return run;
  })();
}

export function endRun(db: Db, run: Run, state: Exclude<RunState, "running">, reason: string | null, at: Date = new Date()): void {
  db.transaction(() => {
    db.run("UPDATE runs SET state = ?, reason = ?, ended_at = ? WHERE id = ?", [state, reason, at.toISOString(), run.id]);
    recordEvent(db, { kind: "run.end", ticketId: run.ticket_id, runId: run.id, data: { state, reason } }, at);
  })();
}

export function getRun(db: Db, id: number): Run | null {
  return db.query<Run, [number]>("SELECT * FROM runs WHERE id = ?").get(id);
}
