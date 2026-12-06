/**
 * The Schedules screen (Phase 4 task 8): each job's next run, last result,
 * cost this month and history; starter jobs to add; and jobs agents
 * suggested, which wait for the owner's approval before they exist.
 *
 * Adding a job writes `jobs/<name>.yaml` and its prompt to the control repo
 * and commits them, as the app's project edits do. With the rules on GitHub,
 * the app can't write: it hands back the files to commit there.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../git/git";
import { nextFiring } from "./cron";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { BUILT_IN, jobPaused, loadJobs, monthSpend, parseJob, type BuiltIn, type Job } from "./jobs";
import { paths } from "./paths";

export class ScheduleError extends Error {
  override name = "ScheduleError";
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface JobView {
  name: string;
  kind: "job" | "built-in";
  project: string | null;
  /** The cron text, or the event it runs on. */
  when: string;
  next_run: string | null;
  paused: boolean;
  access: Job["access"] | null;
  output: Job["output"] | null;
  month_usd: number;
  budget_month_usd: number | null;
  /** The newest runs, newest first. */
  history: { ticket: number; state: string; reason: string | null; at: string }[];
}

const eventText = (j: Job) => {
  const on = j.on!;
  if (on.kind === "merge") return on.minLines > 0 ? `on a merge of ${on.minLines}+ changed lines` : "on a merge to the default branch";
  if (on.kind === "ci_failure") return "when CI fails on the default branch";
  return `when a problem comes back ${on.repeats} times`;
};

const BUILT_IN_ABOUT: Record<BuiltIn, string> = {
  "nightly-sweep": "Restarts stuck runs and flags tickets waiting on you too long",
  "backlog-revisit": "Brings parked backlog items back on their day",
  "daily-backup": "Copies state.db to backups/, keeping 14",
  "cache-check": "Says when the Docker Hub cache is down",
  triggers: "Looks for merges, CI failures and repeating problems for jobs that run on them",
  "morning-brief": "Writes the morning brief, if anything changed overnight",
  "evening-summary": "Writes the evening summary, if anything changed since the morning",
};

/** Every job, Forge's own last, as the Schedules screen shows them. */
export function scheduleView(db: Db, home: string, timeZone: string, now: Date): { jobs: JobView[]; problems: string[]; builtIn: { name: string; when: string; about: string; last_run: string | null }[] } {
  const { jobs, problems } = loadJobs(home);
  const views = jobs.map((j): JobView => {
    const history = db
      .query<{ id: number; state: string; reason: string | null; created_at: string }, [string]>("SELECT id, state, reason, created_at FROM tickets WHERE job = ? ORDER BY id DESC LIMIT 10")
      .all(j.name)
      .map((t) => ({ ticket: t.id, state: t.state, reason: t.reason, at: t.created_at }));
    const paused = jobPaused(db, j.name);
    return {
      name: j.name,
      kind: "job",
      project: j.project,
      when: j.schedule !== null ? j.schedule.text : eventText(j),
      next_run: paused || j.schedule === null ? null : (nextFiring(j.schedule, timeZone, now)?.toISOString() ?? null),
      paused,
      access: j.access,
      output: j.output,
      month_usd: monthSpend(db, j.name, now),
      budget_month_usd: j.perMonthUsd,
      history,
    };
  });
  const builtIn = (Object.keys(BUILT_IN) as BuiltIn[]).map((name) => ({
    name,
    when: BUILT_IN[name],
    about: BUILT_IN_ABOUT[name],
    last_run: db.query<{ last_fired: string | null }, [string]>("SELECT last_fired FROM jobs WHERE name = ?").get(name)?.last_fired ?? null,
  }));
  return { jobs: views, problems, builtIn };
}

export interface JobFiles {
  name: string;
  yaml: string;
  prompt: string;
}

/** Check a job's files would load, without writing them. */
export function checkJobFiles(f: JobFiles): Job {
  try {
    const job = parseJob(f.name, f.yaml);
    if (f.prompt.trim() === "") throw new ScheduleError("the job needs instructions");
    return job;
  } catch (e) {
    if (e instanceof ScheduleError) throw e;
    throw new ScheduleError((e as Error).message);
  }
}

