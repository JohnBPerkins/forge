/**
 * The job scheduler (Phase 3, task 11): one scheduler for recurring work,
 * Forge's own and the owner's.
 *
 * A job is `jobs/<name>.yaml` in the control repo:
 *
 *   schedule: "0 6 * * 1"     # cron, in config.yaml's time_zone
 *   project: site
 *   prompt: deps.md           # the job's instructions, in the control repo's prompts/
 *   access: read-only         # or read-write: its changes become a PR through every check
 *   output: history           # read-only: history (default), backlog or problem
 *   missed: skip              # a firing missed while Forge was down: skip (default) or run-once
 *   budget: { per_run_usd: 2, per_month_usd: 20 }
 *   wait_for_window: false    # on a subscription, wait for room in the 5-hour window
 *
 * When a job is due, Forge queues a ticket for it at a lower priority than
 * ticket work, so it waits for a free sandbox behind them. If the last one
 * is still queued or running, the firing is skipped, not stacked. Forge's own
 * schedules (the nightly sweep, the backlog's revisit days) are built-in jobs
 * on the same scheduler that run in Forge itself.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CronError, lastFiring, parseCron, type Cron } from "./cron";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { loadManifest } from "./manifest";
import { paths } from "./paths";
import type { Ticket } from "./tickets";

export interface Job {
  name: string;
  schedule: Cron;
  project: string;
  prompt: string;
  access: "read-only" | "read-write";
  output: "history" | "backlog" | "problem" | "pr";
  missed: "skip" | "run-once";
  perRunUsd: number;
  perMonthUsd: number;
  waitForWindow: boolean;
}

export class JobError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`${file}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "JobError";
  }
}

const NAME = /^[a-z][a-z0-9-]{0,40}$/;
const KEYS = new Set(["schedule", "project", "prompt", "access", "output", "missed", "budget", "wait_for_window"]);
/** Forge's own jobs; an owner's job can't take their names. */
export const BUILT_IN = { "nightly-sweep": "0 3 * * *", "backlog-revisit": "* * * * *", "daily-backup": "30 3 * * *", "cache-check": "*/5 * * * *" } as const;
export type BuiltIn = keyof typeof BUILT_IN;
/** A job's tickets go behind ticket work (Run next raises tickets above 0). */
export const JOB_PRIORITY = -1;
/** On a subscription, a job that waits for the window starts below this much of it used. */
export const WINDOW_ROOM = 0.8;

