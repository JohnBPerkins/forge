import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent, type FakeAgentScript } from "../../src/agents/fake";
import { ticketEvents } from "../../src/core/events";
import { readResult, runStage, runTicket, SHUTDOWN_REASON } from "../../src/core/flow";
import { isInside, paths } from "../../src/core/paths";
import { ticketPrs } from "../../src/core/prs";
import { runLogAfter } from "../../src/core/runlog";
import { RESUME_REASON } from "../../src/core/resume";
import { getRun } from "../../src/core/runs";
import { addTicket, getTicket } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { RunnerBusyError, type SandboxSpec } from "../../src/runner/runner";
import { makeToyForge, plantedAwsKey, type ToyOptions } from "../fixtures";
import { tempDir } from "../helpers";

const COMMIT_HELLO = 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "add hello"';
const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] };

async function run(script: FakeAgentScript, opts: ToyOptions = {}) {
  const s = await makeToyForge(opts);
  const runner = new FakeRunner([s.home]);
  const github = new FakeGitHubClient();
  const agent = new FakeAgent(script);
  const outcome = await runTicket({ db: s.db, home: s.home, config: s.config, runner, agent, github }, s.ticketId);
  const kinds = ticketEvents(s.db, s.ticketId).map((e) => e.kind);
  const pushed = async () => (await git(s.origin, ["for-each-ref", "--format=%(refname)", "refs/heads/agent/"])).trim();
  return { ...s, runner, github, agent, outcome, kinds, pushed };
}

describe("the model key (Phase 4 task 12)", () => {
  test("a project on an API key gives its agent sandbox the key through sbx, never in env; check sandboxes get none", async () => {
    const s = await makeToyForge({ manifestExtra: "model_key: api\n" });
    const key = ["sk-ant-api03", "FLOWTEST", "1111"].join("-");
    writeFileSync(join(paths(s.home).secrets, "anthropic-api-key"), `${key}\n`, { mode: 0o600 });
    const runner = new FakeRunner([s.home]);
    const out = await runTicket({ db: s.db, home: s.home, config: s.config, runner, agent: new FakeAgent({ script: COMMIT_HELLO, result: SUCCESS }), github: new FakeGitHubClient() }, s.ticketId);
    expect(out.state).toBe("done");
    const [agentBox, checkBox] = runner.started;
    expect(agentBox!.modelKey).toBe(key);
    expect(checkBox!.modelKey).toBeUndefined();
    for (const spec of runner.started) expect(JSON.stringify(spec.env)).not.toContain(key);
    expect(ticketEvents(s.db, s.ticketId).find((e) => e.kind === "sandbox.start")?.data).toMatchObject({ model_key: "api" });
    expect(JSON.stringify(ticketEvents(s.db, s.ticketId))).not.toContain(key);
  });

  test("a project on the subscription gets no key, and one on an API key without the key file stops before an agent runs", async () => {
    const sub = await run({ script: COMMIT_HELLO, result: SUCCESS });
    expect(sub.runner.started.every((x) => x.modelKey === undefined)).toBe(true);
    const s = await makeToyForge({ manifestExtra: "model_key: api\n" });
    const runner = new FakeRunner([s.home]);
    const out = await runTicket({ db: s.db, home: s.home, config: s.config, runner, agent: new FakeAgent({ script: COMMIT_HELLO, result: SUCCESS }), github: new FakeGitHubClient() }, s.ticketId);
    expect(out.state).not.toBe("done");
    expect(out.reason).toContain("anthropic-api-key");
    expect(runner.started).toEqual([]);
  });
});

