import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextFiring, parseCron } from "../../src/core/cron";
import { decisionKind } from "../../src/core/focus";
import { loadJobs, parseJob, queueJob, tickJobs, type BuiltIn } from "../../src/core/jobs";
import { paths } from "../../src/core/paths";
import { reportProblem } from "../../src/core/problems";
import { decideSuggestion, STARTERS, suggestJob, waitingSuggestions } from "../../src/core/schedules";
import { addToBacklog } from "../../src/core/backlog";
import { pollTriggers } from "../../src/core/triggers";
import { getTicket, transition, type Ticket } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { adminHandler, OWNER_HEADER, WRITE_HEADER } from "../../src/server/admin";
import { AgentApi } from "../../src/server/agent";
import { startRun } from "../../src/core/runs";
import { makeToyForge } from "../fixtures";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const at = (iso: string) => new Date(iso);
const NOTHING: Record<BuiltIn, () => void> = { "nightly-sweep": () => {}, "backlog-revisit": () => {}, "daily-backup": () => {}, "cache-check": () => {}, triggers: () => {}, "morning-brief": () => {}, "evening-summary": () => {} };

/** The toy Forge, its own ticket set aside, with jobs written to its control repo. */
async function withJobs(files: Record<string, string>) {
  const s = await makeToyForge();
  transition(s.db, s.ticketId, "needs_you");
  const { control, prompts } = paths(s.home);
  mkdirSync(join(control, "jobs"), { recursive: true });
  for (const [name, yaml] of Object.entries(files)) {
    writeFileSync(join(control, "jobs", `${name}.yaml`), yaml);
    writeFileSync(join(prompts, `${name}.md`), `Do the ${name} job.\n`);
  }
  const handle = adminHandler({ db: s.db, home: s.home, owners: ["o@example.com"], sandboxes: 1, time_zone: "UTC", now: () => NOW });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await handle(new Request(`http://forge.test${path}`, { method, headers: { [OWNER_HEADER]: "o@example.com", ...(method !== "GET" && { [WRITE_HEADER]: "1", "Content-Type": "application/json" }) }, ...(body !== undefined && { body: JSON.stringify(body) }) }));
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const jobTickets = () => s.db.query<Ticket, []>("SELECT * FROM tickets WHERE job IS NOT NULL ORDER BY id").all();
  return { ...s, call, jobTickets };
}

describe("next runs", () => {
  test("a weekly and a monthly schedule, in the owner's time zone", () => {
    expect(nextFiring(parseCron("0 6 * * 1"), "UTC", NOW)?.toISOString()).toBe("2026-12-14T06:00:00.000Z");
    expect(nextFiring(parseCron("0 9 1 * *"), "UTC", NOW)?.toISOString()).toBe("2027-01-01T09:00:00.000Z");
    // NOW is 07:00 in New York, so 07:30 there is half an hour away.
    expect(nextFiring(parseCron("30 7 * * *"), "America/New_York", NOW)?.toISOString()).toBe("2026-12-10T12:30:00.000Z");
  });
});

describe("the Schedules screen's API", () => {
  test("shows each job's next run, history and cost; Pause stops it on time; Run now runs it", async () => {
    const s = await withJobs({ deps: 'schedule: "0 6 * * 1"\nproject: toy\nprompt: deps.md\n' });
    const view = (await s.call("GET", "/api/schedules")).body as { jobs: { name: string; next_run: string; paused: boolean; month_usd: number }[]; builtIn: { name: string }[]; starters: unknown[] };
    expect(view.jobs).toMatchObject([{ name: "deps", next_run: "2026-12-14T06:00:00.000Z", paused: false, month_usd: 0 }]);
    expect(view.builtIn.map((b) => b.name)).toContain("triggers");
    expect(view.starters).toHaveLength(STARTERS.length);

    expect((await s.call("POST", "/api/jobs/deps/pause", {})).body).toEqual({ paused: true });
    tickJobs({ db: s.db, home: s.home, timeZone: "UTC", now: at("2026-12-14T05:59:30Z"), startedAt: at("2026-01-01T00:00:00Z"), builtIn: NOTHING });
    tickJobs({ db: s.db, home: s.home, timeZone: "UTC", now: at("2026-12-14T06:00:30Z"), startedAt: at("2026-01-01T00:00:00Z"), builtIn: NOTHING });
    expect(s.jobTickets()).toEqual([]);
    expect(((await s.call("GET", "/api/schedules")).body.jobs as { next_run: string | null }[])[0]!.next_run).toBeNull();

    const run = await s.call("POST", "/api/jobs/deps/run", {});
    expect(run.status).toBe(200);
    expect(s.jobTickets().map((t) => [t.job, t.state])).toEqual([["deps", "queued"]]);
    // Its last run is still going: Run now again is refused, not stacked.
    expect((await s.call("POST", "/api/jobs/deps/run", {})).body.error).toContain("is still going");
    expect((await s.call("POST", "/api/jobs/nope/run", {})).status).toBe(404);
  });

  test("a starter job is added to the control repo and committed, and loads", async () => {
    const s = await withJobs({});
    expect((await s.call("POST", "/api/schedules/starters/backlog-grooming", { project: "toy" })).status).toBe(201);
    const job = loadJobs(s.home).jobs.find((j) => j.name === "backlog-grooming");
    expect(job).toMatchObject({ project: "toy", output: "decision" });
    expect((await git(paths(s.home).control, ["log", "-1", "--format=%s"])).trim()).toBe("jobs/backlog-grooming.yaml: added in the app by o@example.com (a starter job)");
    expect((await s.call("POST", "/api/schedules/starters/backlog-grooming", { project: "toy" })).status).toBe(409);
  });

  test("every starter job is valid for any project", () => {
    for (const st of STARTERS) expect(() => parseJob(st.name, st.yaml("toy"))).not.toThrow();
  });
});

