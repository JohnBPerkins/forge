/**
 * Model step-up (Phase 3, task 9): an implement run moves from the
 * implementer's model to the planner's, the manifest's larger one, after two
 * failed check runs on the ticket, and from the start when the ticket declares
 * paths on the project's always-needs-you list.
 */
import { matchesAny } from "../checks/path-policy";
import type { Db } from "./db";
import type { AgentSpec, Manifest } from "./manifest";
import { pathsOf, type Ticket } from "./tickets";

/** Failed check runs before the next attempt steps up. */
export const STEP_UP_AFTER = 2;

/** Implement runs on this ticket that ended on a failed check. */
export function failedCheckRuns(db: Db, ticketId: number): number {
  return (
    db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND stage = 'implement' AND state = 'failed' AND reason LIKE 'check failed:%'").get(ticketId)?.n ?? 0
  );
}

/** Whether any declared path is on the always-needs-you list. Paths start with the repo's folder. */
export function touchesAlwaysNeedsYou(t: Ticket, manifest: Manifest): boolean {
  return pathsOf(t).some((p) => {
    const [dir = "", ...rest] = p.split("/");
    return matchesAny(manifest.always_needs_you, rest.join("/"), dir).length > 0;
  });
}

/** The agent an implement run uses, and why when it isn't the implementer. */
export function implementAgent(db: Db, t: Ticket, manifest: Manifest): { agent: AgentSpec; why: string | null } {
  const larger = manifest.agents.planner;
  if (larger.model === manifest.agents.implementer.model) return { agent: manifest.agents.implementer, why: null };
  if (touchesAlwaysNeedsYou(t, manifest)) return { agent: larger, why: "it touches an always-needs-you path" };
  const failed = failedCheckRuns(db, t.id);
  if (failed >= STEP_UP_AFTER) return { agent: larger, why: `${failed} earlier runs failed their checks` };
  return { agent: manifest.agents.implementer, why: null };
}