describe("a passing run", () => {
  test("ends done with the branch pushed and a PR opened", async () => {
    const r = await run({ script: COMMIT_HELLO, result: SUCCESS, costUsd: 0.42 });

    expect(r.outcome).toMatchObject({ state: "done", reason: null });
    expect(getTicket(r.db, r.ticketId)?.state).toBe("done");
    expect(getRun(r.db, r.outcome.runId)?.state).toBe("succeeded");
    expect(await r.pushed()).toBe(`refs/heads/agent/${r.ticketId}`);
    expect(await git(r.origin, ["log", "-1", "--format=%s", `agent/${r.ticketId}`])).toBe("add hello\n");

    expect(r.github.requests).toHaveLength(1);
    expect(r.github.requests[0]).toMatchObject({ repo: "you/site", head: `agent/${r.ticketId}`, base: "main", title: "Say hello" });
    expect(r.github.requests[0]?.body).toContain("Added hello.txt.");
    expect(r.github.requests[0]?.body).toContain("spend $0.42");

    expect(r.kinds).toEqual([
      "ticket.added", "ticket.state", "run.start", "workspace", "sandbox.start", "agent.start", "sandbox.stop", "spend", "agent.exit",
      "commits", "result", "check", "check", "check", "sandbox.start", "check", "check", "sandbox.stop", "push", "pr", "run.end", "ticket.state",
    ]);
  });

  test("the agent gets the prompt, a sandbox holding only the run folder, and no secrets", async () => {
    const r = await run({ script: `cp .forge/prompt.md site/seen.md && git -C site add seen.md && ${COMMIT_HELLO}`, result: SUCCESS });
    expect(r.outcome.state).toBe("done");
    const seen = await git(r.origin, ["show", `agent/${r.ticketId}:seen.md`]);
    expect(seen).toContain("# Implement a ticket");
    expect(seen).toContain(`# Ticket ${r.ticketId}: Say hello`);
    expect(seen).toContain("Add hello.txt containing hello.");
    expect(seen).toContain("`site/` is you/site");

    expect(r.runner.started.map((s) => s.name)).toEqual([`forge-run-${r.outcome.runId}`, `forge-check-${r.outcome.runId}`]);
    const agentBox = r.runner.started[0]!;
    expect(agentBox.mount).toBe(join(r.config.runs_dir, String(r.outcome.runId)));
    for (const spec of r.runner.started) {
      expect(isInside(spec.mount, r.home)).toBe(false);
      expect(spec.env).toEqual({});
      expect(spec.egress).toEqual(["github.com"]);
    }
    expect(await r.runner.list()).toEqual([]);
  });

  test("a note from Send back reaches the agent's prompt", async () => {
    const s = await makeToyForge();
    s.db.run("UPDATE tickets SET note = ? WHERE id = ?", ["Keep the file to one line.", s.ticketId]);
    const runner = new FakeRunner([s.home]);
    const agent = new FakeAgent({ script: `cp .forge/prompt.md site/seen.md && git -C site add seen.md && ${COMMIT_HELLO}`, result: SUCCESS });
    await runTicket({ db: s.db, home: s.home, config: s.config, runner, agent, github: new FakeGitHubClient() }, s.ticketId);
    const seen = await git(s.origin, ["show", `agent/${s.ticketId}:seen.md`]);
    expect(seen).toContain("## Note on the last attempt");
    expect(seen).toContain("Keep the file to one line.");
  });

  test("what the agent printed is kept as the run's log", async () => {
    const r = await run({ script: `echo working on it; ${COMMIT_HELLO}`, result: SUCCESS });
    const lines = runLogAfter(r.db, r.outcome.runId).map((l) => l.line);
    expect(lines).toContain("working on it");
    expect(ticketPrs(r.db, r.ticketId)).toMatchObject([{ repo: "you/site", number: 1, state: "open", run_id: r.outcome.runId }]);
  });

  test("cleans up the run folder and trusted copies after the push", async () => {
    const r = await run({ script: COMMIT_HELLO, result: SUCCESS });
    expect(existsSync(join(r.config.runs_dir, String(r.outcome.runId)))).toBe(false);
    expect(existsSync(join(paths(r.home).repos, String(r.outcome.runId)))).toBe(false);
  });
});

