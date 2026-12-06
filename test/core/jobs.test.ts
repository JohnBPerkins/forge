import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { controlProblems } from "../../src/core/control";
import { ticketEvents, type ForgeEvent } from "../../src/core/events";
import { JobError, JOB_PRIORITY, parseJob, tickJobs, type BuiltIn } from "../../src/core/jobs";
import { Loop } from "../../src/core/loop";
import { paths } from "../../src/core/paths";
import { STUCK_REASON } from "../../src/core/resume";
import { startRun, getRun } from "../../src/core/runs";
import { queueOrder } from "../../src/core/scheduler";
import { sweep } from "../../src/core/sweep";
import { addTicket, getTicket, transition, type Ticket } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge, stagedAgent } from "../fixtures";

const at = (iso: string) => new Date(iso);
const MONDAY_0550 = at("2026-12-07T05:50:00Z");

/** The toy Forge with a job file, its prompt, and a ticker on a fake clock (UTC). */
async function withJob(yaml: string, name = "deps") {
  const s = await makeToyForge();
  transition(s.db, s.ticketId, "needs_you"); // the toy ticket isn't part of this
  const { control, prompts } = paths(s.home);
  mkdirSync(join(control, "jobs"), { recursive: true });
  writeFileSync(join(control, "jobs", `${name}.yaml`), yaml);
  writeFileSync(join(prompts, "deps.md"), "List outdated dependencies.\n");
  const calls: string[] = [];
  const builtIn: Record<BuiltIn, () => void> = {
    "nightly-sweep": () => void calls.push("nightly-sweep"),
    "backlog-revisit": () => void calls.push("backlog-revisit"),
    "daily-backup": () => void calls.push("daily-backup"),
    "cache-check": () => void calls.push("cache-check"),
    triggers: () => void calls.push("triggers"),
    "morning-brief": () => void calls.push("morning-brief"),
    "evening-summary": () => void calls.push("evening-summary"),
  };
  const tick = (now: Date, startedAt = at("2026-01-01T00:00:00Z")) => tickJobs({ db: s.db, home: s.home, timeZone: "UTC", now, startedAt, builtIn });
  const jobTickets = () => s.db.query<Ticket, []>("SELECT * FROM tickets WHERE job IS NOT NULL ORDER BY id").all();
  const events = (kind: string) => s.db.query<ForgeEvent & { data: string }, [string]>("SELECT * FROM events WHERE kind = ? ORDER BY id").all(kind).map((e) => JSON.parse(e.data));
  return { ...s, tick, calls, jobTickets, events };
}

const WEEKLY = 'schedule: "0 6 * * 1"\nproject: toy\nprompt: deps.md\n';

describe("job files", () => {
  test("a job's fields, with their defaults", () => {
    const j = parseJob("deps", WEEKLY);
    expect(j).toMatchObject({ name: "deps", project: "toy", prompt: "deps.md", access: "read-only", output: "history", missed: "skip", perRunUsd: 2, perMonthUsd: 20, waitForWindow: false });
    expect(parseJob("fix", `${WEEKLY}access: read-write\n`).output).toBe("pr");
  });

  test("every problem is named", () => {
    const problems = (name: string, text: string) => {
      try {
        parseJob(name, text);
      } catch (e) {
        return (e as JobError).problems;
      }
      return [];
    };
    expect(problems("deps", 'schedule: "every day"\nproject: toy\nprompt: deps.md\n')[0]).toContain('"schedule"');
    expect(problems("nightly-sweep", WEEKLY)).toContain(`"nightly-sweep" is one of Forge's own jobs`);
    expect(problems("deps", `${WEEKLY}access: read-write\noutput: backlog\n`)).toContain(`"output": a read-write job's changes always become a PR`);
    expect(problems("deps", `${WEEKLY}colour: red\n`)).toContain(`"colour": unknown field`);
    expect(problems("deps", `${WEEKLY}budget: { per_run_usd: 0 }\n`)).toContain(`"budget.per_run_usd": a positive number of dollars`);
  });

  test("the control repo check refuses a broken job, or one whose prompt is missing", async () => {
    const s = await makeToyForge();
    const control = paths(s.home).control;
    mkdirSync(join(control, "jobs"), { recursive: true });
    writeFileSync(join(control, "jobs", "deps.yaml"), WEEKLY);
    await git(control, ["add", "jobs"]);
    await git(control, ["commit", "-qm", "a job"]);
    expect(await controlProblems(control, "HEAD")).toEqual([`jobs/deps.yaml: "prompt": prompts/deps.md doesn't exist`]);
  });
});

