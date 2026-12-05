/**
 * The work scheduler's rules (Phase 3, task 7), used by the loop's claimNext:
 *
 * - Writers are tickets the implement flow runs (type `ticket`); intake and
 *   planning (ideas, epics) are readers and may run alongside them.
 * - Two writers whose declared paths overlap never run at once. Planners
 *   declare paths for every ticket they plan. A writer with no declared paths
 *   (a ticket the owner added) isn't held: it gets its own PR, so a clash
 *   shows up as a merge conflict there. Otherwise writers run side by side, up
 *   to the project's `max_agents`.
 * - Order: Run next first, then work the owner just unblocked (sent back,
 *   approved, promoted), then round-robin between projects (the one that
 *   started work least recently first), then oldest.
 *
 * Dependencies, the epic's spend limit, `max_agents`, pauses and spend caps
 * are checked in claimNext as before.
 */
import type { Db } from "./db";
import { pathsOf, type Ticket } from "./tickets";

export const isWriter = (t: Ticket): boolean => t.type === "ticket";

const trim = (p: string) => p.replace(/\/+$/, "");
const overlap = (a: string, b: string) => {
  const x = trim(a);
  const y = trim(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

/** Whether two writers declared paths that overlap. A writer with no declared paths overlaps nothing. */
export function overlaps(a: Ticket, b: Ticket): boolean {
  if (a.project !== b.project) return false;
  const pb = pathsOf(b);
  return pathsOf(a).some((x) => pb.some((y) => overlap(x, y)));
}

/** Whether `t` must wait for a running writer whose declared paths overlap its own. */
export function writerHold(t: Ticket, running: Ticket[]): string | null {
  if (!isWriter(t)) return null;
  const clash = running.find((w) => isWriter(w) && overlaps(w, t));
  return clash === undefined ? null : `its paths overlap #${clash.id}'s`;
}

/** The queue in the order the scheduler tries it. */
export function queueOrder(db: Db, queued: Ticket[]): Ticket[] {
  const lastStart = new Map(
    db
      .query<{ project: string; last: number }, []>(
        "SELECT t.project AS project, MAX(e.id) AS last FROM events e JOIN tickets t ON t.id = e.ticket_id WHERE e.kind = 'ticket.claimed' GROUP BY t.project",
      )
      .all()
      .map((r) => [r.project, r.last]),
  );
  return [...queued].sort(
    (a, b) =>
      b.priority - a.priority ||
      (b.unblocked_at ?? "").localeCompare(a.unblocked_at ?? "") ||
      (lastStart.get(a.project) ?? 0) - (lastStart.get(b.project) ?? 0) ||
      a.id - b.id,
  );
}
