/** Tickets and their states. The only way a ticket changes state is `transition`. */
import type { Db } from "./db";
import { recordEvent } from "./events";
import type { OwnerStep, PlannedEpic, PlannedTicket, Spec, TicketHost } from "./result";
import { reportProblem } from "./problems";

// parked: in the backlog, accepted but not scheduled (src/core/backlog.ts).
export const TICKET_STATES = ["queued", "running", "needs_you", "done", "failed", "closed", "parked"] as const;
export type TicketState = (typeof TICKET_STATES)[number];

/** A ticket to implement, an idea for intake (Phase 3 task 2), or an epic (task 4). */
export type TicketType = "ticket" | "idea" | "epic" | "job";

/** An idea's project before intake picks one. */
export const NO_PROJECT = "";

export interface Ticket {
  id: number;
  type: TicketType;
  /** NO_PROJECT for an idea intake hasn't placed yet. */
  project: string;
  title: string;
  body: string;
  accept: string | null;
  state: TicketState;
  reason: string | null;
  /** The owner's note for the next agent, from Send back. */
  note: string | null;
  /** Run next raises it; the queue runs highest first, then oldest. */
  priority: number;
  /** Intake's spec for an idea, as JSON; null until there is one. */
  spec: string | null;
  /** A child ticket's epic. */
  parent_id: number | null;
  /** Ticket ids that must be done first, as JSON. */
  depends_on: string;
  /** The paths a child ticket declares it will change, as JSON. */
  paths: string;
  /** Hosts granted to this ticket's sandboxes beyond the manifest's egress, as JSON TicketHost[]. */
  hosts: string;
  /** Why the owner allowed this ticket to change CI; null, the default, means it may not. */
  ci: string | null;
  /** YYYY-MM-DD (local) a deferred decision comes back on; null when it isn't deferred. */
  deferred_until: string | null;
  defer_reason: string | null;
  /** How often this decision was deferred; a third time is refused. */
  defer_count: number;
  /** An epic's plan, as JSON; null until the planner writes one. */
  plan: string | null;
  /** The epics the planner split a too-big epic into, as JSON PlannedEpic[]; null unless it did. */
  split: string | null;
  /** A backlog item's details (src/core/backlog.ts). */
  why: string | null;
  size: "S" | "M" | "L" | null;
  /** JSON list of strings. */
  tags: string;
  /** JSON list of BacklogLink. */
  links: string;
  /** YYYY-MM-DD: a parked item comes back to Needs you on this day. */
  revisit_on: string | null;
  /** 0 for the owner's work, 1 for a planned child, +1 per proposal below it. */
  depth: number;
  /** When the owner last put it back in the queue; the scheduler runs it first. */
  unblocked_at: string | null;
  /** The job a ticket was made for (jobs/<name>.yaml); a read-only job's run has type `job`. */
  job: string | null;
  /** The step it waits on the owner for, as JSON OwnerStep; null unless it's in Needs you for one. */
  owner_step: string | null;
  created_at: string;
  updated_at: string;
}

/** Every allowed state change. Anything else throws. */
const ALLOWED: Record<TicketState, readonly TicketState[]> = {
  // needs_you: a child held back by its epic's limits before it runs. parked: into the backlog.
  // done (here, from failed and from parked): only once its PRs have merged on GitHub (checked in transition).
  queued: ["running", "closed", "needs_you", "parked", "done"],
  // queued: one stage handing the ticket to the next (intake to planning).
  running: ["done", "needs_you", "failed", "queued"],
  // done: an epic the owner approved; its children carry the work on. Or its PRs merged on GitHub.
  needs_you: ["queued", "closed", "done", "parked"],
  failed: ["queued", "closed", "parked", "done"],
  // Only while it has an open PR (checked in transition): the owner sent it back or rejected it in the diff viewer (Phase 4 task 6).
  done: ["queued", "closed"],
  closed: [],
  // queued: promoted; needs_you: its revisit day came; closed: dropped.
  parked: ["queued", "needs_you", "closed", "done"],
};

/** States a ticket leaves for done only because its PRs merged on GitHub. */
const DONE_BY_MERGE: readonly TicketState[] = ["queued", "failed", "parked"];

/** Whether a ticket has PRs and every one of them merged. */
export function allPrsMerged(db: Db, id: number): boolean {
  const r = db.query<{ n: number; merged: number }, [number]>("SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE state = 'merged') AS merged FROM prs WHERE ticket_id = ?").get(id)!;
  return r.n > 0 && r.merged === r.n;
}

/** The queue's order: Run next first, then oldest. */
export const QUEUE_ORDER = "priority DESC, id";

export class TransitionError extends Error {
  constructor(
    readonly ticketId: number,
    readonly from: TicketState,
    readonly to: TicketState,
  ) {
    super(`ticket ${ticketId}: can't go from ${from} to ${to}`);
    this.name = "TransitionError";
  }
}