describe("the scheduler", () => {
  test("fires on schedule, once, as a ticket behind ticket work", async () => {
    const j = await withJob(WEEKLY);
    j.tick(MONDAY_0550); // first sight: starts counting
    expect(j.jobTickets()).toEqual([]);
    j.tick(at("2026-12-07T06:00:30Z"));
    j.tick(at("2026-12-07T06:05:00Z"));
    const [t] = j.jobTickets();
    expect(j.jobTickets()).toHaveLength(1);
    expect(t).toMatchObject({ type: "job", job: "deps", project: "toy", state: "queued", priority: JOB_PRIORITY, body: "List outdated dependencies." });
    // Behind a ticket added after it.
    const work = addTicket(j.db, { project: "toy", title: "Ticket work" });
    expect(queueOrder(j.db, [t!, work]).map((x) => x.id)).toEqual([work.id, t!.id]);
  });

  test("skips, not stacks, while the last run is still going", async () => {
    const j = await withJob(WEEKLY);
    j.tick(MONDAY_0550);
    j.tick(at("2026-12-07T06:01:00Z"));
    j.tick(at("2026-12-14T06:01:00Z")); // a week on, the first is still queued
    expect(j.jobTickets()).toHaveLength(1);
    expect(j.events("job.skipped").at(-1)).toMatchObject({ job: "deps", reason: `its last run (#${j.jobTickets()[0]!.id}) is still going` });
  });

  test("a firing missed while Forge was down is skipped, or run once", async () => {
    const skip = await withJob(WEEKLY);
    skip.tick(MONDAY_0550);
    skip.tick(at("2026-12-07T09:00:00Z"), at("2026-12-07T08:00:00Z")); // Forge started at 8:00, after the 6:00 firing
    expect(skip.jobTickets()).toEqual([]);
    expect(skip.events("job.skipped").at(-1)).toMatchObject({ reason: "missed while Forge was down" });

    // Daily, down for three days: one run, not three.
    const once = await withJob('schedule: "0 6 * * *"\nproject: toy\nprompt: deps.md\nmissed: run-once\n');
    once.tick(at("2026-12-04T05:00:00Z"));
    once.tick(at("2026-12-07T09:00:00Z"), at("2026-12-07T08:00:00Z"));
    expect(once.jobTickets()).toHaveLength(1);
  });

  test("a job that has spent its month's budget is skipped", async () => {
    const j = await withJob(`${WEEKLY}budget: { per_run_usd: 1, per_month_usd: 3 }\n`);
    j.tick(MONDAY_0550);
    j.tick(at("2026-12-07T06:01:00Z"));
    const first = j.jobTickets()[0]!;
    const run = startRun(j.db, first.id, "job");
    j.db.run("INSERT INTO spend (at, project, ticket_id, run_id, stage, model, api_cost_usd) VALUES (?, 'toy', ?, ?, 'job', 'sonnet', 3.2)", ["2026-12-07T06:30:00Z", first.id, run.id]);
    j.db.run("UPDATE tickets SET state = 'done' WHERE id = ?", [first.id]);
    j.tick(at("2026-12-14T06:01:00Z"));
    expect(j.jobTickets()).toHaveLength(1);
    expect(j.events("job.skipped").at(-1)).toMatchObject({ reason: "it has spent its $3 for the month" });
  });

  test("a job that waits for the 5-hour window fires once there's room", async () => {
    const j = await withJob(`${WEEKLY}wait_for_window: true\n`);
    j.tick(MONDAY_0550);
    j.db.run("INSERT INTO limits (at, five_hour_utilization, five_hour_resets_at, raw) VALUES (?, 0.93, ?, '{}')", ["2026-12-07T05:55:00Z", "2026-12-07T08:00:00Z"]);
    j.tick(at("2026-12-07T06:01:00Z"));
    j.tick(at("2026-12-07T07:30:00Z"));
    expect(j.jobTickets()).toEqual([]);
    j.tick(at("2026-12-07T08:01:00Z")); // the window reset
    expect(j.jobTickets()).toHaveLength(1);
  });

  test("Forge's own jobs run on it too: the sweep nightly, the backlog's revisit days every minute, the cache and triggers every five, a backup daily", async () => {
    const j = await withJob(WEEKLY);
    j.tick(at("2026-12-07T02:58:30Z"));
    j.tick(at("2026-12-07T02:59:30Z"));
    expect(j.calls).toEqual(["backlog-revisit"]);
    j.tick(at("2026-12-07T03:00:30Z"));
    expect(j.calls).toEqual(["backlog-revisit", "nightly-sweep", "backlog-revisit", "cache-check", "triggers"]);
    j.calls.length = 0;
    j.tick(at("2026-12-07T03:30:30Z"));
    expect(j.calls).toEqual(["backlog-revisit", "daily-backup", "cache-check", "triggers"]);
  });
});