/** Parse `jobs/<name>.yaml`. Throws JobError naming every problem. */
export function parseJob(name: string, text: string): Job {
  const file = `jobs/${name}.yaml`;
  let d: unknown;
  try {
    d = Bun.YAML.parse(text);
  } catch (e) {
    throw new JobError(file, [`not valid YAML: ${(e as Error).message}`]);
  }
  if (typeof d !== "object" || d === null || Array.isArray(d)) throw new JobError(file, ["must be a mapping"]);
  const j = d as Record<string, unknown>;
  const problems: string[] = [];
  if (!NAME.test(name)) problems.push("the file name must be lowercase letters, digits and dashes");
  if (name in BUILT_IN) problems.push(`"${name}" is one of Forge's own jobs`);
  for (const k of Object.keys(j)) if (!KEYS.has(k)) problems.push(`"${k}": unknown field`);
  let schedule: Cron | undefined;
  try {
    schedule = parseCron(String(j.schedule ?? ""));
  } catch (e) {
    problems.push(`"schedule": ${e instanceof CronError ? e.message : "required"}`);
  }
  const str = (k: string) => (typeof j[k] === "string" && (j[k] as string).trim() !== "" ? (j[k] as string).trim() : (problems.push(`"${k}": required`), ""));
  const project = str("project");
  const prompt = str("prompt");
  if (prompt !== "" && (prompt.includes("/") || !prompt.endsWith(".md"))) problems.push(`"prompt": a file name in prompts/, such as deps.md`);
  const access = j.access ?? "read-only";
  if (access !== "read-only" && access !== "read-write") problems.push(`"access": read-only or read-write`);
  const output = j.output ?? (access === "read-write" ? "pr" : "history");
  if (access === "read-write" && output !== "pr") problems.push(`"output": a read-write job's changes always become a PR`);
  if (access === "read-only" && output !== "history" && output !== "backlog" && output !== "problem") problems.push(`"output": history, backlog or problem`);
  const missed = j.missed ?? "skip";
  if (missed !== "skip" && missed !== "run-once") problems.push(`"missed": skip or run-once`);
  const budget = (j.budget ?? {}) as Record<string, unknown>;
  const money = (k: string, dflt: number) => {
    const v = budget[k] ?? dflt;
    if (typeof v !== "number" || !(v > 0)) problems.push(`"budget.${k}": a positive number of dollars`);
    return typeof v === "number" ? v : dflt;
  };
  const perRunUsd = money("per_run_usd", 2);
  const perMonthUsd = money("per_month_usd", 20);
  if (typeof budget !== "object" || Object.keys(budget).some((k) => k !== "per_run_usd" && k !== "per_month_usd")) problems.push(`"budget": per_run_usd and per_month_usd only`);
  const wait = j.wait_for_window ?? false;
  if (typeof wait !== "boolean") problems.push(`"wait_for_window": true or false`);
  if (problems.length > 0) throw new JobError(file, problems);
  return {
    name,
    schedule: schedule!,
    project,
    prompt,
    access: access as Job["access"],
    output: output as Job["output"],
    missed: missed as Job["missed"],
    perRunUsd,
    perMonthUsd,
    waitForWindow: wait as boolean,
  };
}

