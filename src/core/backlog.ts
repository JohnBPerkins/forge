/**
 * The backlog (Phase 3, task 3): work that's accepted but not for now. A
 * backlog item is a ticket in the `parked` state: it doesn't run, doesn't
 * spend and isn't in Needs you. Each project has one, and ideas without a
 * project (project "") have their own.
 *
 * The path through Forge is inbox → backlog → epic:
 * - park: an idea, ticket or plan waiting on the owner (or still queued) goes
 *   to the backlog instead of being rejected;
 * - promote: a parked item goes to intake if it has no project, otherwise to
 *   planning as an epic, with its notes and links in the spec;
 * - revisit: on its `revisit_on` day an item comes back to Needs you;
 * - drop: it's closed.
 */
import type { Db } from "./db";
import { recordEvent } from "./events";
import type { Spec } from "./result";
import { allPrsMerged, getTicket, ideaTitle, NO_PROJECT, specOf, transition, TransitionError, type Ticket } from "./tickets";

export interface BacklogLink {
  kind: "ticket" | "pr" | "problem" | "url";
  /** A ticket or problem id, a PR as owner/repo#n, or a URL. */
  ref: string;
}

/** The details an owner can set on a backlog item. Absent fields stay as they are. */
export interface BacklogFields {
  title?: string;
  why?: string | null;
  size?: "S" | "M" | "L" | null;
  priority?: number;
  tags?: string[];
  links?: BacklogLink[];
  revisit_on?: string | null;
}