describe("the nightly sweep", () => {
  test("restarts a run stuck past its time limit, flags tickets waiting too long, and logs a summary", async () => {
    const s = await makeToyForge({ minutes: 30 }); // its ticket is running
    const run = startRun(s.db, s.ticketId, "implement", at("2026-12-07T01:00:00Z"));
    const waiting = addTicket(s.db, { project: "toy", title: "Waiting" }, at("2026-12-01T00:00:00Z"));
    s.db.run("UPDATE tickets SET state = 'needs_you', updated_at = ? WHERE id = ?", ["2026-12-02T00:00:00Z", waiting.id]);
    const fresh = addTicket(s.db, { project: "toy", title: "Fresh" });
    s.db.run("UPDATE tickets SET state = 'needs_you', updated_at = ? WHERE id = ?", ["2026-12-06T00:00:00Z", fresh.id]);

    // Not this loop's run (left over), so the sweep requeues it itself.
    const r = sweep(s.db, s.home, { flag_waiting_days: 3 }, at("2026-12-07T03:00:00Z"), () => false);
    expect(r).toEqual({ stuck: [s.ticketId], waiting: [waiting.id] });
    expect(getRun(s.db, run.id)).toMatchObject({ state: "stopped", reason: STUCK_REASON });
    expect(getTicket(s.db, s.ticketId)?.state).toBe("queued");
    expect(ticketEvents(s.db, waiting.id).find((e) => e.kind === "sweep.waiting")?.data).toEqual({ days: 5 });
    expect(ticketEvents(s.db, fresh.id).some((e) => e.kind === "sweep.waiting")).toBe(false);
  });

  test("a run within its limit is left alone; one the loop is running is handed to the loop", async () => {
    const s = await makeToyForge({ minutes: 30 });
    startRun(s.db, s.ticketId, "implement", at("2026-12-07T02:50:00Z"));
    expect(sweep(s.db, s.home, { flag_waiting_days: 3 }, at("2026-12-07T03:00:00Z"), () => false).stuck).toEqual([]);
    const asked: number[] = [];
    sweep(s.db, s.home, { flag_waiting_days: 3 }, at("2026-12-07T04:00:00Z"), (id) => (asked.push(id), true));
    expect(asked).toEqual([s.ticketId]);
    expect(getTicket(s.db, s.ticketId)?.state).toBe("running"); // the loop's restart does the rest
  });
});

describe("a job's run", () => {
  test("a read-only job reports its findings to its history, or the backlog", async () => {
    for (const output of ["history", "backlog"] as const) {
      const j = await withJob(`${WEEKLY}output: ${output}\n`);
      j.tick(MONDAY_0550);
      j.tick(at("2026-12-07T06:01:00Z"));
      const agent = stagedAgent({ job: { script: "grep -q 'List outdated dependencies.' .forge/prompt.md", result: { version: 2, stage: "job", outcome: "success", summary: "Two packages are a major version behind.", notes: "left-pad, right-pad" } } });
      const loop = new Loop({ db: j.db, home: j.home, config: j.config, runner: new FakeRunner([j.home]), agent, github: new FakeGitHubClient(), maxAgents: () => 1 });
      const o = await loop.runOnce();
      const t = j.jobTickets()[0]!;
      expect(getTicket(j.db, t.id)?.state).toBe("done");
      expect(ticketEvents(j.db, t.id).find((e) => e.kind === "job.output")?.data).toMatchObject({ job: "deps", to: output, summary: "Two packages are a major version behind." });
      if (output === "backlog") {
        const item = j.db.query<Ticket, []>("SELECT * FROM tickets WHERE state = 'parked'").get()!;
        expect(item).toMatchObject({ project: "toy", title: "deps: Two packages are a major version behind.", why: "Found by the deps job" });
        expect(o?.reason).toBe(`added to toy's backlog as #${item.id}: Two packages are a major version behind.`);
      }
    }
  });

  test("a read-write job's changes go through the checks to a PR", async () => {
    const j = await withJob(`${WEEKLY}access: read-write\n`);
    j.tick(MONDAY_0550);
    j.tick(at("2026-12-07T06:01:00Z"));
    j.db.run("UPDATE tickets SET accept = 'true' WHERE job = 'deps'");
    const agent = stagedAgent({ implement: { script: "cd site && echo hello > hello.txt && git add hello.txt && git commit -qm deps", result: { version: 2, stage: "implement", outcome: "success", summary: "Updated." } } });
    const github = new FakeGitHubClient();
    const loop = new Loop({ db: j.db, home: j.home, config: j.config, runner: new FakeRunner([j.home]), agent, github, maxAgents: () => 1 });
    expect((await loop.runOnce())?.state).toBe("done");
    expect(github.requests[0]).toMatchObject({ title: "deps, 2026-12-07" });
  });
});
