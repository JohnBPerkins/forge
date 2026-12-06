/**
 * The morning brief and evening summary (Phase 4 task 5). Forge writes them
 * itself, from its own records, on the job schedule, and shows them at the top
 * of Needs you. Nothing is pushed anywhere (task 3).
 *
 * One is written only if something changed since the last one: a ticket
 * shipped, stopped or was added, a pull request was merged or closed, a
 * problem came up. A quiet night writes nothing.
 *
 * - Morning: what happened overnight, what needs you, what's stuck.
 * - Evening: what shipped today, what's still open.
 */
import type { Db } from "./db";
import { recordEvent } from "./events";
import { focusQueue } from "./focus";
import type { Ticket } from "./tickets";

export type SummaryKind = "morning" | "evening";

export interface SummarySection {
  heading: string;
  lines: string[];
}

export interface Summary {
  id: number;
  kind: SummaryKind;
  at: string;
  sections: SummarySection[];
  seen_at: string | null;
}

/** The events that count as something changing. */
const CHANGES = ["ticket.state", "ticket.added", "pr.state", "problem", "epic.approved"] as const;
/** A run going this long is called stuck in the morning brief. */
const STUCK_RUNNING_MS = 2 * 60 * 60_000;
/** A decision waiting this long is called stuck too. */
const STUCK_WAITING_MS = 2 * 24 * 60 * 60_000;

interface Change {
  kind: string;
  ticket_id: number | null;
  data: Record<string, unknown>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function title(db: Db, id: number | null): string {
  if (id === null) return "";
  const t = db.query<{ title: string }, [number]>("SELECT title FROM tickets WHERE id = ?").get(id);
  return t === null ? `#${id}` : `#${id} ${t.title}`;
}

/** Everything that changed since `since`, oldest first. */
function changesSince(db: Db, since: string): Change[] {
  return db
    .query<{ kind: string; ticket_id: number | null; data: string }, [string]>(`SELECT kind, ticket_id, data FROM events WHERE at > ? AND kind IN (${CHANGES.map((k) => `'${k}'`).join(", ")}) ORDER BY id`)
    .all(since)
    .map((e) => ({ kind: e.kind, ticket_id: e.ticket_id, data: JSON.parse(e.data) as Record<string, unknown> }));
}

function shipped(db: Db, changes: Change[]): string[] {
  const merged = changes.filter((c) => c.kind === "pr.state" && c.data.state === "merged").map((c) => `Merged: ${c.data.repo} #${c.data.number}${c.ticket_id !== null ? `, ${title(db, c.ticket_id)}` : ""}`);
  const done = changes.filter((c) => c.kind === "ticket.state" && c.data.to === "done").length;
  return [...merged, ...(done > 0 ? [`${plural(done, "ticket")} finished`] : [])];
}

function needsYou(db: Db, now: Date, sandboxes: number): string[] {
  const q = focusQueue(db, now, sandboxes);
  if (q.decisions.length === 0) return ["Nothing needs you."];
  return [`${plural(q.decisions.length, "decision")}, about ${q.total_min} min in all. First:`, ...q.decisions.slice(0, 3).map((d) => `${d.title} (${d.why})`)];
}

/**
 * Write the morning brief or evening summary, if anything changed since the
 * last one (or the last day, before the first). Returns it, or null when
 * nothing changed and nothing was written.
 */
export function writeSummary(db: Db, kind: SummaryKind, now: Date, sandboxes: number): Summary | null {
  const last = db.query<{ at: string }, []>("SELECT at FROM summaries ORDER BY id DESC LIMIT 1").get();
  const since = last?.at ?? new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  const changes = changesSince(db, since);
  if (changes.length === 0) return null;

  const sections: SummarySection[] = [];
  if (kind === "morning") {
    // Waiting on you covers plans ready and steps asked for as well as stopped runs; failed is Forge's own trouble.
    const stopped = changes
      .filter((c) => c.kind === "ticket.state" && (c.data.to === "needs_you" || c.data.to === "failed"))
      .map((c) => `${c.data.to === "failed" ? "Failed" : "Waiting on you"}: ${title(db, c.ticket_id)}${typeof c.data.reason === "string" ? `: ${c.data.reason}` : ""}`);
    const problems = changes.filter((c) => c.kind === "problem").map((c) => `Problem: ${String(c.data.title)}${typeof c.data.count === "number" && c.data.count > 1 ? ` (seen ${c.data.count} times)` : ""}`);
    const overnight = [...shipped(db, changes), ...stopped, ...problems];
    sections.push({ heading: "Overnight", lines: overnight.length > 0 ? overnight : ["Tickets were added; nothing finished or stopped."] });
    sections.push({ heading: "Needs you", lines: needsYou(db, now, sandboxes) });
    const running = db.query<Ticket & { started: string }, []>("SELECT t.*, r.started_at AS started FROM tickets t JOIN runs r ON r.ticket_id = t.id AND r.state = 'running' WHERE t.state = 'running'").all();
    const waiting = db.query<Ticket, []>("SELECT * FROM tickets WHERE state IN ('needs_you', 'failed')").all();
    const stuck = [
      ...running.filter((t) => now.getTime() - Date.parse(t.started) > STUCK_RUNNING_MS).map((t) => `Running over 2 hours: #${t.id} ${t.title}`),
      ...waiting.filter((t) => now.getTime() - Date.parse(t.updated_at) > STUCK_WAITING_MS).map((t) => `Waiting on you over 2 days: #${t.id} ${t.title}`),
    ];
    sections.push({ heading: "Stuck", lines: stuck.length > 0 ? stuck : ["Nothing is stuck."] });
  } else {
    const today = shipped(db, changes);
    sections.push({ heading: "Shipped today", lines: today.length > 0 ? today : ["Nothing shipped today."] });
    const count = (state: string) => db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM tickets WHERE state = ?").get(state)?.n ?? 0;
    sections.push({ heading: "Still open", lines: [`${count("running")} running, ${count("queued")} queued.`, ...needsYou(db, now, sandboxes)] });
  }
  const row = db
    .query<{ id: number }, [string, string, string]>("INSERT INTO summaries (kind, at, content) VALUES (?, ?, ?) RETURNING id")
    .get(kind, now.toISOString(), JSON.stringify({ sections })) as { id: number };
  recordEvent(db, { kind: "summary", data: { id: row.id, kind } }, now);
  return { id: row.id, kind, at: now.toISOString(), sections, seen_at: null };
}

/** The newest summary the owner hasn't marked seen, or null. */
export function unseenSummary(db: Db): Summary | null {
  const r = db.query<{ id: number; kind: SummaryKind; at: string; content: string; seen_at: string | null }, []>("SELECT * FROM summaries WHERE seen_at IS NULL ORDER BY id DESC LIMIT 1").get();
  return r === null ? null : { id: r.id, kind: r.kind, at: r.at, sections: (JSON.parse(r.content) as { sections: SummarySection[] }).sections, seen_at: r.seen_at };
}

/** Mark a summary, and every earlier one, seen. */
export function markSeen(db: Db, id: number, at: Date = new Date()): void {
  db.run("UPDATE summaries SET seen_at = ? WHERE id <= ? AND seen_at IS NULL", [at.toISOString(), id]);
}
