/**
 * Epics (Phase 3, task 4). An idea that intake placed in a project becomes an
 * epic; the planner splits its spec into child tickets, each with declared
 * paths, an acceptance command and dependencies; the owner approves the plan
 * once, and its children are queued.
 *
 * Approval covers the epic's limits: `child_tickets_per_epic` children are
 * queued and any more wait in Needs you, and once the epic's spend (planning
 * and children together) reaches `spend_per_epic_usd`, children still queued
 * wait in Needs you instead of starting (`epicHold`, at claim time).
 */
import type { Db } from "./db";
import { recordEvent } from "./events";
import { runStage, SHUTDOWN_REASON, type FlowDeps, type FlowOutcome } from "./flow";
import { loadManifest, type Manifest } from "./manifest";
import type { PlannedTicket } from "./result";
import { renderPlan, returnOrWait } from "./reviews";
import { requeueOrFail } from "./resume";
import { getTicket, planOf, specOf, transition, type Ticket } from "./tickets";
import { ticketEvents } from "./events";
import { recordPr, ticketPrs } from "./prs";
import type { GitHubClient } from "../git/github";
import { epicBranch } from "../git/push";
import type { Published } from "../git/publish";

export class EpicError extends Error {
  override name = "EpicError";
}

/** Problems with a plan against its project: paths outside its repos. */
export function planProblems(plan: PlannedTicket[], manifest: Manifest): string[] {
  const dirs = manifest.repos.map((r) => r.dir);
  const problems: string[] = [];
  for (const c of plan) {
    const outside = c.paths.filter((p) => !dirs.some((d) => p === d || p.startsWith(`${d}/`)));
    if (outside.length > 0) problems.push(`"${c.key}" declares paths outside the project's repos (${dirs.join(", ")}): ${outside.join(", ")}`);
  }
  return problems;
}

/** Plan a claimed epic, and leave it in Needs you with its plan, or with why there isn't one. */
export async function runPlan(deps: FlowDeps, epicId: number): Promise<FlowOutcome> {
  const { db } = deps;
  const epic = getTicket(db, epicId);
  if (epic === null || epic.state !== "running" || epic.type !== "epic") throw new Error(`ticket ${epicId} isn't a running epic`);
  const out = await runStage(deps, epicId, "plan");
  const end = (state: FlowOutcome["state"], reason: string): FlowOutcome => {
    transition(db, epicId, state, reason);
    return { runId: out.runId, state, reason, prs: [] };
  };
  // A shutdown sends it back to the queue (task 10); Forge's own trouble fails; anything else waits for the owner.
  if (!out.ok && out.reason === SHUTDOWN_REASON) return requeued(db, epicId, out.runId);
  if (!out.ok) return end(out.reason.startsWith("Forge error:") ? "failed" : "needs_you", out.reason);
  const manifest = loadManifest(deps.home, epic.project);
  const plan = out.result.children;
  const problems = planProblems(plan, manifest);
  if (problems.length > 0) return end("needs_you", `the plan can't be used: ${problems.join("; ")}`);
  db.run("UPDATE tickets SET plan = ? WHERE id = ?", [JSON.stringify(plan), epicId]);
  const limit = manifest.limits.child_tickets_per_epic;
  const over = plan.length > limit ? ` (the epic's limit is ${limit}; the rest will wait for you)` : "";
  const ready = `plan ready: ${plan.length} ${plan.length === 1 ? "ticket" : "tickets"}${over}`;

  // Plan review (task 6) before the owner sees it; a rejected plan goes back to the planner once.
  if (!manifest.reviews.includes("plan")) return end("needs_you", ready);
  if (deps.signal?.aborted === true) return requeued(db, epicId, out.runId);
  const review = await runStage(deps, epicId, "plan_review", renderPlan(plan));
  if (!review.ok) {
    if (review.reason === SHUTDOWN_REASON) return requeued(db, epicId, review.runId);
    return end("needs_you", `${ready}; its review didn't finish: ${review.reason}`);
  }
  // Its summary and comments are the latest result, which the app shows with the plan.
  if (review.result.verdict === "approve") return end("needs_you", `${ready}; the plan reviewer approved it`);
  const back = returnOrWait(db, getTicket(db, epicId)!, "plan_review", review.result);
  return { runId: review.runId, state: back.state, reason: back.reason, prs: [] };
}

/** A drained planning run: the epic goes back to the queue, unless Forge has interrupted it too often. */
function requeued(db: Db, epicId: number, runId: number): FlowOutcome {
  const state = requeueOrFail(db, epicId);
  return { runId, state: state === "queued" ? "queued" : "failed", reason: getTicket(db, epicId)?.reason ?? null, prs: [] };
}

/** Children in an order where each comes after what it depends on. The plan has no cycles (result.ts refuses them). */
function dependencyOrder(plan: PlannedTicket[]): PlannedTicket[] {
  const done = new Set<string>();
  const out: PlannedTicket[] = [];
  while (out.length < plan.length) {
    for (const c of plan) {
      if (!done.has(c.key) && c.depends_on.every((k) => done.has(k))) {
        out.push(c);
        done.add(c.key);
      }
    }
  }
  return out;
}

/**
 * The owner approves an epic's plan: its children become tickets in dependency
 * order, the first `child_tickets_per_epic` queued and the rest waiting in
 * Needs you, and the epic is done. Returns the children.
 */
