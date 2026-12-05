/**
 * The work scheduler's rules (Phase 3, task 7), used by the loop's claimNext:
 *
 * - Writers are tickets the implement flow runs (type `ticket`); intake and
 *   planning (ideas, epics) are readers and may run alongside them.
 * - Two writers whose declared paths overlap never run at once. A writer that
 *   declares no paths (a ticket the owner added) touches its whole project.
 * - A project's `implementers_per_repo` writers at most on one repo at once.
 * - Order: Run next first, then work the owner just unblocked (sent back,
 *   approved, promoted), then round-robin between projects (the one that
 *   started work least recently first), then oldest.
 *
 * Dependencies, the epic's spend limit, `max_agents`, pauses and spend caps
 * are checked in claimNext as before.
 */
import type { Db } from "./db";
import { pathsOf, type Ticket } from "./tickets";

/** Stands for "the whole project": a writer with no declared paths. */
const EVERYTHING = "*";

export const isWriter = (t: Ticket): boolean => t.type === "ticket";

const trim = (p: string) => p.replace(/\/+$/, "");
const overlap = (a: string, b: string) => {
  const x = trim(a);
  const y = trim(b);
  return x === EVERYTHING || y === EVERYTHING || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

/** What a writer may change: its declared paths, or the whole project. */
export function scope(t: Ticket): string[] {
  const p = pathsOf(t);
  return p.length === 0 ? [EVERYTHING] : p;
}

/** Whether two writers may change the same file. */
export function overlaps(a: Ticket, b: Ticket): boolean {
  if (a.project !== b.project) return false;
  return scope(a).some((x) => scope(b).some((y) => overlap(x, y)));
}

/** The repo folders a writer works in: the first part of each declared path, or every one. */
export function reposOf(t: Ticket): string[] {
  const s = scope(t);
  return s.includes(EVERYTHING) ? [EVERYTHING] : [...new Set(s.map((p) => trim(p).split("/")[0]!))];
}

/** Whether `t` must wait for writers already running: an overlap, or its repo at its writer limit. */
export function writerHold(t: Ticket, running: Ticket[], perRepo: number): string | null {
  if (!isWriter(t)) return null;
  const writers = running.filter((w) => isWriter(w) && w.project === t.project);
  const clash = writers.find((w) => overlaps(w, t));
  if (clash !== undefined) return `its paths overlap #${clash.id}'s`;
  for (const repo of reposOf(t)) {
    const on = writers.filter((w) => reposOf(w).some((r) => r === repo || r === EVERYTHING || repo === EVERYTHING)).length;
    if (on >= perRepo) return `${repo === EVERYTHING ? "its project" : repo} already has ${on} ${on === 1 ? "writer" : "writers"}`;
  }
  return null;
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
