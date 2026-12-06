/**
 * Resumable runs (Phase 3, task 10). A run that Forge itself interrupted (a
 * drain when it stops, or a crash found when it starts again) isn't the
 * ticket's fault, so the ticket goes back to the queue rather than failing,
 * and its run folder is kept. The next run collects the commits the agent had
 * made, from that folder, the same careful way the end of any run does
 * (its `.git` reset first, then fetched into Forge's own copy), and starts its
 * working copy from them. The checks then cover those commits as well.
 *
 * A ticket interrupted MAX_INTERRUPTIONS times fails instead, so a ticket that
 * keeps bringing Forge down can't loop. A run the owner stopped starts afresh.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./db";
import { recordEvent, ticketEvents } from "./events";
import type { Manifest } from "./manifest";
import { paths } from "./paths";
import type { Run } from "./runs";
import { getTicket, transition, type TicketState } from "./tickets";
import { reportProblem } from "./problems";
import { agentBranch, collectCommits, type Workspace } from "../git/workspace";

export const CRASH_REASON = "Forge stopped while this ticket was running (crash or restart)";
/** Must match flow.ts's SHUTDOWN_REASON, the reason a drained run ends with. */
export const DRAINED_REASON = "Forge shut down before the run finished";
/** A run the nightly sweep found running well past its time limit, and restarted. */
export const STUCK_REASON = "stuck past its time limit; restarted by the nightly sweep";
export const MAX_INTERRUPTIONS = 3;
export const RESUME_REASON = "Forge stopped mid-run; it picks up from the agent's last commit when it runs again";
/** How a run that stopped for an owner step (Phase 4 task 15) ends; the next run resumes from it too. */
export const OWNER_STEP_PREFIX = "waiting on you for a step on ";
export const ownerStepReason = (where: string) => `${OWNER_STEP_PREFIX}${where}`;

/** Runs of this ticket that Forge interrupted: drained, or found running after a crash. */
export function interruptions(db: Db, ticketId: number): number {
  return (
    db
      .query<{ n: number }, [number, string, string, string]>(
        "SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ? AND ((state = 'stopped' AND reason IN (?, ?)) OR (state = 'failed' AND reason = ?))",
      )
      .get(ticketId, DRAINED_REASON, STUCK_REASON, CRASH_REASON)?.n ?? 0
  );
}

/** Put an interrupted ticket back in the queue, or fail it if Forge has interrupted it too often. */
export function requeueOrFail(db: Db, ticketId: number, at: Date = new Date()): TicketState {
  const n = interruptions(db, ticketId);
  const t = getTicket(db, ticketId);
  if (t !== null) reportProblem(db, { kind: "interrupted", project: t.project, title: `Forge stopped mid-run in ${t.project || "intake"}`, key: "interrupted", ticketId }, at);
  if (n >= MAX_INTERRUPTIONS) {
    transition(db, ticketId, "failed", `Forge was interrupted ${n} times while running it; queue it again to retry`, at);
    return "failed";
  }
  transition(db, ticketId, "queued", RESUME_REASON, at);
  return "queued";
}

/** The ticket's last implement run, if Forge interrupted it or it stopped for an owner step. */
export function interruptedRun(db: Db, ticketId: number): Run | null {
  const last = db.query<Run, [number]>("SELECT * FROM runs WHERE ticket_id = ? AND stage = 'implement' AND state != 'running' ORDER BY id DESC LIMIT 1").get(ticketId);
  if (last === null) return null;
  const interrupted =
    (last.state === "stopped" && (last.reason === DRAINED_REASON || last.reason === STUCK_REASON || last.reason?.startsWith(OWNER_STEP_PREFIX) === true)) ||
    (last.state === "failed" && last.reason === CRASH_REASON);
  return interrupted ? last : null;
}

export interface Salvaged {
  /** The interrupted run. */
  from: number;
  /** Per repo folder: Forge's copy holding the agent's branch, and the commit the branch started from. */
  repos: Map<string, { trusted: string; baseSha: string }>;
  commits: number;
  /** The interrupted run's folders, to delete once the new run has what it needs. */
  folders: string[];
}

/**
 * The commits an interrupted run's agent made, collected into Forge's copy of
 * each repo, or null when there's nothing to resume from.
 */
export async function salvage(db: Db, home: string, runsDir: string, ticketId: number, manifest: Manifest): Promise<Salvaged | null> {
  const old = interruptedRun(db, ticketId);
  if (old === null) return null;
  const base = ticketEvents(db, ticketId).find((e) => e.kind === "workspace" && e.run_id === old.id)?.data.base as
    | Record<string, { sha: string; branch: string; default: string }>
    | undefined;
  const root = join(runsDir, String(old.id));
  const trustedRoot = join(paths(home).repos, String(old.id));
  if (base === undefined || !existsSync(root) || !existsSync(trustedRoot)) return null;
  const ws: Workspace = {
    runId: old.id,
    ticketId,
    branch: agentBranch(ticketId),
    root,
    repos: manifest.repos
      .filter((r) => base[r.dir] !== undefined && existsSync(join(root, r.dir)))
      .map((r) => ({ ...r, trusted: join(trustedRoot, `${r.dir}.git`), workspace: join(root, r.dir), defaultBranch: base[r.dir]!.default, baseBranch: base[r.dir]!.branch, baseSha: base[r.dir]!.sha })),
  };
  const folders = [root, trustedRoot];
  const commits = await collectCommits(ws);
  const made = [...commits.values()].reduce((n, c) => n + c.length, 0);
  if (made === 0) {
    for (const f of folders) rmSync(f, { recursive: true, force: true });
    return null;
  }
  const repos = new Map(ws.repos.filter((r) => (commits.get(r.dir) ?? []).length > 0).map((r) => [r.dir, { trusted: r.trusted, baseSha: r.baseSha }]));
  recordEvent(db, { kind: "run.salvaged", ticketId, runId: old.id, data: { commits: made } });
  return { from: old.id, repos, commits: made, folders };
}