describe("runs that need you", () => {
  async function expectNeedsYou(r: Awaited<ReturnType<typeof run>>, reason: string) {
    expect(r.outcome.state).toBe("needs_you");
    expect(r.outcome.reason).toContain(reason);
    expect(getTicket(r.db, r.ticketId)).toMatchObject({ state: "needs_you", reason: r.outcome.reason });
    expect(await r.pushed()).toBe("");
    expect(r.github.requests).toEqual([]);
    expect(await r.runner.list()).toEqual([]);
  }

  test("the agent asks for input", async () => {
    const r = await run({ script: COMMIT_HELLO, result: { ...SUCCESS, outcome: "needs_input", notes: "Which greeting?" } });
    await expectNeedsYou(r, "the agent reported needs_input: Which greeting?");
    expect(r.runner.started).toHaveLength(1); // no check sandbox
  });

  test("the agent reports failure", async () => {
    await expectNeedsYou(await run({ script: COMMIT_HELLO, result: { ...SUCCESS, outcome: "failed", summary: "Couldn't." } }), "reported failed: Couldn't.");
  });

  test("success with no commits", async () => {
    await expectNeedsYou(await run({ script: "true", result: SUCCESS }), "the agent made no commits");
  });

  test("no result.json", async () => {
    await expectNeedsYou(await run({ script: COMMIT_HELLO }), ".forge/result.json is invalid: missing");
  });

  test("an invalid result.json", async () => {
    await expectNeedsYou(await run({ script: COMMIT_HELLO, result: { version: 3 } }), '"version" must be 2');
  });

  test("the agent exits non-zero", async () => {
    const r = await run({ script: `${COMMIT_HELLO} && echo giving up`, result: SUCCESS, exitCode: 3 });
    await expectNeedsYou(r, "the agent exited with code 3");
    const exit = ticketEvents(r.db, r.ticketId).find((e) => e.kind === "agent.exit");
    expect(exit?.data).toMatchObject({ code: 3, stopped: null, tail: "giving up" });
  });

  test("a planted AWS key blocks the push, even though the agent claims success", async () => {
    const r = await run({ script: `cd site && printf '%s' "$KEY" > aws.ini; git add aws.ini && git commit -qm config && cd .. && ${COMMIT_HELLO}`.replace("$KEY", plantedAwsKey()), result: SUCCESS });
    await expectNeedsYou(r, "check failed: secret-scan (site)");
  });

  test("touching a never_touch path blocks the push", async () => {
    const r = await run({ script: COMMIT_HELLO, result: SUCCESS }, { manifestExtra: "never_touch: [hello.txt]\n" });
    await expectNeedsYou(r, "check failed: paths (site): commits touch never_touch paths: hello.txt");
  });

  test("touching an always_needs_you path opens a PR marked for review", async () => {
    const r = await run({ script: COMMIT_HELLO, result: SUCCESS }, { manifestExtra: "always_needs_you: [hello.txt]\n" });
    expect(r.outcome.state).toBe("done");
    expect(r.github.requests[0]?.body).toContain("**Needs your review.**");
  });

  test("a failing acceptance command blocks the push", async () => {
    await expectNeedsYou(await run({ script: COMMIT_HELLO, result: SUCCESS }, { accept: "test -f site/goodbye.txt" }), "check failed: accept: failed (exit 1)");
  });

  test("a workflow change blocks the push", async () => {
    const script = `cd site && mkdir -p .github/workflows && echo 'on: push' > .github/workflows/x.yml && git add .github && git commit -qm ci && cd .. && ${COMMIT_HELLO}`;
    await expectNeedsYou(await run({ script, result: SUCCESS }), "check failed: ci-guard (site)");
  });

  test("the time limit stops the sandbox", async () => {
    const r = await run({ script: `${COMMIT_HELLO} && sleep 30`, result: SUCCESS }, { minutes: 0.005 });
    await expectNeedsYou(r, "stopped after the 0.005-minute limit");
    expect(getRun(r.db, r.outcome.runId)?.state).toBe("stopped");
  }, 10_000);
});

describe("result.json is read safely", () => {
  test("a symlink to a host file is refused, and the file isn't read", async () => {
    const secret = join(tempDir(), "secret.json");
    writeFileSync(secret, JSON.stringify({ ...SUCCESS, summary: "host-only-text" }));
    const r = await run({ script: `mkdir -p .forge && ln -s '${secret}' .forge/result.json && ${COMMIT_HELLO}` });
    expect(r.outcome.reason).toBe(".forge/result.json is invalid: is a symlink");
    expect(JSON.stringify(ticketEvents(r.db, r.ticketId))).not.toContain("host-only-text");
  });

  test("readResult refuses a symlinked .forge folder", () => {
    const root = tempDir();
    const elsewhere = tempDir();
    writeFileSync(join(elsewhere, "result.json"), JSON.stringify(SUCCESS));
    symlinkSync(elsewhere, join(root, ".forge"));
    expect(readResult(root)).toEqual({ ok: false, errors: [".forge is missing or not a folder"] });
  });

  test("readResult refuses something that isn't a file", () => {
    const root = tempDir();
    Bun.spawnSync(["mkdir", "-p", join(root, ".forge", "result.json")]);
    expect(readResult(root)).toEqual({ ok: false, errors: ["not a regular file"] });
  });
});

