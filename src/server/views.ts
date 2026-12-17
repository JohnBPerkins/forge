/**
 * What the main window shows, built from state.db and the manifests. These
 * types are the admin API's response shapes; the app imports them.
 */
import { hostname } from "node:os";
import type { CheckResult } from "../checks/types";
import { MACHINE, pauseOf, pauses, projectScope, type Pause } from "../core/caps";
import type { Db } from "../core/db";
import { describe } from "../core/describe";
import { ticketArtifacts, type ArtifactRow } from "../core/artifacts";
import { epicLanded, epicSpend, unmetDeps } from "../core/epics";
import { backPressure } from "../core/focus";
import { planShape, type PlanShape } from "../core/plan-shape";
import type { Brief, PlannedTicket } from "../core/result";
import { ticketEvents } from "../core/events";
import { loadManifest, type Manifest } from "../core/manifest";
import { allPrs, ticketPrs, type PrRow } from "../core/prs";
import type { Run } from "../core/runs";
import { agentFor, isStageName } from "../core/stages";
import { queueOrder, writerClashes } from "../core/scheduler";
import { getTicket, listTickets, type Ticket } from "../core/tickets";
import { listProjects } from "./projects";

/**
 * Where an item shows in the main window. `needs_you` covers tickets Forge
 * stopped on (needs_you or failed); `pr` is a done ticket whose pull request
 * is still open, which you review on GitHub. `done` and `closed` are finished
 * work: never on the board, only in History and a ticket's own page.
 */
export type ItemKind = "needs_you" | "pr" | "running" | "queued" | "backlog" | "done" | "closed";

/** The kinds on the board: work that isn't finished. */
export const OPEN_KINDS: readonly ItemKind[] = ["needs_you", "pr", "running", "queued", "backlog"];

export interface RunInfo {
  id: number;
  started_at: string;
  /** API-equivalent spend so far, by Forge's count. */
  spend_usd: number;
  /** From the manifest, or null if it no longer loads. */
  spend_limit_usd: number | null;
  minutes_limit: number | null;
  model: string | null;
}

export interface Item extends Ticket {
  kind: ItemKind;
  prs: PrRow[];
  /** The running run, for Running items. */
  run: RunInfo | null;
  /** 1-based place in the queue, for Queued items. */
  position: number | null;
  /** For Queued items: the pause holding it back (Stop all, a cap, or its project's), if any. */
  held: Pause | null;
  /** For Queued items: the tickets it waits for, and where each one is. */
  waiting_for: { id: number; state: string; title: string; paths: string[] }[];
  /** For an epic with a plan: the waves its tickets run in, worked out by Forge. */
  plan_shape: PlanShape | null;
}

export interface Board {
  /** `epics_held`: why new epics wait (back-pressure, Phase 4 task 5), or null. */
  machine: { name: string; sandboxes: number; running: number; paused: Pause | null; control: string; epics_held: string | null };
  projects: { name: string; needs_you: number; problem: string | null; paused: Pause | null }[];
  items: Item[];
  /** Problems still open (Phase 3, task 12). */
  problems_open: number;
}

export interface TicketDetail {
  item: Item;
  ticket: Ticket;
  /** Its runs, oldest first, each with what it spent. */
  runs: (Run & { spend_usd: number })[];
  /** What it starts after, and where each one is. */
  after: { id: number; title: string; state: Ticket["state"] }[];
  /** Unfinished tickets that start after it. */
  unblocks: { id: number; title: string; state: Ticket["state"] }[];
  /** The checks from the latest run that ran any, one line each. */
  checks: CheckResult[];
  /** The agent's report from the latest run that wrote one. */
  result: { outcome: string; summary: string; notes: string | null } | null;
  /** The audit log, oldest first, as lines. */
  history: { id: number; at: string; run_id: number | null; kind: string; text: string[] }[];
  /** What its agents published (Phase 4 task 7): the latest version of each. */
  artifacts: Omit<ArtifactRow, "content">[];
  /** The owner's brief on its latest change (Phase 4 task 5), and who wrote it; null without one. */
  brief: (Brief & { by: string }) | null;
  /** When the owner approved its PR in Forge since it last ran (Phase 4 task 6), or null. */
  approved_at: string | null;
  /** The latest approval given on GitHub since it last ran, as Forge last saw it, or null. */
  approved_on_github: { by: string; at: string } | null;
}