/**
 * Write a job and its prompt to the local control repo and commit them. A
 * job that's already there is refused, so an agent's suggestion can't replace one.
 */
export async function addJob(home: string, control: string, f: JobFiles, login: string, why: string): Promise<void> {
  const job = checkJobFiles(f);
  if (control !== "local") throw new ScheduleError(`This Forge takes its rules from ${control}: add jobs/${f.name}.yaml and prompts/${job.prompt} there`, 409);
  const p = paths(home);
  const jobFile = join(p.control, "jobs", `${f.name}.yaml`);
  const promptFile = join(p.prompts, job.prompt);
  if (existsSync(jobFile)) throw new ScheduleError(`jobs/${f.name}.yaml already exists`, 409);
  if (existsSync(promptFile)) throw new ScheduleError(`prompts/${job.prompt} already exists; pick another name`, 409);
  mkdirSync(join(p.control, "jobs"), { recursive: true });
  writeFileSync(jobFile, f.yaml.endsWith("\n") ? f.yaml : `${f.yaml}\n`);
  writeFileSync(promptFile, f.prompt.endsWith("\n") ? f.prompt : `${f.prompt}\n`);
  const files = [`jobs/${f.name}.yaml`, `prompts/${job.prompt}`];
  await git(p.control, ["add", "--", ...files]);
  await git(p.control, ["commit", "-q", `--author=${login.replace(/[<>\n]/g, "")} <${login.replace(/[<>\n\s]/g, "")}>`, "-m", `jobs/${f.name}.yaml: added in the app by ${login} (${why})`, "--", ...files]);
}

export interface Suggestion {
  id: number;
  name: string;
  yaml: string;
  prompt: string;
  why: string;
  ticket_id: number | null;
  state: "waiting" | "approved" | "rejected";
  created_at: string;
}