describe("Forge errors", () => {
  test("a ticket for a project with no manifest fails the ticket", async () => {
    const r = await run({ script: COMMIT_HELLO, result: SUCCESS }, { project: "ghost" });
    expect(r.outcome.state).toBe("failed");
    expect(r.outcome.reason).toContain('Forge error: ');
    expect(r.outcome.reason).toContain('no manifest for project "ghost"');
    expect(getRun(r.db, r.outcome.runId)?.state).toBe("failed");
  });

  test("refuses a ticket that isn't running", async () => {
    const s = await makeToyForge();
    const t = addTicket(s.db, { project: "toy", title: "queued" });
    const deps = { db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent: new FakeAgent(), github: new FakeGitHubClient() };
    await expect(runTicket(deps, t.id)).rejects.toThrow("isn't running");
  });
});

/** Its first `busy` starts fail as Docker Hub's pull limit does. */
class BusyRunner extends FakeRunner {
  constructor(
    forbidden: string[],
    private busy: number,
    private readonly onBusy: () => void = () => {},
  ) {
    super(forbidden);
  }
  override async start(spec: SandboxSpec) {
    if (this.busy > 0) {
      this.busy -= 1;
      this.onBusy();
      throw new RunnerBusyError("Docker Hub's pull limit was reached");
    }
    return super.start(spec);
  }
}

describe("Docker Hub's pull limit", () => {
  test("the run waits for its sandboxes instead of failing", async () => {
    const s = await makeToyForge();
    const runner = new BusyRunner([s.home], 2);
    const deps = { db: s.db, home: s.home, config: s.config, runner, agent: new FakeAgent({ script: COMMIT_HELLO, result: SUCCESS }), github: new FakeGitHubClient(), busyDelaysMs: [1, 1, 1] };
    const outcome = await runTicket(deps, s.ticketId);
    expect(outcome.state).toBe("done");
    const waits = ticketEvents(s.db, s.ticketId).filter((e) => e.kind === "sandbox.wait");
    expect(waits.map((e) => e.data.name)).toEqual([`forge-run-${outcome.runId}`, `forge-run-${outcome.runId}`]);
  });

  test("a shutdown while waiting ends the run as a shutdown", async () => {
    const s = await makeToyForge();
    const ctl = new AbortController();
    const runner = new BusyRunner([s.home], 1, () => setTimeout(() => ctl.abort(), 10));
    const deps = { db: s.db, home: s.home, config: s.config, runner, agent: new FakeAgent({ script: COMMIT_HELLO, result: SUCCESS }), github: new FakeGitHubClient(), signal: ctl.signal };
    const outcome = await runTicket(deps, s.ticketId);
    expect(outcome).toMatchObject({ state: "queued", reason: RESUME_REASON });
    expect(getRun(s.db, outcome.runId)).toMatchObject({ state: "stopped", reason: SHUTDOWN_REASON });
  });
});

test("the prompt file is in place before the agent starts", async () => {
  const r = await run({ script: `test -s .forge/prompt.md && ${COMMIT_HELLO}`, result: SUCCESS });
  expect(r.outcome.state).toBe("done");
  expect(readFileSync(join(paths(r.home).prompts, "implement.md"), "utf8")).toContain("The ticket follows.");
});