export interface NewTicket {
  project: string;
  title: string;
  body?: string;
  accept?: string;
  /** The owner allows it to change CI, and why (Phase 4 task 17). */
  ci?: string;
  /** Tickets (or epics) it starts after: each must be done (an epic, landed) first. */
  after?: number[];
}

/** A change the owner asked for that Forge won't make: a bad dependency, or a ticket that can't be edited now. */
export class TicketEditError extends Error {
  override name = "TicketEditError";
}

/**
 * Check what a ticket in `project` may start after: tickets that exist, in
 * the same project, not closed (it would never start), and not waiting on
 * `self` (it would never start either).
 */
export function checkAfter(db: Db, project: string, after: number[], self?: number): number[] {
  const ids = [...new Set(after)];
  for (const id of ids) {
    const t = getTicket(db, id);
    if (t === null) throw new TicketEditError(`there's no ticket #${id}`);
    if (id === self) throw new TicketEditError(`#${id} can't start after itself`);
    if (t.project !== project) throw new TicketEditError(`#${id} is in ${t.project === NO_PROJECT ? "no project" : t.project}, not ${project}`);
    if (t.state === "closed") throw new TicketEditError(`#${id} is closed, so this would never start`);
    if (self !== undefined && waitsOn(db, id, self)) throw new TicketEditError(`#${id} already waits for #${self}, so neither would start`);
  }
  return ids;
}

/** Whether ticket `id` waits, directly or not, for `target`. */
function waitsOn(db: Db, id: number, target: number, seen = new Set<number>()): boolean {
  if (seen.has(id)) return false;
  seen.add(id);
  const t = getTicket(db, id);
  return t !== null && (JSON.parse(t.depends_on) as number[]).some((d) => d === target || waitsOn(db, d, target, seen));
}

export function addTicket(db: Db, t: NewTicket, at: Date = new Date()): Ticket {
  const now = at.toISOString();
  return db.transaction(() => {
    const after = t.after === undefined ? [] : checkAfter(db, t.project, t.after);
    const row = db
      .query<Ticket, [string, string, string, string | null, string | null, string, string, string]>(
        `INSERT INTO tickets (project, title, body, accept, ci, depends_on, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?) RETURNING *`,
      )
      .get(t.project, t.title, t.body ?? "", t.accept ?? null, t.ci ?? null, JSON.stringify(after), now, now) as Ticket;
    recordEvent(db, { kind: "ticket.added", ticketId: row.id, data: { project: t.project, title: t.title, ...(t.ci !== undefined && { ci: t.ci }), ...(after.length > 0 && { after }) } }, at);
    return row;
  })();
}

export interface TicketEdit {
  title?: string;
  body?: string;
  accept?: string | null;
  after?: number[];
}

/**
 * Change a queued ticket before an agent picks it up: its title, what the
 * agent reads, its acceptance command, and what it starts after. Only a
 * ticket (not an idea or an epic, which intake and planning write) and only
 * while it's queued: a running agent has already read it.
 */
export function editQueued(db: Db, id: number, f: TicketEdit, at: Date = new Date()): Ticket {
  return db.transaction(() => {
    const t = getTicket(db, id);
    if (t === null) throw new Error(`ticket ${id} not found`);
    if (t.state !== "queued") throw new TicketEditError(`#${id} is ${t.state.replace("_", " ")}, not queued: only a queued ticket can be edited`);
    if (t.type !== "ticket") throw new TicketEditError(`#${id} is an ${t.type}: Forge writes what its agent reads`);
    const title = f.title?.trim();
    if (title !== undefined && (title === "" || title.includes("\n"))) throw new TicketEditError("the title is one line, and not empty");
    const accept = f.accept === undefined ? undefined : f.accept === null || f.accept.trim() === "" ? null : f.accept.trim();
    const after = f.after === undefined ? undefined : checkAfter(db, t.project, f.after, id);
    const next = {
      title: title ?? t.title,
      body: f.body === undefined ? t.body : f.body.trim(),
      accept: accept === undefined ? t.accept : accept,
      depends_on: after === undefined ? t.depends_on : JSON.stringify(after),
    };
    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== t[k]);
    if (changed.length === 0) return t;
    const row = db
      .query<Ticket, [string, string, string | null, string, string, number]>("UPDATE tickets SET title = ?, body = ?, accept = ?, depends_on = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(next.title, next.body, next.accept, next.depends_on, at.toISOString(), id) as Ticket;
    recordEvent(db, { kind: "ticket.edited", ticketId: id, data: { changed: changed.map((k) => (k === "depends_on" ? "after" : k)) } }, at);
    return row;
  })();
}