/** Loads each project's manifest once per request; null when it won't load. */
function manifests(home: string): (project: string) => Manifest | null {
  const cache = new Map<string, Manifest | null>();
  return (project) => {
    if (!cache.has(project)) {
      try {
        cache.set(project, loadManifest(home, project));
      } catch {
        cache.set(project, null);
      }
    }
    return cache.get(project) ?? null;
  };
}

function runInfo(db: Db, ticket: Ticket, manifest: Manifest | null): RunInfo | null {
  const run = db.query<Run, [number]>("SELECT * FROM runs WHERE ticket_id = ? AND state = 'running' ORDER BY id DESC LIMIT 1").get(ticket.id);
  if (run === null) return null;
  const spend = db.query<{ usd: number | null }, [number]>("SELECT SUM(api_cost_usd) AS usd FROM spend WHERE run_id = ?").get(run.id)?.usd ?? 0;
  return {
    id: run.id,
    started_at: run.started_at,
    spend_usd: spend,
    spend_limit_usd: manifest?.limits.spend_per_run_usd ?? null,
    minutes_limit: manifest?.limits.minutes_per_run ?? null,
    model: manifest === null ? null : agentFor(isStageName(run.stage) ? run.stage : "implement", manifest).model,
  };
}

function kindOf(t: Ticket, prs: PrRow[]): ItemKind {
  switch (t.state) {
    case "needs_you":
    case "failed":
      return "needs_you";
    case "running":
      return "running";
    case "queued":
      return "queued";
    case "done":
      return prs.some((p) => p.state === "open") ? "pr" : "done";
    case "closed":
      return "closed";
    case "parked":
      return "backlog";
  }
}

/**
 * What a queued ticket waits for, as claimNext sees it: its dependencies
 * (paths empty), then running writers that change the same files (paths
 * shared). A dependency that also clashes is listed once, as a dependency.
 */
function waitingFor(db: Db, t: Ticket): Item["waiting_for"] {
  const deps = unmetDeps(db, t).map((d) => ({ ...d, paths: [] as string[] }));
  const running = db.query<Ticket, []>("SELECT * FROM tickets WHERE state = 'running'").all();
  const clashes = writerClashes(t, running)
    .filter((c) => !deps.some((d) => d.id === c.id))
    .map((c) => ({ id: c.id, state: "running", title: c.title, paths: c.paths }));
  return [...deps, ...clashes];
}

function toItem(db: Db, t: Ticket, prs: PrRow[], manifest: (p: string) => Manifest | null, position: number | null): Item {
  const kind = kindOf(t, prs);
  const held = kind === "queued" ? (pauseOf(db, MACHINE) ?? pauseOf(db, projectScope(t.project))) : null;
  const waiting_for = kind === "queued" ? waitingFor(db, t) : [];
  const plan_shape = t.plan === null ? null : planShape(JSON.parse(t.plan) as PlannedTicket[]);
  return { ...t, kind, prs, run: kind === "running" ? runInfo(db, t, manifest(t.project)) : null, position, held, waiting_for, plan_shape };
}