export function approveEpic(db: Db, home: string, epicId: number, by = "owner", at: Date = new Date()): Ticket[] {
  const epic = getTicket(db, epicId);
  if (epic === null || epic.type !== "epic") throw new EpicError(`ticket ${epicId} isn't an epic`);
  const plan = planOf(epic);
  if (epic.state !== "needs_you" || plan === null) throw new EpicError(`epic ${epicId} has no plan waiting for approval`);
  const limit = loadManifest(home, epic.project).limits.child_tickets_per_epic;
  return db.transaction(() => {
    const ids = new Map<string, number>();
    const children: Ticket[] = [];
    for (const [i, c] of dependencyOrder(plan).entries()) {
      const now = at.toISOString();
      const row = db
        .query<Ticket, [string, string, string, string | null, number, string, string, string, string, string]>(
          // Approved by the owner just now: unblocked, so they go first.
          `INSERT INTO tickets (type, project, title, body, accept, parent_id, depends_on, paths, depth, state, unblocked_at, created_at, updated_at)
           VALUES ('ticket', ?, ?, ?, ?, ?, ?, ?, 1, 'queued', ?, ?, ?) RETURNING *`,
        )
        .get(epic.project, c.title, c.body, c.accept, epicId, JSON.stringify(c.depends_on.map((k) => ids.get(k))), JSON.stringify(c.paths), now, now, now) as Ticket;
      ids.set(c.key, row.id);
      recordEvent(db, { kind: "ticket.added", ticketId: row.id, data: { project: epic.project, title: c.title, epic: epicId } }, at);
      children.push(i < limit ? row : transition(db, row.id, "needs_you", `over epic #${epicId}'s limit of ${limit} tickets; queue it if you want it`, at));
    }
    const queued = Math.min(children.length, limit);
    recordEvent(db, { kind: "epic.approved", ticketId: epicId, data: { by, queued, waiting: children.length - queued, children: children.map((c) => c.id) } }, at);
    transition(db, epicId, "done", `approved: ${queued} ${queued === 1 ? "ticket" : "tickets"} queued${children.length > queued ? `, ${children.length - queued} waiting for you` : ""}`, at);
    return children;
  })();
}

/** An epic's spend so far: its own runs (intake, planning) and its children's. */
export function epicSpend(db: Db, epicId: number): number {
  return (
    db
      .query<{ usd: number | null }, [number, number]>("SELECT SUM(api_cost_usd) AS usd FROM spend WHERE ticket_id = ? OR ticket_id IN (SELECT id FROM tickets WHERE parent_id = ?)")
      .get(epicId, epicId)?.usd ?? 0
  );
}

/**
 * Why a queued ticket mustn't start yet, or null if it may: a dependency not
 * done yet, or its epic's spend limit reached. `perEpic` is the project's
 * `spend_per_epic_usd`, or null when its manifest won't load.
 */
export function epicHold(db: Db, t: Ticket, perEpic: number | null): { wait: true } | { needsYou: string } | null {
  const deps = JSON.parse(t.depends_on) as number[];
  if (deps.length > 0) {
    const open = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM tickets WHERE id IN (${deps.map(Number).join(",")}) AND state != 'done'`).get()?.n ?? 0;
    if (open > 0) return { wait: true };
  }
  if (t.parent_id !== null && perEpic !== null) {
    const spent = epicSpend(db, t.parent_id);
    if (spent >= perEpic) return { needsYou: `epic #${t.parent_id} has spent $${spent.toFixed(2)} of its $${perEpic} limit` };
  }
  return null;
}

/**
 * Once every child of an epic is done (closed ones aside), open one PR per
 * repo from the epic's branch to the default branch, on the epic. Does nothing
 * if a child is still to come, or the epic already has its PRs.
 */
export async function openEpicPrIfDone(db: Db, github: GitHubClient, epicId: number, runId: number): Promise<Published[]> {
  const epic = getTicket(db, epicId);
  if (epic === null || epic.type !== "epic") return [];
  const kids = db.query<Ticket, [number]>("SELECT * FROM tickets WHERE parent_id = ? AND state != 'closed' ORDER BY id").all(epicId);
  if (kids.length === 0 || kids.some((k) => k.state !== "done") || ticketPrs(db, epicId).length > 0) return [];
  // The repos children were merged into, from their events.
  const merged = new Map<string, { defaultBranch: string }>();
  for (const k of kids) {
    for (const e of ticketEvents(db, k.id).filter((x) => x.kind === "epic.merged")) {
      merged.set(String(e.data.repo), { defaultBranch: String(e.data.defaultBranch) });
    }
  }
  const spec = specOf(epic);
  const body = [
    `## Epic #${epic.id}: ${epic.title}`,
    spec?.body.trim() ?? epic.body.trim(),
    "### Tickets",
    kids.map((k) => `- #${k.id} ${k.title}`).join("\n"),
    `Forge merged each ticket into \`${epicBranch(epicId)}\` after its checks passed.`,
  ].join("\n\n");
  const out: Published[] = [];
  for (const [repo, { defaultBranch }] of merged) {
    const pr = await github.createPullRequest({ repo, head: epicBranch(epicId), base: defaultBranch, title: epic.title, body });
    db.transaction(() => {
      // The run that merged the last child opened it.
      recordPr(db, { ticketId: epicId, runId, repo, number: pr.number, url: pr.url });
      recordEvent(db, { kind: "pr", ticketId: epicId, runId, data: { repo, number: pr.number, url: pr.url } });
    })();
    out.push({ repo, pr });
  }
  return out;
}