/** The owner's jobs from the control repo, and what's wrong with any that won't load. */
export function loadJobs(home: string): { jobs: Job[]; problems: string[] } {
  const dir = join(paths(home).control, "jobs");
  if (!existsSync(dir)) return { jobs: [], problems: [] };
  const jobs: Job[] = [];
  const problems: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".yaml")).sort()) {
    try {
      const job = parseJob(f.slice(0, -".yaml".length), readFileSync(join(dir, f), "utf8"));
      loadManifest(home, job.project);
      if (!existsSync(join(paths(home).prompts, job.prompt))) throw new JobError(`jobs/${f}`, [`"prompt": prompts/${job.prompt} doesn't exist`]);
      jobs.push(job);
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  return { jobs, problems };
}

/** The per-run budget of the job a ticket was made for, or null. */
export function jobBudget(home: string, t: Ticket): number | null {
  if (t.job === null) return null;
  return loadJobs(home).jobs.find((j) => j.name === t.job)?.perRunUsd ?? null;
}

/** A job's spend this month (UTC), across its tickets. */
export function monthSpend(db: Db, job: string, at: Date): number {
  const month = `${at.toISOString().slice(0, 7)}-01`;
  return (
    db
      .query<{ usd: number | null }, [string, string]>("SELECT SUM(s.api_cost_usd) AS usd FROM spend s JOIN tickets t ON t.id = s.ticket_id WHERE t.job = ? AND s.at >= ?")
      .get(job, month)?.usd ?? 0
  );
}

/** Whether the subscription's 5-hour window is too full to start a job that waits for it. */
export function windowBusy(db: Db, at: Date): boolean {
  const r = db.query<{ u: number | null; resets: string | null }, []>("SELECT five_hour_utilization AS u, five_hour_resets_at AS resets FROM limits ORDER BY id DESC LIMIT 1").get();
  if (r === null || r.u === null) return false;
  return r.u >= WINDOW_ROOM && (r.resets === null || Date.parse(r.resets) > at.getTime());
}

/** Queue a job's ticket: a read-only run (type `job`) or a read-write one through the implement flow. */
export function queueJob(db: Db, home: string, job: Job, at: Date): Ticket {
  const instructions = readFileSync(join(paths(home).prompts, job.prompt), "utf8").trim();
  const now = at.toISOString();
  const row = db
    .query<Ticket, [string, string, string, string, number, string, string, string]>(
      `INSERT INTO tickets (type, project, title, body, priority, job, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?) RETURNING *`,
    )
    .get(job.access === "read-only" ? "job" : "ticket", job.project, `${job.name}, ${now.slice(0, 10)}`, instructions, JOB_PRIORITY, job.name, now, now) as Ticket;
  recordEvent(db, { kind: "ticket.added", ticketId: row.id, data: { project: job.project, title: row.title, job: job.name } }, at);
  return row;
}

export interface TickContext {
  db: Db;
  home: string;
  timeZone: string;
  now: Date;
  /** When this Forge started: a firing before then was missed while it was down. */
  startedAt: Date;
  builtIn: Record<BuiltIn, () => void>;
  log?: (line: string) => void;
}

/** Fire every job that's due: Forge's own, and the owner's. Returns the names that fired. */
export function tickJobs(ctx: TickContext): string[] {
  const { db, now } = ctx;
  const owners = loadJobs(ctx.home);
  const all: ({ kind: "built-in"; name: BuiltIn; schedule: Cron; missed: "run-once" } | { kind: "job"; job: Job; name: string; schedule: Cron; missed: Job["missed"] })[] = [
    ...(Object.keys(BUILT_IN) as BuiltIn[]).map((name) => ({ kind: "built-in" as const, name, schedule: parseCron(BUILT_IN[name]), missed: "run-once" as const })),
    ...owners.jobs.map((job) => ({ kind: "job" as const, job, name: job.name, schedule: job.schedule, missed: job.missed })),
  ];
  const fired: string[] = [];
  const mark = (name: string, fire: Date | null) =>
    db.run("INSERT INTO jobs (name, last_checked, last_fired) VALUES (?1, ?2, ?3) ON CONFLICT (name) DO UPDATE SET last_checked = ?2, last_fired = COALESCE(?3, last_fired)", [
      name,
      now.toISOString(),
      fire?.toISOString() ?? null,
    ]);
  for (const j of all) {
    const row = db.query<{ last_checked: string }, [string]>("SELECT last_checked FROM jobs WHERE name = ?").get(j.name);
    // A job Forge hasn't seen before starts counting now, rather than firing for its past.
    if (row === null) {
      mark(j.name, null);
      continue;
    }
    const fire = lastFiring(j.schedule, ctx.timeZone, new Date(row.last_checked), now);
    if (fire === null) {
      mark(j.name, null);
      continue;
    }
    const skip = (reason: string) => {
      recordEvent(db, { kind: "job.skipped", data: { job: j.name, at: fire.toISOString(), reason } }, now);
      mark(j.name, null);
    };
    if (fire < ctx.startedAt && j.missed === "skip") {
      skip("missed while Forge was down");
      continue;
    }
    if (j.kind === "built-in") {
      ctx.builtIn[j.name]();
      mark(j.name, fire);
      fired.push(j.name);
      continue;
    }
    const open = db.query<{ id: number }, [string]>("SELECT id FROM tickets WHERE job = ? AND state IN ('queued', 'running') LIMIT 1").get(j.name);
    if (open !== null) {
      skip(`its last run (#${open.id}) is still going`);
      continue;
    }
    if (monthSpend(db, j.name, now) >= j.job.perMonthUsd) {
      skip(`it has spent its $${j.job.perMonthUsd} for the month`);
      continue;
    }
    // Waiting for room in the 5-hour window: look again next time, the firing still due.
    if (j.job.waitForWindow && windowBusy(db, now)) continue;
    const t = queueJob(db, ctx.home, j.job, now);
    recordEvent(db, { kind: "job.fired", ticketId: t.id, data: { job: j.name, at: fire.toISOString() } }, now);
    ctx.log?.(`job ${j.name}: queued as ticket ${t.id}`);
    mark(j.name, fire);
    fired.push(j.name);
  }
  return fired;
}