describe("stages", () => {
  const STAGE_RESULTS = {
    intake: { spec: { project: "toy", new_project: null, title: "Hello", body: "Add hello.txt." } },
    plan: { children: [{ key: "hello", title: "Add hello.txt", body: "", paths: ["site/hello.txt"], accept: "test -f site/hello.txt", depends_on: [] }] },
    plan_review: { verdict: "approve", comments: [] },
    code_review: { verdict: "reject", comments: [{ file: "site/hello.txt", line: 1, text: "Say hello properly." }] },
  } as const;

  for (const [stage, fields] of Object.entries(STAGE_RESULTS) as [keyof typeof STAGE_RESULTS, object][]) {
    test(`${stage} runs on its manifest model and returns its own result`, async () => {
      const s = await makeToyForge({ planner: "opus", reviewer: "opus-review" });
      const agent = new FakeAgent({ result: { version: 2, stage, outcome: "success", summary: "Done.", ...fields } });
      const out = await runStage({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github: new FakeGitHubClient() }, s.ticketId, stage);
      expect(out.ok).toBe(true);
      if (out.ok) expect(out.result).toMatchObject({ stage, ...fields });
      expect(agent.runs[0]?.model).toBe(stage === "intake" || stage === "plan" ? "opus" : "opus-review");
      expect(getRun(s.db, out.runId)).toMatchObject({ stage, state: "succeeded" });
      // The ticket is the caller's to move.
      expect(getTicket(s.db, s.ticketId)?.state).toBe("running");
    });
  }

  test("the implement stage runs on the implementer's model", async () => {
    const r = await run({ script: COMMIT_HELLO, result: SUCCESS }, { model: "sonnet", planner: "opus", reviewer: "opus" });
    expect(r.agent.runs[0]?.model).toBe("sonnet");
  });

  test("a read-only stage can't commit: what it commits is never fetched, checked or pushed", async () => {
    const s = await makeToyForge();
    const runner = new FakeRunner([s.home]);
    const github = new FakeGitHubClient();
    // It commits, and even writes the next file Forge would push.
    const agent = new FakeAgent({ script: COMMIT_HELLO, result: { version: 2, stage: "plan_review", outcome: "success", summary: "Fine.", verdict: "approve" } });
    const out = await runStage({ db: s.db, home: s.home, config: s.config, runner, agent, github }, s.ticketId, "plan_review");
    expect(out.ok).toBe(true);
    const kinds = ticketEvents(s.db, s.ticketId).map((e) => e.kind);
    for (const k of ["commits", "check", "push", "pr"]) expect(kinds).not.toContain(k);
    expect((await git(s.origin, ["for-each-ref", "refs/heads/agent/"])).trim()).toBe("");
    expect(github.requests).toEqual([]);
    // Its run folder and Forge's copy of the repo are gone, commits and all.
    expect(existsSync(join(paths(s.home).repos, String(out.runId)))).toBe(false);
    expect(existsSync(join(s.config.runs_dir, String(out.runId)))).toBe(false);
    // Only the sandbox the stage ran in was started: no check sandbox.
    expect(runner.started.map((x) => x.name)).toEqual([`forge-run-${out.runId}`]);
  });

  test("a read-only stage's invalid or unsuccessful result fails its run", async () => {
    const s = await makeToyForge();
    const deps = { db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), github: new FakeGitHubClient() };
    const v1 = await runStage({ ...deps, agent: new FakeAgent({ result: SUCCESS }) }, s.ticketId, "plan");
    expect(v1).toMatchObject({ ok: false });
    expect(!v1.ok && v1.reason).toContain("version 1 is only for the implement stage");
    const stuck = await runStage({ ...deps, agent: new FakeAgent({ result: { version: 2, stage: "plan", outcome: "needs_input", summary: "Which feed format?" } }) }, s.ticketId, "plan");
    expect(!stuck.ok && stuck.reason).toBe("the agent reported needs_input: Which feed format?");
    expect(getRun(s.db, stuck.runId)?.state).toBe("failed");
  });

  test("runStage refuses the implement stage", async () => {
    const s = await makeToyForge();
    const deps = { db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent: new FakeAgent(), github: new FakeGitHubClient() };
    await expect(runStage(deps, s.ticketId, "implement")).rejects.toThrow("isn't a read-only stage");
  });

  test("a control repo's own stage prompt replaces the built-in one", async () => {
    const s = await makeToyForge();
    writeFileSync(join(paths(s.home).prompts, "plan.md"), "# Our own planning prompt\n");
    const agent = new FakeAgent({ script: "cp .forge/prompt.md /dev/null", result: { version: 2, stage: "plan", outcome: "needs_input", summary: "x" } });
    const seen: string[] = [];
    const runner = new FakeRunner([s.home]);
    const start = runner.start.bind(runner);
    runner.start = async (spec) => {
      seen.push(readFileSync(join(spec.mount, ".forge/prompt.md"), "utf8"));
      return start(spec);
    };
    await runStage({ db: s.db, home: s.home, config: s.config, runner, agent, github: new FakeGitHubClient() }, s.ticketId, "plan");
    expect(seen[0]).toStartWith("# Our own planning prompt");
    expect(seen[0]).toContain("# Ticket");
  });
});
