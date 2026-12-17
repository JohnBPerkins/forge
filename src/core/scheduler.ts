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

/** The paths in `a` that overlap one in `b`: the same file, or one inside a folder the other names. */
export function overlappingPaths(a: string[], b: string[]): string[] {
  return a.filter((x) => b.some((y) => overlap(x, y)));
}

/** `a`'s declared paths that overlap one of `b`'s. A writer with no declared paths overlaps nothing. */
export function sharedPaths(a: Ticket, b: Ticket): string[] {
  if (a.project !== b.project) return [];
  return overlappingPaths(pathsOf(a), pathsOf(b));
}

/** Whether two writers declared paths that overlap. */
export function overlaps(a: Ticket, b: Ticket): boolean {
  return sharedPaths(a, b).length > 0;
}

/** The running writers `t` must wait for, and which of its paths each one shares. */
export function writerClashes(t: Ticket, running: Ticket[]): { id: number; title: string; paths: string[] }[] {
  if (!isWriter(t)) return [];
  return running.filter((w) => w.id !== t.id && isWriter(w)).flatMap((w) => {
    const paths = sharedPaths(t, w);
    return paths.length === 0 ? [] : [{ id: w.id, title: w.title, paths }];
  });
}

/** Whether `t` must wait for a running writer whose declared paths overlap its own. */
export function writerHold(t: Ticket, running: Ticket[]): string | null {
  const clash = writerClashes(t, running)[0];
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