export class BacklogError extends Error {
  override name = "BacklogError";
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SIZES = new Set(["S", "M", "L"]);
const LINK_KINDS = new Set(["ticket", "pr", "problem", "url"]);

/** Check fields from the API; throws BacklogError naming the field. */
export function checkFields(f: Record<string, unknown>): BacklogFields {
  const out: BacklogFields = {};
  const known = new Set(["title", "why", "size", "priority", "tags", "links", "revisit_on"]);
  for (const k of Object.keys(f)) if (!known.has(k)) throw new BacklogError(`"${k}": unknown field`);
  if (f.title !== undefined) {
    if (typeof f.title !== "string" || f.title.trim() === "" || f.title.includes("\n")) throw new BacklogError(`"title": one line of text`);
    out.title = f.title.trim();
  }
  if (f.why !== undefined) {
    if (f.why !== null && typeof f.why !== "string") throw new BacklogError(`"why": text or null`);
    out.why = typeof f.why === "string" && f.why.trim() !== "" ? f.why.trim() : null;
  }
  if (f.size !== undefined) {
    if (f.size !== null && !SIZES.has(f.size as string)) throw new BacklogError(`"size": S, M, L or null`);
    out.size = f.size as "S" | "M" | "L" | null;
  }
  if (f.priority !== undefined) {
    if (typeof f.priority !== "number" || !Number.isInteger(f.priority)) throw new BacklogError(`"priority": a whole number, higher first`);
    out.priority = f.priority;
  }
  if (f.tags !== undefined) {
    if (!Array.isArray(f.tags) || f.tags.some((t) => typeof t !== "string" || t.trim() === "")) throw new BacklogError(`"tags": a list of words`);
    out.tags = [...new Set((f.tags as string[]).map((t) => t.trim()))];
  }
  if (f.links !== undefined) {
    const ok = Array.isArray(f.links) && f.links.every((l) => typeof l === "object" && l !== null && LINK_KINDS.has((l as BacklogLink).kind) && typeof (l as BacklogLink).ref === "string" && (l as BacklogLink).ref.trim() !== "");
    if (!ok) throw new BacklogError(`"links": a list of { kind: ticket, pr, problem or url; ref }`);
    out.links = (f.links as BacklogLink[]).map((l) => ({ kind: l.kind, ref: l.ref.trim() }));
  }
  if (f.revisit_on !== undefined) {
    if (f.revisit_on !== null && (typeof f.revisit_on !== "string" || !DAY.test(f.revisit_on) || Number.isNaN(Date.parse(f.revisit_on)))) {
      throw new BacklogError(`"revisit_on": a day as YYYY-MM-DD, or null`);
    }
    out.revisit_on = f.revisit_on as string | null;
  }
  return out;
}

function setFields(db: Db, id: number, f: BacklogFields, at: Date): Ticket {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  const put = (col: string, v: string | number | null) => {
    sets.push(`${col} = ?`);
    values.push(v);
  };
  if (f.title !== undefined) put("title", f.title);
  if (f.why !== undefined) put("why", f.why);
  if (f.size !== undefined) put("size", f.size);
  if (f.priority !== undefined) put("priority", f.priority);
  if (f.tags !== undefined) put("tags", JSON.stringify(f.tags));
  if (f.links !== undefined) put("links", JSON.stringify(f.links));
  if (f.revisit_on !== undefined) put("revisit_on", f.revisit_on);
  put("updated_at", at.toISOString());
  return db.query<Ticket, (string | number | null)[]>(`UPDATE tickets SET ${sets.join(", ")} WHERE id = ? RETURNING *`).get(...values, id) as Ticket;
}

/** A new backlog item, straight from the owner: an idea with or without a project. */
export function addToBacklog(db: Db, project: string, text: string, f: BacklogFields = {}, at: Date = new Date()): Ticket {
  const now = at.toISOString();
  return db.transaction(() => {
    const row = db
      .query<Ticket, [string, string, string, string, string]>(
        `INSERT INTO tickets (type, project, title, body, state, created_at, updated_at) VALUES ('idea', ?, ?, ?, 'parked', ?, ?) RETURNING *`,
      )
      .get(project, ideaTitle(text), text.trim(), now, now) as Ticket;
    recordEvent(db, { kind: "ticket.added", ticketId: row.id, data: { type: "idea", project, title: row.title, backlog: true } }, at);
    return setFields(db, row.id, f, at);
  })();
}

/** Put an idea, ticket or plan in the backlog instead of rejecting it. */
export function park(db: Db, id: number, f: BacklogFields = {}, by = "owner", at: Date = new Date()): Ticket {
  return db.transaction(() => {
    transition(db, id, "parked", `parked in the backlog by ${by}`, at);
    return setFields(db, id, f, at);
  })();
}

/** Change a backlog item's details. */
export function editItem(db: Db, id: number, f: BacklogFields, at: Date = new Date()): Ticket {
  const t = getTicket(db, id);
  if (t === null) throw new BacklogError(`ticket ${id} not found`);
  if (t.state !== "parked") throw new BacklogError(`ticket ${id} isn't in the backlog`);
  return setFields(db, id, f, at);
}

/** What a promoted item's planner reads: its spec (or text), then why it matters and its links. */
export function promotedSpec(t: Ticket): Spec {
  const spec = specOf(t);
  const links = JSON.parse(t.links) as BacklogLink[];
  const parts = [(spec?.body ?? t.body).trim()];
  if (t.why !== null) parts.push(`## Why it matters\n\n${t.why}`);
  if (links.length > 0) parts.push(`## Links\n\n${links.map((l) => `- ${l.kind}: ${l.ref}`).join("\n")}`);
  return { project: t.project, new_project: null, title: spec?.title ?? t.title, body: parts.filter((p) => p !== "").join("\n\n") };
}

/**
 * Take an item out of the backlog: one with no project goes to intake as an
 * idea; one in a project goes to planning as an epic, its notes and links in
 * the spec the planner reads. One whose PRs all merged is done instead.
 */
export function promote(db: Db, id: number, by = "owner", at: Date = new Date()): Ticket {
  return db.transaction(() => {
    const t = getTicket(db, id);
    if (t === null) throw new BacklogError(`ticket ${id} not found`);
    if (t.state !== "parked") throw new TransitionError(id, t.state, "queued");
    // Its work already merged on GitHub: done, not planned again (a planner with nothing left to do returns an empty plan).
    if (allPrsMerged(db, id)) {
      recordEvent(db, { kind: "backlog.promoted", ticketId: id, data: { by, to: "done" } }, at);
      return transition(db, id, "done", "its pull request was already merged on GitHub", at);
    }
    if (t.project === NO_PROJECT) {
      db.run("UPDATE tickets SET type = 'idea', revisit_on = NULL WHERE id = ?", [id]);
      recordEvent(db, { kind: "backlog.promoted", ticketId: id, data: { by, to: "intake" } }, at);
    } else {
      // A fresh plan from the spec as it stands now.
      db.run("UPDATE tickets SET type = 'epic', spec = ?, plan = NULL, revisit_on = NULL WHERE id = ?", [JSON.stringify(promotedSpec(t)), id]);
      recordEvent(db, { kind: "backlog.promoted", ticketId: id, data: { by, to: "planning" } }, at);
    }
    db.run("UPDATE tickets SET unblocked_at = ? WHERE id = ?", [at.toISOString(), id]);
    return transition(db, id, "queued", undefined, at);
  })();
}

/** Bring back to Needs you every parked item whose revisit day has come. Returns them. */
export function revisitDue(db: Db, at: Date = new Date()): Ticket[] {
  const today = at.toISOString().slice(0, 10);
  const due = db.query<Ticket, [string]>("SELECT * FROM tickets WHERE state = 'parked' AND revisit_on IS NOT NULL AND revisit_on <= ? ORDER BY id").all(today);
  return due.map((t) =>
    db.transaction(() => {
      db.run("UPDATE tickets SET revisit_on = NULL WHERE id = ?", [t.id]);
      return transition(db, t.id, "needs_you", `back from the backlog on its revisit day${t.why !== null ? `: ${t.why}` : ""}`, at);
    })(),
  );
}