/** A one-line title for an idea: its first line, cut to 80 characters. */
export function ideaTitle(text: string): string {
  const first = text.trim().split("\n")[0]!.trim();
  return first.length <= 80 ? first : `${first.slice(0, 79).trimEnd()}…`;
}

/** Store an idea for intake: no project yet, its text as the body. */
export function addIdea(db: Db, text: string, at: Date = new Date()): Ticket {
  const now = at.toISOString();
  return db.transaction(() => {
    const row = db
      .query<Ticket, [string, string, string, string]>(
        `INSERT INTO tickets (type, project, title, body, state, created_at, updated_at)
         VALUES ('idea', '', ?, ?, 'queued', ?, ?) RETURNING *`,
      )
      .get(ideaTitle(text), text.trim(), now, now) as Ticket;
    recordEvent(db, { kind: "ticket.added", ticketId: row.id, data: { type: "idea", project: NO_PROJECT, title: row.title } }, at);
    return row;
  })();
}

/** Record intake's spec on an idea: its project (if it named an existing one), title and spec. */
export function setSpec(db: Db, id: number, spec: Spec, at: Date = new Date()): Ticket {
  return db.transaction(() => {
    const row = db
      .query<Ticket, [string, string, string, string, number]>("UPDATE tickets SET project = ?, title = ?, spec = ?, updated_at = ? WHERE id = ? AND type = 'idea' RETURNING *")
      .get(spec.project ?? NO_PROJECT, spec.title, JSON.stringify(spec), at.toISOString(), id);
    if (row === null) throw new Error(`ticket ${id} isn't an idea`);
    recordEvent(db, { kind: "spec", ticketId: id, data: { ...spec } }, at);
    return row;
  })();
}

/** A ticket's dependencies, as ticket ids. */
export const dependsOn = (t: Ticket): number[] => JSON.parse(t.depends_on) as number[];
/** The hosts granted to this ticket alone; [] for most. */
export const hostsOf = (t: Ticket): TicketHost[] => JSON.parse(t.hosts ?? "[]") as TicketHost[];

/** A child ticket's declared paths. */
export const pathsOf = (t: Ticket): string[] => JSON.parse(t.paths) as string[];

/** An epic's plan, parsed; null when it has none. */
export function planOf(t: Ticket): PlannedTicket[] | null {
  return t.plan === null ? null : (JSON.parse(t.plan) as PlannedTicket[]);
}

/** The epics a too-big epic was split into, parsed; null when it wasn't split. */
export function splitOf(t: Ticket): PlannedEpic[] | null {
  return t.split === null ? null : (JSON.parse(t.split) as PlannedEpic[]);
}

/** An idea's spec, parsed; null when it has none. */
export function specOf(t: Ticket): Spec | null {
  return t.spec === null ? null : (JSON.parse(t.spec) as Spec);
}

/** The owner step a ticket waits on, parsed; null when it waits on none. */
export function ownerStepOf(t: Ticket): OwnerStep | null {
  return t.owner_step === null || t.state !== "needs_you" ? null : (JSON.parse(t.owner_step) as OwnerStep);
}

export function getTicket(db: Db, id: number): Ticket | null {
  return db.query<Ticket, [number]>("SELECT * FROM tickets WHERE id = ?").get(id);
}

export function listTickets(db: Db, state?: TicketState): Ticket[] {
  return state === undefined
    ? db.query<Ticket, []>("SELECT * FROM tickets ORDER BY id").all()
    : db.query<Ticket, [string]>(`SELECT * FROM tickets WHERE state = ? ORDER BY ${state === "queued" ? QUEUE_ORDER : "id"}`).all(state);
}