describe("event triggers, found by polling", () => {
  function github(sha: string) {
    const gh = new FakeGitHubClient();
    gh.responses.set("/repos/you/site", { default_branch: "main" });
    gh.responses.set("/repos/you/site/branches/main", { commit: { sha } });
    return gh;
  }

  test("a polled merge fires a job on merge: the first poll only reads, a moved branch fires, min_lines filters", async () => {
    const s = await withJobs({
      docs: "on: merge\nproject: toy\nprompt: docs.md\n",
      bigdocs: "on: merge\nmin_lines: 300\nproject: toy\nprompt: bigdocs.md\n",
    });
    expect(await pollTriggers(s.db, s.home, github("aaa"), NOW)).toEqual([]);
    const gh = github("bbb");
    gh.responses.set("/repos/you/site/compare/aaa...bbb", { files: [{ additions: 40, deletions: 10 }] });
    const fired = await pollTriggers(s.db, s.home, gh, NOW);
    expect(fired.map((f) => [f.job, f.why])).toEqual([["docs", "a merge to you/site's main (50 changed lines)"]]);
    expect(s.jobTickets().map((t) => t.job)).toEqual(["docs"]);
    // Nothing new: nothing fires.
    expect(await pollTriggers(s.db, s.home, gh, NOW)).toEqual([]);
  });

  test("CI failing on the default branch fires once per commit; a paused job doesn't fire", async () => {
    const s = await withJobs({ fixci: "on: ci_failure\nproject: toy\nprompt: fixci.md\n", quiet: "on: ci_failure\nproject: toy\nprompt: quiet.md\n" });
    await s.call("POST", "/api/jobs/quiet/pause", {});
    const gh = github("ccc");
    gh.responses.set("/repos/you/site/commits/ccc/check-runs", { check_runs: [{ conclusion: "success" }, { conclusion: "failure" }] });
    expect((await pollTriggers(s.db, s.home, gh, NOW)).map((f) => f.job)).toEqual(["fixci"]);
    transition(s.db, s.jobTickets()[0]!.id, "running");
    transition(s.db, s.jobTickets()[0]!.id, "done");
    expect(await pollTriggers(s.db, s.home, gh, NOW)).toEqual([]);
  });

  test("a problem coming back fires once it reaches the job's repeats", async () => {
    const s = await withJobs({ triage: "on: problem_repeats\nrepeats: 3\nproject: toy\nprompt: triage.md\n" });
    const again = () => reportProblem(s.db, { kind: "check", project: "toy", title: "the drain test fails", key: "drain" });
    again();
    again();
    expect(await pollTriggers(s.db, s.home, new FakeGitHubClient(), NOW)).toEqual([]);
    again();
    expect((await pollTriggers(s.db, s.home, new FakeGitHubClient(), NOW)).map((f) => f.why)).toEqual([expect.stringContaining("came back 3 times: the drain test fails")]);
    expect(await pollTriggers(s.db, s.home, new FakeGitHubClient(), NOW)).toEqual([]);
  });

  test("a job file runs on a schedule or an event, never both", () => {
    expect(() => parseJob("x", 'schedule: "0 6 * * 1"\non: merge\nproject: toy\nprompt: x.md\n')).toThrow("not both");
    expect(() => parseJob("x", "on: deploy\nproject: toy\nprompt: x.md\n")).toThrow('"on": merge, ci_failure or problem_repeats');
    expect(() => parseJob("x", "project: toy\nprompt: x.md\n")).toThrow("required");
  });
});

