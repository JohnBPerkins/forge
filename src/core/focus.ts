/**
 * The focus queue (Phase 4 task 4): Needs you, one decision at a time, in the
 * order that gets the most moving soonest.
 *
 * - Order: what a decision unblocks first (tickets waiting on it, a plan's
 *   tickets, and anything that gives idle agents work), then risk (changes to
 *   always-needs-you paths or CI), then age. Each says why it's where it is.
 * - Groups: one project's decisions of one kind come together (its pull
 *   requests, then its plans, and so on), groups in the order of their best.
 * - Estimates: minutes to review, from past review times of that kind in
 *   focus mode (or a default) and, for a pull request, its size.
 * - Defer: a reason and a date. A deferred decision leaves the queue until
 *   then, and can be deferred twice; after that it must be decided or dropped.
 */
import type { Db } from "./db";
import { recordEvent } from "./events";
import { getTicket, TransitionError, type Ticket } from "./tickets";
import { localDayOf } from "./usage-time";
import { reviewBudget } from "./settings";

export type DecisionKind = "pr" | "plan" | "proposal" | "findings" | "stuck";

export const KIND_LABEL: Record<DecisionKind, string> = { pr: "pull requests", plan: "plans", proposal: "proposed tickets", findings: "job findings", stuck: "stopped work" };
/** Minutes, before there are past review times to go on. */
const DEFAULT_MINUTES: Record<DecisionKind, number> = { pr: 5, plan: 4, proposal: 2, findings: 4, stuck: 3 };
/** Of a pull request's changed lines, how many take a minute to read. */
const LINES_PER_MINUTE = 80;
const MAX_ESTIMATE = 60;
export const MAX_DEFERS = 2;

export interface Decision {
  id: number;
  title: string;
  project: string;
  kind: DecisionKind;
  /** `<project> · <kind>`: decisions with the same group come together. */
  group: string;
  /** Tickets it lets move: those waiting on it, or a plan's tickets. */
  unblocks: number;
  /** It changes always-needs-you paths or CI. */
  risky: boolean;
  /** When it started waiting for the owner. */
  since: string;
  /** Why it's where it is in the queue. */
  why: string;
  estimate_min: number;
  /** Times it has been deferred already. */
  deferred: number;
}

export interface FocusQueue {
  decisions: Decision[];
  total_min: number;
  /** Put off until a later day, with why. */
  later: { id: number; title: string; until: string; reason: string }[];
}

export class DeferError extends Error {
  override name = "DeferError";
}