/** Move a ticket to a new state, with an optional reason, and log it. Throws on a disallowed change. */
export function transition(db: Db, id: number, to: TicketState, reason?: string, at: Date = new Date()): Ticket {
  return db.transaction(() => {
    const t = getTicket(db, id);
    if (t === null) throw new Error(`ticket ${id} not found`);
    if (!ALLOWED[t.state].includes(to)) throw new TransitionError(id, t.state, to);
    // A done ticket moves only while its PR is open: sent back or rejected from the diff viewer.
    if (t.state === "done" && db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM prs WHERE ticket_id = ? AND state = 'open'").get(id)!.n === 0) throw new TransitionError(id, t.state, to);
    // Straight to done without a run only when the owner merged its work on GitHub.
    if (to === "done" && DONE_BY_MERGE.includes(t.state) && !allPrsMerged(db, id)) throw new TransitionError(id, t.state, to);
    // An owner step lasts only while the ticket waits for it; so does a deferral, which belongs to one decision.
    const waiting = to === "needs_you" || to === "failed";
    const row = db
      .query<Ticket, [string, string | null, string, string, number, number]>(
        `UPDATE tickets SET state = ?1, reason = ?2, updated_at = ?3,
           owner_step = CASE WHEN ?4 = 'needs_you' THEN owner_step ELSE NULL END,
           deferred_until = CASE WHEN ?6 THEN deferred_until ELSE NULL END,
           defer_reason = CASE WHEN ?6 THEN defer_reason ELSE NULL END,
           defer_count = CASE WHEN ?6 THEN defer_count ELSE 0 END
         WHERE id = ?5 RETURNING *`,
      )
      .get(to, reason ?? null, at.toISOString(), to, id, waiting ? 1 : 0) as Ticket;
    recordEvent(db, { kind: "ticket.state", ticketId: id, data: { from: t.state, to, reason: reason ?? null } }, at);
    return row;
  })();
}

/** Send a ticket Forge stopped on back to the queue, with an optional note for the next agent. */
export function sendBack(db: Db, id: number, note: string, at: Date = new Date()): Ticket {
  return db.transaction(() => {
    // Only a ticket Forge stopped on; a running one goes back to the queue only when a stage hands it on.
    const t = getTicket(db, id);
    // Or a done one whose PR is still open, which transition checks.
    if (t !== null && t.state !== "needs_you" && t.state !== "failed" && t.state !== "done") throw new TransitionError(id, t.state, "queued");
    transition(db, id, "queued", undefined, at);
    const text = note.trim() === "" ? null : note.trim();
    // A send-back with a reason is a problem too: the same mistake coming back shows up as one.
    if (text !== null && t !== null) reportProblem(db, { kind: "sent_back", project: t.project, title: `Sent back in ${t.project}: ${text.split("\n")[0]!.slice(0, 120)}`, key: text, ticketId: id }, at);
    recordEvent(db, { kind: "ticket.sent_back", ticketId: id, data: { note: text } }, at);
    return db.query<Ticket, [string | null, string, number]>("UPDATE tickets SET note = ?, unblocked_at = ? WHERE id = ? RETURNING *").get(text, at.toISOString(), id) as Ticket;
  })();
}

/** Record the owner step a running ticket's agent stopped on; the stage then moves it to Needs you. */
export function setOwnerStep(db: Db, id: number, step: OwnerStep): void {
  db.run("UPDATE tickets SET owner_step = ? WHERE id = ?", [JSON.stringify(step), id]);
}

/** The owner's answer to a step: done, with what they pasted back, or not, with why. */
export type OwnerStepAnswer = { done: true; text: string } | { done: false; text: string };

/** The note the next run reads after the owner answers its step. */
export function ownerStepNote(step: OwnerStep, answer: OwnerStepAnswer): string {
  if (!answer.done) {
    return `The owner couldn't do the step you asked for (${step.where}): ${answer.text.trim()}\n\nFind another way, or stop with a different step.\n\nThe step was:\n\n${step.do}`;
  }
  return `The owner did the step you asked for (${step.where}).\n\nThe step was:\n\n${step.do}\n\nWhat they pasted back (${step.paste_back}):\n\n${answer.text.trim()}`;
}

/**
 * Answer the step a ticket waits on: it goes back to the queue with the answer
 * as its note, and the next run carries on (an implement run from the same
 * commits). Unlike Send back, this isn't a problem: the agent asked for it.
 */
export function answerOwnerStep(db: Db, id: number, answer: OwnerStepAnswer, at: Date = new Date()): Ticket {
  return db.transaction(() => {
    const t = getTicket(db, id);
    if (t === null) throw new Error(`ticket ${id} not found`);
    const step = ownerStepOf(t);
    if (step === null) throw new TransitionError(id, t.state, "queued");
    const note = ownerStepNote(step, answer);
    transition(db, id, "queued", undefined, at);
    recordEvent(db, { kind: "ticket.owner_step_answered", ticketId: id, data: { done: answer.done, note } }, at);
    return db.query<Ticket, [string, string, number]>("UPDATE tickets SET note = ?, unblocked_at = ? WHERE id = ? RETURNING *").get(note, at.toISOString(), id) as Ticket;
  })();
}

/** Move a queued ticket to the front of the queue. */
export function runNext(db: Db, id: number, at: Date = new Date()): Ticket {
  return db.transaction(() => {
    const t = getTicket(db, id);
    if (t === null) throw new Error(`ticket ${id} not found`);
    if (t.state !== "queued") throw new TransitionError(id, t.state, "queued");
    const top = db.query<{ p: number | null }, []>("SELECT MAX(priority) AS p FROM tickets WHERE state = 'queued'").get()?.p ?? 0;
    recordEvent(db, { kind: "ticket.run_next", ticketId: id }, at);
    return db
      .query<Ticket, [number, string, number]>("UPDATE tickets SET priority = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(top + 1, at.toISOString(), id) as Ticket;
  })();
}