export function board(db: Db, home: string, sandboxes: number, control = "local"): Board {
  const manifest = manifests(home);
  const prsByTicket = new Map<number, PrRow[]>();
  for (const pr of allPrs(db)) prsByTicket.set(pr.ticket_id, [...(prsByTicket.get(pr.ticket_id) ?? []), pr]);

  // Positions in the order the scheduler tries the queue (it may skip a ticket that has to wait).
  const queued = queueOrder(db, db.query<Ticket, []>("SELECT * FROM tickets WHERE state = 'queued'").all());
  const position = new Map(queued.map((t, i) => [t.id, i + 1]));
  const items = [...listTickets(db).filter((t) => t.state !== "queued"), ...queued]
    .filter((t) => OPEN_KINDS.includes(kindOf(t, prsByTicket.get(t.id) ?? [])))
    .map((t) => toItem(db, t, prsByTicket.get(t.id) ?? [], manifest, position.get(t.id) ?? null));

  const needs = new Map<string, number>();
  for (const i of items) if (i.kind === "needs_you" || i.kind === "pr") needs.set(i.project, (needs.get(i.project) ?? 0) + 1);
  const paused = new Map(pauses(db).map((p) => [p.scope, p]));
  return {
    machine: { name: hostname(), sandboxes, running: items.filter((i) => i.kind === "running").length, paused: paused.get(MACHINE) ?? null, control, epics_held: backPressure(db, new Date(), sandboxes) },
    problems_open: db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM problems WHERE status = 'open'").get()?.n ?? 0,
    projects: listProjects(home).map((p) => ({
      name: p.name,
      needs_you: needs.get(p.name) ?? 0,
      problem: p.problem,
      paused: paused.get(`project:${p.name}`) ?? null,
    })),
    items,
  };
}

export function ticketDetail(db: Db, home: string, id: number): TicketDetail | null {
  const ticket = getTicket(db, id);
  if (ticket === null) return null;
  const events = ticketEvents(db, id);
  const position =
    ticket.state === "queued"
      ? db.query<{ n: number }, [number, number, number]>(
          "SELECT COUNT(*) AS n FROM tickets WHERE state = 'queued' AND (priority > ? OR (priority = ? AND id <= ?))",
        ).get(ticket.priority, ticket.priority, ticket.id)?.n ?? null
      : null;
  const item = toItem(db, ticket, ticketPrs(db, id), manifests(home), position);
  const runs = db
    .query<Run & { spend_usd: number }, [number]>("SELECT runs.*, COALESCE((SELECT SUM(api_cost_usd) FROM spend WHERE spend.run_id = runs.id), 0) AS spend_usd FROM runs WHERE ticket_id = ? ORDER BY id")
    .all(id);
  type Other = TicketDetail["after"][number];
  const deps = JSON.parse(ticket.depends_on) as number[];
  const after = deps.length === 0 ? [] : db.query<Other, []>(`SELECT id, title, state FROM tickets WHERE id IN (${deps.map(Number).join(",")}) ORDER BY id`).all();
  const unblocks = db
    .query<Other, [number]>("SELECT id, title, state FROM tickets WHERE state NOT IN ('done', 'closed') AND EXISTS (SELECT 1 FROM json_each(tickets.depends_on) WHERE value = ?) ORDER BY id")
    .all(id);

  const checkRun = events.filter((e) => e.kind === "check").at(-1)?.run_id;
  const checks = events.filter((e) => e.kind === "check" && e.run_id === checkRun).map((e) => e.data as unknown as CheckResult);
  const r = events.filter((e) => e.kind === "result" && typeof e.data.summary === "string").at(-1)?.data;
  const result =
    r === undefined ? null : { outcome: String(r.outcome), summary: String(r.summary), notes: typeof r.notes === "string" && r.notes.trim() !== "" ? r.notes : null };

  return {
    item,
    ticket,
    runs,
    after,
    unblocks,
    checks,
    result,
    history: events.map((e) => ({ id: e.id, at: e.at, run_id: e.run_id, kind: e.kind, text: describe(e) })),
    artifacts: ticketArtifacts(db, id),
    brief: (events.filter((e) => e.kind === "brief").at(-1)?.data as (Brief & { by: string }) | undefined) ?? null,
    approved_at: approvedSinceRun(events),
    approved_on_github: approvedOnGitHub(events),
  };
}