/** Whether a ticket is a decision waiting on the owner, and of which kind; null if it isn't one. */
export function decisionKind(db: Db, t: Ticket): DecisionKind | null {
  if (t.state === "done") return openPrs(db, t.id) > 0 ? "pr" : null;
  if (t.state !== "needs_you" && t.state !== "failed") return null;
  if (t.type === "epic" && (t.plan !== null || t.split !== null)) return "plan";
  // A read-only job's batch of findings (output: decision), such as the backlog grooming pass.
  if (t.type === "job" && db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM events WHERE ticket_id = ? AND kind = 'job.output' AND json_extract(data, '$.to') = 'decision'").get(t.id)?.n) return "findings";
  // Never run: proposed by an agent, or a plan's ticket over its epic's limit.
  const runs = db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM runs WHERE ticket_id = ?").get(t.id)?.n ?? 0;
  return runs === 0 && t.type === "ticket" ? "proposal" : "stuck";
}

const openPrs = (db: Db, id: number) => db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM prs WHERE ticket_id = ? AND state = 'open'").get(id)?.n ?? 0;

function unblocks(db: Db, t: Ticket): number {
  // Tickets that name it as a dependency and aren't finished.
  const waiting = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM tickets WHERE state NOT IN ('done', 'closed') AND EXISTS (SELECT 1 FROM json_each(depends_on) WHERE value = CAST(? AS INTEGER))").get(String(t.id))?.n ?? 0;
  const planned = t.type === "epic" && t.state !== "done" ? (JSON.parse(t.plan ?? t.split ?? "[]") as unknown[]).length : 0;
  return waiting + planned;
}

function risky(db: Db, t: Ticket): boolean {
  if (t.ci !== null) return true;
  // The latest checks' review flags: always-needs-you paths, or a CI change.
  const run = db.query<{ run_id: number }, [number]>("SELECT run_id FROM events WHERE ticket_id = ? AND kind = 'check' ORDER BY id DESC LIMIT 1").get(t.id)?.run_id;
  if (run === undefined) return false;
  return db
    .query<{ data: string }, [number, number]>("SELECT data FROM events WHERE ticket_id = ? AND run_id = ? AND kind = 'check'")
    .all(t.id, run)
    .some((e) => ((JSON.parse(e.data) as { needsReview?: string[] }).needsReview ?? []).length > 0);
}

/** Median past review time of this kind in focus mode, in minutes, or null with none yet. */
function pastMinutes(db: Db, kind: DecisionKind): number | null {
  const ms = db
    .query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'focus.reviewed' ORDER BY id DESC LIMIT 200")
    .all()
    .map((e) => JSON.parse(e.data) as { kind: string; ms: number })
    .filter((d) => d.kind === kind)
    .slice(0, 20)
    .map((d) => d.ms)
    .sort((a, b) => a - b);
  return ms.length === 0 ? null : ms[Math.floor(ms.length / 2)]! / 60_000;
}

function prLines(db: Db, id: number): number | null {
  const rows = db.query<{ data: string }, [number]>("SELECT data FROM events WHERE ticket_id = ? AND kind = 'pr'").all(id).map((e) => (JSON.parse(e.data) as { lines?: number }).lines);
  return rows.some((l) => typeof l === "number") ? rows.reduce<number>((n, l) => n + (l ?? 0), 0) : null;
}

export function estimateMinutes(db: Db, t: Ticket, kind: DecisionKind): number {
  const base = pastMinutes(db, kind) ?? DEFAULT_MINUTES[kind];
  const lines = kind === "pr" ? prLines(db, t.id) : null;
  return Math.min(MAX_ESTIMATE, Math.max(1, Math.round(base + (lines ?? 0) / LINES_PER_MINUTE)));
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function waitedFor(since: string, now: Date): string {
  const min = Math.max(0, Math.round((now.getTime() - Date.parse(since)) / 60_000));
  if (min < 60) return plural(min, "minute");
  if (min < 48 * 60) return plural(Math.round(min / 60), "hour");
  return plural(Math.round(min / (24 * 60)), "day");
}

/** The focus queue as of `now`, for a machine with `sandboxes` slots. */
export function focusQueue(db: Db, now: Date, sandboxes: number): FocusQueue {
  const today = localDayOf(now.toISOString());
  const candidates = db.query<Ticket, []>("SELECT * FROM tickets WHERE state IN ('needs_you', 'failed', 'done')").all();
  const running = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tickets WHERE state = 'running'").get()?.n ?? 0;
  const queued = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tickets WHERE state = 'queued'").get()?.n ?? 0;
  // Agents with nothing to do: a decision that makes work goes first.
  const idle = running < sandboxes && queued === 0;
  const later: FocusQueue["later"] = [];
  const decisions: (Decision & { score: number })[] = [];
  for (const t of candidates) {
    const kind = decisionKind(db, t);
    if (kind === null) continue;
    if (t.deferred_until !== null && t.deferred_until > today) {
      later.push({ id: t.id, title: t.title, until: t.deferred_until, reason: t.defer_reason ?? "" });
      continue;
    }
    const n = unblocks(db, t);
    const makesWork = kind !== "pr";
    const r = risky(db, t);
    const why = [
      n > 0 ? `unblocks ${plural(n, "ticket")}` : null,
      idle && makesWork ? "agents are idle" : null,
      r ? "changes paths you always review" : null,
      `waiting ${waitedFor(t.updated_at, now)}`,
    ].filter((x): x is string => x !== null);
    decisions.push({
      id: t.id,
      title: t.title,
      project: t.project,
      kind,
      group: `${t.project || "ideas"} · ${KIND_LABEL[kind]}`,
      unblocks: n,
      risky: r,
      since: t.updated_at,
      why: why.join("; "),
      estimate_min: estimateMinutes(db, t, kind),
      deferred: t.defer_count,
      score: n + (idle && makesWork ? 1 : 0),
    });
  }
  // Rank: unblocks most, then risky, then oldest.
  decisions.sort((a, b) => b.score - a.score || Number(b.risky) - Number(a.risky) || a.since.localeCompare(b.since) || a.id - b.id);
  // Group: each group where its best decision is, the rest of the group right after it.
  const order = [...new Set(decisions.map((d) => d.group))];
  const grouped = order.flatMap((g) => decisions.filter((d) => d.group === g)).map(({ score: _, ...d }) => d);
  later.sort((a, b) => a.until.localeCompare(b.until));
  return { decisions: grouped, total_min: grouped.reduce((n, d) => n + d.estimate_min, 0), later };
}

/**
 * Back-pressure (Phase 4 task 5): why new epics must wait, or null. When the
 * decisions waiting for the owner would take more than `days` of their daily
 * review budget, Forge stops starting new epics; running work carries on.
 */
export function backPressure(db: Db, now: Date, sandboxes: number): string | null {
  const { minutes, days } = reviewBudget(db);
  if (minutes === null) return null;
  const waiting = focusQueue(db, now, sandboxes).total_min;
  if (waiting <= minutes * days) return null;
  return `${waiting} min of decisions wait for you, more than ${days} ${days === 1 ? "day" : "days"} of your ${minutes}-minute daily review budget, so new epics wait until you catch up`;
}

/** Put a decision off until `until` (YYYY-MM-DD, after today), with why. A third time is refused. */
export function deferDecision(db: Db, id: number, until: string, reason: string, now: Date = new Date()): Ticket {
  return db.transaction(() => {
    const t = getTicket(db, id);
    if (t === null) throw new DeferError(`ticket ${id} not found`);
    if (decisionKind(db, t) === null) throw new TransitionError(id, t.state, t.state);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(Date.parse(until))) throw new DeferError(`"${until}" isn't a date like 2026-12-24`);
    if (until <= localDayOf(now.toISOString())) throw new DeferError("defer it to a day after today");
    if (reason.trim() === "") throw new DeferError("say why it can wait");
    if (t.defer_count >= MAX_DEFERS) throw new DeferError(`#${id} has been deferred ${MAX_DEFERS} times already; decide it or drop it`);
    recordEvent(db, { kind: "ticket.deferred", ticketId: id, data: { until, reason: reason.trim(), count: t.defer_count + 1 } }, now);
    return db
      .query<Ticket, [string, string, number]>("UPDATE tickets SET deferred_until = ?, defer_reason = ?, defer_count = defer_count + 1 WHERE id = ? RETURNING *")
      .get(until, reason.trim(), id) as Ticket;
  })();
}

export const isDecisionKind = (k: unknown): k is DecisionKind => typeof k === "string" && k in KIND_LABEL;

/** Record how long the owner took over a decision of `kind` in focus mode (capped at two hours); past times feed the estimates. */
export function recordReview(db: Db, id: number, kind: DecisionKind, ms: number, now: Date = new Date()): void {
  if (getTicket(db, id) === null) return;
  recordEvent(db, { kind: "focus.reviewed", ticketId: id, data: { kind, ms: Math.max(0, Math.min(ms, 2 * 60 * 60_000)) } }, now);
}
