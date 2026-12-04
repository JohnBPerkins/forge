/**
 * What the agent printed during a run, for the app's live log. Text is kept
 * as the agent wrote it; tool calls as their names. Capped per run so a
 * chatty agent can't fill the disk.
 */
import type { Db } from "./db";

export const MAX_LOG_LINES = 2_000;
export const MAX_LINE_CHARS = 4_000;

export interface LogLine {
  id: number;
  run_id: number;
  at: string;
  kind: "text" | "tool" | "output" | "note";
  line: string;
}

/** Keeps a run's log within MAX_LOG_LINES, with one note when it stops recording. */
export class RunLog {
  private count = 0;

  constructor(
    private readonly db: Db,
    private readonly runId: number,
  ) {}

  add(kind: LogLine["kind"], line: string, at: Date = new Date()): void {
    if (this.count > MAX_LOG_LINES) return;
    this.count++;
    const [k, text] =
      this.count > MAX_LOG_LINES ? (["note", `log stopped after ${MAX_LOG_LINES} lines`] as const) : ([kind, line.slice(0, MAX_LINE_CHARS)] as const);
    this.db.run("INSERT INTO run_log (run_id, at, kind, line) VALUES (?, ?, ?, ?)", [this.runId, at.toISOString(), k, text]);
  }
}

/** A run's log lines with an id above `afterId`, oldest first. */
export function runLogAfter(db: Db, runId: number, afterId = 0, limit = 500): LogLine[] {
  return db
    .query<LogLine, [number, number, number]>("SELECT * FROM run_log WHERE run_id = ? AND id > ? ORDER BY id LIMIT ?")
    .all(runId, afterId, limit);
}