/** A finished ticket, for History: how it ended, its PRs, and what it took. */
export interface HistoryRow {
  id: number;
  type: Ticket["type"];
  project: string;
  title: string;
  parent_id: number | null;
  /** merged: every PR merged. closed: rejected, removed or dropped. done: finished another way (no PR, or its PR closed). */
  outcome: "merged" | "closed" | "done";
  reason: string | null;
  created_at: string;
  finished_at: string;
  prs: PrRow[];
  runs: number;
  /** Agent time across its runs, in minutes. */
  minutes: number;
  spend_usd: number;
}

export const HISTORY_PAGE = 50;

/**
 * Finished tickets, newest first: done (with no PR still open) or closed.
 * Epics aren't here; the Epics view has them. `q` matches `#12`, `12` or
 * words in the title.
 */
export function history(db: Db, o: { project?: string; q?: string; offset?: number } = {}): { rows: HistoryRow[]; more: boolean } {
  const where = ["state IN ('done', 'closed')", "type != 'epic'", "NOT EXISTS (SELECT 1 FROM prs WHERE prs.ticket_id = tickets.id AND prs.state = 'open')"];
  const args: (string | number)[] = [];
  if (o.project !== undefined && o.project !== "") {
    where.push("project = ?");
    args.push(o.project);
  }
  const q = o.q?.trim() ?? "";
  if (q !== "") {
    const id = /^#?(\d+)$/.exec(q)?.[1];
    const like = "title LIKE ? ESCAPE '\\'";
    where.push(id !== undefined ? `(id = ? OR ${like})` : like);
    if (id !== undefined) args.push(Number(id));
    args.push(`%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
  }
  const tickets = db
    .query<Ticket, (string | number)[]>(`SELECT * FROM tickets WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...args, HISTORY_PAGE + 1, o.offset ?? 0);
  const rows = tickets.slice(0, HISTORY_PAGE).map((t): HistoryRow => {
    const prs = ticketPrs(db, t.id);
    const runs = db.query<Run, [number]>("SELECT * FROM runs WHERE ticket_id = ?").all(t.id);
    const minutes = runs.reduce((n, r) => n + (r.ended_at === null ? 0 : (Date.parse(r.ended_at) - Date.parse(r.started_at)) / 60_000), 0);
    const spend = db.query<{ usd: number | null }, [number]>("SELECT SUM(api_cost_usd) AS usd FROM spend WHERE ticket_id = ?").get(t.id)?.usd ?? 0;
    const outcome = t.state === "closed" ? "closed" : prs.length > 0 && prs.every((p) => p.state === "merged") ? "merged" : "done";
    return { id: t.id, type: t.type, project: t.project, title: t.title, parent_id: t.parent_id, outcome, reason: t.reason, created_at: t.created_at, finished_at: t.updated_at, prs, runs: runs.length, minutes: Math.round(minutes), spend_usd: spend };
  });
  return { rows, more: tickets.length > HISTORY_PAGE };
}

/**
 * Where an epic is, in the owner's words: waiting to be planned, planning,
 * its plan waiting for approval, stopped for something else, its tickets
 * being built, its PR open, landed, closed, or parked in the backlog.
 */
export type EpicPhase = "waiting" | "planning" | "plan_ready" | "needs_you" | "building" | "pr_open" | "landed" | "closed" | "backlog";

export interface EpicChild {
  id: number;
  type: Ticket["type"];
  title: string;
  kind: ItemKind;
  /** 0-based wave, from its dependencies and declared paths. */
  wave: number;
  prs: PrRow[];
}

export interface EpicView {
  id: number;
  project: string;
  title: string;
  state: Ticket["state"];
  reason: string | null;
  phase: EpicPhase;
  /** The epic it's a part of, for a split's part. */
  parent_id: number | null;
  created_at: string;
  updated_at: string;
  /** Its tickets (or a split's epics), in the order they were made. */
  children: EpicChild[];
  /** How many children are finished (done or closed), of how many. */
  finished: number;
  /** The wave the next unfinished child is in, 0-based, or null when nothing is left. */
  wave_now: number | null;
  waves: number;
  spend_usd: number;
  spend_limit_usd: number | null;
  prs: PrRow[];
}

function phaseOf(db: Db, e: Ticket, prs: PrRow[]): EpicPhase {
  switch (e.state) {
    case "closed":
      return "closed";
    case "parked":
      return "backlog";
    case "queued":
      return "waiting";
    case "running":
      return "planning";
    case "needs_you":
    case "failed":
      return e.state === "needs_you" && (e.plan !== null || e.split !== null) ? "plan_ready" : "needs_you";
    case "done":
      return prs.some((p) => p.state === "open") ? "pr_open" : epicLanded(db, e.id) ? "landed" : "building";
  }
}

/** Every epic, newest first, with its tickets in waves and how far along it is. */
export function epics(db: Db, home: string, project?: string): EpicView[] {
  const manifest = manifests(home);
  const rows =
    project === undefined || project === ""
      ? db.query<Ticket, []>("SELECT * FROM tickets WHERE type = 'epic' ORDER BY id DESC").all()
      : db.query<Ticket, [string]>("SELECT * FROM tickets WHERE type = 'epic' AND project = ? ORDER BY id DESC").all(project);
  return rows.map((e) => {
    const kids = db.query<Ticket, [number]>("SELECT * FROM tickets WHERE parent_id = ? ORDER BY id").all(e.id);
    const ids = new Set(kids.map((k) => String(k.id)));
    // Waves from the children as they are, deps on anything outside the epic left out.
    const shape = planShape(
      kids.map((k) => ({ key: String(k.id), paths: JSON.parse(k.paths) as string[], depends_on: (JSON.parse(k.depends_on) as number[]).map(String).filter((d) => ids.has(d)) })),
    );
    const waveOf = new Map(shape.waves.flatMap((w, i) => w.map((k) => [Number(k), i] as const)));
    const children = kids.map((k): EpicChild => {
      const prs = ticketPrs(db, k.id);
      return { id: k.id, type: k.type, title: k.title, kind: kindOf(k, prs), wave: waveOf.get(k.id) ?? 0, prs };
    });
    const isFinished = (c: EpicChild) => c.kind === "done" || c.kind === "closed";
    const left = children.filter((c) => !isFinished(c)).map((c) => c.wave);
    const prs = ticketPrs(db, e.id);
    return {
      id: e.id,
      project: e.project,
      title: e.title,
      state: e.state,
      reason: e.reason,
      phase: phaseOf(db, e, prs),
      parent_id: e.parent_id,
      created_at: e.created_at,
      updated_at: e.updated_at,
      children,
      finished: children.filter(isFinished).length,
      wave_now: left.length === 0 ? null : Math.min(...left),
      waves: shape.waves.length,
      spend_usd: epicSpend(db, e.id),
      spend_limit_usd: manifest(e.project)?.limits.spend_per_epic_usd ?? null,
      prs,
    };
  });
}

/** The latest approval on GitHub given after its latest run started (by GitHub's time, not when Forge noticed). */
function approvedOnGitHub(events: { kind: string; at: string; data: Record<string, unknown> }[]): { by: string; at: string } | null {
  const lastRun = events.filter((e) => e.kind === "run.start").at(-1)?.at ?? "";
  const a = events.filter((e) => e.kind === "pr.approved" && String(e.data.submitted_at) > lastRun).at(-1);
  return a === undefined ? null : { by: String(a.data.by), at: String(a.data.submitted_at) };
}

/** The owner's latest approval in Forge, if no run has started since. */
function approvedSinceRun(events: { kind: string; at: string; data: Record<string, unknown> }[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind === "run.start") return null;
    if (e.kind === "pr.reviewed" && e.data.action === "approve") return e.at;
  }
  return null;
}