describe("jobs agents suggest", () => {
  const apis: AgentApi[] = [];
  afterEach(async () => {
    for (const a of apis.splice(0)) await a.stop();
  });

  test("an agent-suggested job waits for approval: nothing runs or is written until the owner approves", async () => {
    const s = await withJobs({});
    const api = new AgentApi({ db: s.db, home: s.home });
    apis.push(api);
    transition(s.db, s.ticketId, "queued");
    transition(s.db, s.ticketId, "running");
    const token = api.register({ runId: startRun(s.db, s.ticketId, "implement").id, ticketId: s.ticketId, stage: "implement" });
    const r = await fetch(`http://127.0.0.1:${api.port}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "suggest_job", arguments: { name: "lint-sweep", yaml: 'schedule: "0 5 * * 2"\nproject: toy\nprompt: lint-sweep.md\n', prompt: "Run the linter and report.", why: "Lint errors kept slipping in." } } }),
    });
    expect(((await r.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text).toContain("waits for the owner's approval");
    expect(waitingSuggestions(s.db).map((x) => x.name)).toEqual(["lint-sweep"]);
    expect(existsSync(join(paths(s.home).control, "jobs", "lint-sweep.yaml"))).toBe(false);
    expect(loadJobs(s.home).jobs).toEqual([]);

    const id = waitingSuggestions(s.db)[0]!.id;
    expect((await s.call("POST", `/api/schedules/suggestions/${id}/approve`, {})).status).toBe(200);
    expect(loadJobs(s.home).jobs.map((j) => j.name)).toEqual(["lint-sweep"]);
    expect(readFileSync(join(paths(s.home).prompts, "lint-sweep.md"), "utf8")).toBe("Run the linter and report.\n");
    expect((await s.call("POST", `/api/schedules/suggestions/${id}/approve`, {})).status).toBe(409);
  });

  test("a suggested job that changes code needs signing in again to approve; rejecting needs nothing", async () => {
    const s = await withJobs({});
    const rw = suggestJob(s.db, { name: "auto-fix", yaml: 'schedule: "0 5 * * 2"\nproject: toy\nprompt: auto-fix.md\naccess: read-write\n', prompt: "Fix lint errors." }, "saves time", null);
    expect((await s.call("POST", `/api/schedules/suggestions/${rw.id}/approve`, {})).status).toBe(428);
    expect((await s.call("POST", `/api/schedules/suggestions/${rw.id}/reject`, {})).body.suggestion).toMatchObject({ state: "rejected" });
    await expect(decideSuggestion(s.db, s.home, "local", rw.id, true, "o")).rejects.toThrow("already rejected");
  });

  test("a suggestion that won't load is refused when it's made", async () => {
    const s = await withJobs({});
    expect(() => suggestJob(s.db, { name: "bad", yaml: "schedule: whenever\nproject: toy\nprompt: bad.md\n", prompt: "x" }, "why", null)).toThrow("schedule");
  });
});

describe("a job's findings as one decision", () => {
  test("output: decision lands in the focus queue as job findings, and {{backlog}} gives it the backlog", async () => {
    const s = await withJobs({});
    addToBacklog(s.db, "toy", "Dark mode\nFor the docs.", { size: "M" });
    writeFileSync(join(paths(s.home).prompts, "groom.md"), "The backlog:\n{{backlog}}\n");
    const job = parseJob("groom", 'schedule: "0 7 * * 5"\nproject: toy\nprompt: groom.md\noutput: decision\n');
    const t = queueJob(s.db, s.home, job, NOW);
    expect(t.body).toContain("Dark mode [M]");
    transition(s.db, t.id, "running");
    s.db.run("INSERT INTO events (at, kind, ticket_id, data) VALUES (?, 'job.output', ?, ?)", [NOW.toISOString(), t.id, JSON.stringify({ job: "groom", to: "decision", summary: "2 suggestions" })]);
    transition(s.db, t.id, "needs_you", "2 suggestions");
    expect(decisionKind(s.db, getTicket(s.db, t.id)!)).toBe("findings");
  });
});
