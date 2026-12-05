/**
 * The nightly sweep (Phase 3, task 11), Forge's first built-in job:
 *
 * - a run still going well past its time limit is stuck (the watchdog should
 *   have stopped it): it's restarted, through the same bounded requeue as an
 *   interrupted run (src/core/resume.ts);
 * - a ticket waiting on the owner longer than config.yaml's
 *   `flag_waiting_days` is flagged in its history;
 * - a short summary goes to the log.
 */
import type { Config } from "./config";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { INTAKE_LIMITS } from "./intake";
import { loadManifest } from "./manifest";
import { endRun, type Run } from "./runs";
import { requeueOrFail, STUCK_REASON } from "./resume";
import { getTicket, type Ticket } from "./tickets";
import { reportProblem } from "./problems";

/** How far past its time limit a run is before the sweep calls it stuck. */
export const STUCK_AFTER_MINUTES = 15;

export interface SweepResult {
  stuck: number[];
  waiting: number[];
}

/** The time limit a running ticket's run has. */
function minutesFor(home: string, t: Ticket): number {
  if (t.type === "idea") return INTAKE_LIMITS.minutes;
  try {
    return loadManifest(home, t.project).limits.minutes_per_run;
  } catch {
    return 60;
  }
}

/**
 * Sweep once. `restart` asks the loop to stop a stuck ticket's run so it goes
 * back to the queue; it returns false when the loop isn't running that ticket
 * (left over from another process), and the sweep requeues it itself.
 */
export function sweep(db: Db, home: string, config: Pick<Config, "flag_waiting_days">, now: Date, restart: (ticketId: number) => boolean): SweepResult {
  const stuck: number[] = [];
  const runs = db.query<Run, []>("SELECT r.* FROM runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.state = 'running' AND t.state = 'running'").all();
  for (const run of runs) {
    const t = getTicket(db, run.ticket_id)!;
    const limit = (minutesFor(home, t) + STUCK_AFTER_MINUTES) * 60_000;
    if (now.getTime() - Date.parse(run.started_at) < limit) continue;
    stuck.push(t.id);
    recordEvent(db, { kind: "sweep.stuck", ticketId: t.id, runId: run.id, data: { minutes: Math.round((now.getTime() - Date.parse(run.started_at)) / 60_000) } }, now);
    reportProblem(db, { kind: "stuck", project: t.project, title: `Runs in ${t.project || "intake"} get stuck past their time limit`, key: run.stage, ticketId: t.id, runId: run.id }, now);
    if (!restart(t.id)) {
      endRun(db, run, "stopped", STUCK_REASON, now);
      requeueOrFail(db, t.id, now);
    }
  }

  const before = new Date(now.getTime() - config.flag_waiting_days * 86_400_000).toISOString();
  const waiting = db.query<Ticket, [string]>("SELECT * FROM tickets WHERE state = 'needs_you' AND updated_at < ? ORDER BY updated_at").all(before);
  for (const t of waiting) {
    const days = Math.floor((now.getTime() - Date.parse(t.updated_at)) / 86_400_000);
    recordEvent(db, { kind: "sweep.waiting", ticketId: t.id, data: { days } }, now);
  }
  const result = { stuck, waiting: waiting.map((t) => t.id) };
  recordEvent(db, { kind: "sweep", data: { ...result } }, now);
  return result;
}