/** An agent suggests a job: checked, then kept waiting for the owner. Nothing runs until it's approved. */
export function suggestJob(db: Db, f: JobFiles, why: string, ticketId: number | null, at: Date = new Date()): Suggestion {
  checkJobFiles(f);
  if (why.trim() === "") throw new ScheduleError("say why the job is worth running");
  const row = db
    .query<Suggestion, [string, string, string, string, number | null, string]>("INSERT INTO job_suggestions (name, yaml, prompt, why, ticket_id, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
    .get(f.name, f.yaml, f.prompt, why.trim(), ticketId, at.toISOString()) as Suggestion;
  recordEvent(db, { kind: "job.suggested", ...(ticketId !== null && { ticketId }), data: { suggestion: row.id, name: f.name, why: row.why } }, at);
  return row;
}

export const waitingSuggestions = (db: Db): Suggestion[] => db.query<Suggestion, []>("SELECT * FROM job_suggestions WHERE state = 'waiting' ORDER BY id").all();

/** Approve a waiting suggestion (the job is added) or reject it. */
export async function decideSuggestion(db: Db, home: string, control: string, id: number, approve: boolean, login: string, at: Date = new Date()): Promise<Suggestion> {
  const s = db.query<Suggestion, [number]>("SELECT * FROM job_suggestions WHERE id = ?").get(id);
  if (s === null) throw new ScheduleError(`no suggestion ${id}`, 404);
  if (s.state !== "waiting") throw new ScheduleError(`suggestion ${id} was already ${s.state}`, 409);
  if (approve) await addJob(home, control, s, login, `suggested by an agent${s.ticket_id !== null ? ` on #${s.ticket_id}` : ""}`);
  const state = approve ? "approved" : "rejected";
  db.run("UPDATE job_suggestions SET state = ?, decided_at = ? WHERE id = ?", [state, at.toISOString(), id]);
  recordEvent(db, { kind: `job.suggestion_${state}`, ...(s.ticket_id !== null && { ticketId: s.ticket_id }), data: { suggestion: id, name: s.name, by: login } }, at);
  return { ...s, state };
}

/** Forge's starter jobs: added from the Schedules screen for a project, each with its prompt. */
export interface Starter {
  name: string;
  title: string;
  about: string;
  yaml: (project: string) => string;
  prompt: string;
}

const job = (lines: string[]) => (project: string) => [...lines.slice(0, 1), `project: ${project}`, ...lines.slice(1)].join("\n") + "\n";

export const STARTERS: Starter[] = [
  {
    name: "dependency-updates",
    title: "Weekly dependency updates",
    about: "Every Monday, updates outdated dependencies and opens a PR through every check",
    yaml: job(['schedule: "0 6 * * 1"', "prompt: dependency-updates.md", "access: read-write", "budget: { per_run_usd: 3, per_month_usd: 15 }"]),
    prompt:
      "Update the project's outdated dependencies, one package manager at a time. Skip major versions that change an API the code uses; list those in your notes instead. Run each repository's check command after updating, and keep only updates it passes with.",
  },
  {
    name: "flaky-test-hunt",
    title: "Flaky-test hunt",
    about: "Every Wednesday, runs the tests several times and reports any that pass and fail on the same code",
    yaml: job(['schedule: "0 5 * * 3"', "prompt: flaky-test-hunt.md", "output: problem", "budget: { per_run_usd: 2, per_month_usd: 10 }"]),
    prompt:
      "Run each repository's tests five times in a row without changing anything. Report every test that passed in some runs and failed in others: its name, how often it failed, and what in the test or the code could make it depend on timing or order. Report nothing if every run agrees.",
  },
  {
    name: "doc-refresh",
    title: "Doc refresh after large merges",
    about: "After a merge of 300+ changed lines, brings the docs up to date with the code in a PR",
    yaml: job(["on: merge", "min_lines: 300", "prompt: doc-refresh.md", "access: read-write", "budget: { per_run_usd: 2, per_month_usd: 10 }"]),
    prompt:
      "A large change was just merged. Read what changed on the default branch recently, then update the README and docs/ wherever they now describe the code wrongly. Change only documentation, and only where it's wrong or missing.",
  },
  {
    name: "security-audit",
    title: "Weekly security and secret audit",
    about: "Every Sunday, looks for secrets, risky code and vulnerable dependencies, and records what it finds as problems",
    yaml: job(['schedule: "0 4 * * 0"', "prompt: security-audit.md", "output: problem", "budget: { per_run_usd: 2, per_month_usd: 10 }"]),
    prompt:
      "Audit the repositories for security problems: credentials or keys committed anywhere in the code, dependencies with known vulnerabilities, input reaching a shell, a query or the filesystem without checks, and permissions wider than they need to be. For each finding give the file, the line and why it matters. Report nothing if you find nothing real.",
  },
  {
    name: "cost-report",
    title: "Monthly cost report",
    about: "On the 1st, summarises last month's agent spend for the project",
    yaml: job(['schedule: "0 9 1 * *"', "prompt: cost-report.md", "budget: { per_run_usd: 1, per_month_usd: 2 }"]),
    prompt:
      "Write last month's cost report for this project from what Forge's Usage screen shows: total spend, the most expensive tickets and why they cost what they did, and one or two changes that would cost less next month. Keep it short.",
  },
  {
    name: "backlog-grooming",
    title: "Weekly backlog grooming",
    about: "Every Friday, suggests duplicates, stale items and rough costs in the backlog, as one batch for the focus queue",
    yaml: job(['schedule: "0 7 * * 5"', "prompt: backlog-grooming.md", "output: decision", "budget: { per_run_usd: 1, per_month_usd: 5 }"]),
    prompt:
      "Here is the project's backlog:\n\n{{backlog}}\n\nRead these items and the code they touch. Suggest, as one list: items that duplicate each other (which to keep), items that are stale (already done, or no longer make sense), and a rough size (S, M or L) for items without one. Give each suggestion one line with the item's number and why.",
  },
];
