/**
 * Proposed tickets (Phase 3, task 5): an agent asks for follow-up work through
 * the agent API's `propose_ticket`, and Forge decides.
 *
 * A proposal runs on its own only when it's inside an approved epic's scope
 * and limits: it declares paths, all within the paths the epic's plan
 * declared (and the project's repos); it's no deeper than `ticket_depth`; the
 * epic has fewer than `child_tickets_per_epic` tickets; and the epic's spend
 * is under `spend_per_epic_usd`. Then it's queued as a child of the epic.
 * Anything else is kept too, but waits in Needs you with the reasons.
 */
import type { Db } from "./db";
import { epicSpend } from "./epics";
import { recordEvent } from "./events";
import { loadManifest, type Manifest } from "./manifest";
import { getTicket, NO_PROJECT, planOf, transition, type Ticket } from "./tickets";

export interface Proposal {
  title: string;
  body: string;
  accept: string | null;
  /** From the run folder, starting with the repo's folder, as a plan declares them. */
  paths: string[];
}

export class ProposalError extends Error {
  override name = "ProposalError";
}

const under = (path: string, scope: string) => path === scope || path.startsWith(`${scope.replace(/\/$/, "")}/`);

/** Why a proposal from `from` can't run without the owner; empty when it can. */
export function outsideScope(db: Db, manifest: Manifest, from: Ticket, epic: Ticket | null, p: Proposal): string[] {
  if (epic === null) return ["it isn't part of an approved epic"];
  if (epic.state !== "done") return [`epic #${epic.id} isn't approved yet`];
  const reasons: string[] = [];
  const scope = (planOf(epic) ?? []).flatMap((c) => c.paths);
  const dirs = manifest.repos.map((r) => r.dir);
  if (p.paths.length === 0) reasons.push("it declares no paths");
  const outside = p.paths.filter((x) => !scope.some((s) => under(x, s)) || !dirs.some((d) => under(x, d)));
  if (outside.length > 0) reasons.push(`it changes paths outside epic #${epic.id}'s plan: ${outside.join(", ")}`);
  const depth = from.depth + 1;
  if (depth > manifest.limits.ticket_depth) reasons.push(`it would be ${depth} deep, past the limit of ${manifest.limits.ticket_depth}`);
  const children = db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM tickets WHERE parent_id = ?").get(epic.id)?.n ?? 0;
  if (children >= manifest.limits.child_tickets_per_epic) reasons.push(`epic #${epic.id} already has ${children} tickets, its limit`);
  const spent = epicSpend(db, epic.id);
  if (spent >= manifest.limits.spend_per_epic_usd) reasons.push(`epic #${epic.id} has spent $${spent.toFixed(2)} of its $${manifest.limits.spend_per_epic_usd}`);
  return reasons;
}

/** Record a proposal from the run working on `fromId`: queued inside its epic's scope, otherwise waiting for the owner. */
export function proposeTicket(db: Db, home: string, fromId: number, p: Proposal, at: Date = new Date()): { ticket: Ticket; reasons: string[] } {
  const from = getTicket(db, fromId);
  if (from === null) throw new ProposalError(`ticket ${fromId} not found`);
  if (from.project === NO_PROJECT) throw new ProposalError("an idea without a project can't propose tickets");
  if (p.title.trim() === "" || p.title.includes("\n")) throw new ProposalError("title: one line of text");
  const manifest = loadManifest(home, from.project);
  const epicId = from.type === "epic" ? from.id : from.parent_id;
  const epic = epicId === null ? null : getTicket(db, epicId);
  return db.transaction(() => {
    const reasons = outsideScope(db, manifest, from, epic, p);
    const now = at.toISOString();
    const row = db
      .query<Ticket, [string, string, string, string | null, number | null, string, number, string, string]>(
        `INSERT INTO tickets (type, project, title, body, accept, parent_id, paths, depth, state, created_at, updated_at)
         VALUES ('ticket', ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?) RETURNING *`,
      )
      // A proposal under an approved epic belongs to it, waiting or not, so it counts toward the epic's limits.
      .get(from.project, p.title.trim(), p.body, p.accept, epic?.state === "done" ? epic.id : null, JSON.stringify(p.paths), from.depth + 1, now, now) as Ticket;
    recordEvent(db, { kind: "ticket.added", ticketId: row.id, data: { project: from.project, title: row.title, proposed_by: from.id } }, at);
    recordEvent(db, { kind: "ticket.proposed", ticketId: from.id, data: { ticket: row.id, title: row.title, queued: reasons.length === 0, reasons } }, at);
    const ticket = reasons.length === 0 ? row : transition(db, row.id, "needs_you", `proposed by #${from.id}, outside what runs on its own: ${reasons.join("; ")}`, at);
    return { ticket, reasons };
  })();
}
