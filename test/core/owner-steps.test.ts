import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent } from "../../src/agents/fake";
import { ticketEvents } from "../../src/core/events";
import { runStage, runTicket } from "../../src/core/flow";
import { buildPrompt } from "../../src/core/prompt";
import { parseResult } from "../../src/core/result";
import { ownerStepReason } from "../../src/core/resume";
import { getRun } from "../../src/core/runs";
import { answerOwnerStep, getTicket, ownerStepOf, transition } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { OWNER_HEADER, startAdminServer, WRITE_HEADER, type AdminServer } from "../../src/server/admin";
import { makeToyForge } from "../fixtures";

const STEP = { where: "validator", do: "Run `sbx version` and copy what it prints.", paste_back: "the output of sbx version" };
const SUCCESS = { version: 2, stage: "implement", outcome: "success", summary: "Done." };
const STOP = { version: 2, stage: "implement", outcome: "needs_input", summary: "I need the sbx version.", owner_step: STEP };

describe("owner steps in result.json", () => {
  test("an owner step goes with needs_input and needs where, do and paste_back", () => {
    expect(parseResult(JSON.stringify(STOP))).toMatchObject({ ok: true, value: { owner_step: STEP } });
    expect(parseResult(JSON.stringify({ ...STOP, outcome: "success" }))).toEqual({ ok: false, errors: [`"owner_step" goes with the outcome needs_input`] });
    const r = parseResult(JSON.stringify({ ...STOP, owner_step: { where: "validator", do: "", extra: 1 } }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors).toContain(`unknown field "owner_step.extra"`);
      expect(r.errors).toContain(`"owner_step.do" must be a non-empty string`);
      expect(r.errors).toContain(`"owner_step.paste_back" must be a non-empty string`);
    }
  });

  test("a planned ticket can say it will need the owner partway", () => {
    const child = { key: "check", title: "Check sbx", body: "", paths: ["site/docs/sbx.md"], accept: null, depends_on: [] };
    const plan = (c: object) => JSON.stringify({ version: 2, stage: "plan", outcome: "success", summary: "s", children: [c] });
    expect(parseResult(plan({ ...child, owner_step: "run sbx version on validator" }), "plan")).toMatchObject({ ok: true, value: { children: [{ owner_step: "run sbx version on validator" }] } });
    expect(parseResult(plan(child), "plan")).toMatchObject({ ok: true, value: { children: [{ owner_step: null }] } });
  });
});

describe("a run that stops for an owner step", () => {
  async function forge() {
    const s = await makeToyForge({ accept: 'test -f site/first.txt && test "$(cat site/hello.txt)" = hello' });
    const runner = new FakeRunner([s.home]);
    const github = new FakeGitHubClient();
    const deps = (agent: FakeAgent) => ({ db: s.db, home: s.home, config: s.config, runner, agent, github });
    return { ...s, runner, deps };
  }

  test("waits in Needs you with its step, then the answer reaches the next run, which carries on from the same commits", async () => {
    const f = await forge();
    const first = await runTicket(f.deps(new FakeAgent({ script: "cd site && echo 1 > first.txt && git add first.txt && git commit -qm first", result: STOP })), f.ticketId);
    expect(first).toMatchObject({ state: "needs_you", reason: ownerStepReason("validator") });
    expect(getRun(f.db, first.runId)).toMatchObject({ state: "stopped" });
    expect(ownerStepOf(getTicket(f.db, f.ticketId)!)).toEqual(STEP);
    // The folder is kept for the next run, and it isn't counted as a problem.
    expect(existsSync(join(f.config.runs_dir, String(first.runId), "site"))).toBe(true);
    expect(f.db.query("SELECT * FROM problems").all()).toEqual([]);

    const answered = answerOwnerStep(f.db, f.ticketId, { done: true, text: "sbx 0.9.1" });
    expect(answered).toMatchObject({ state: "queued", owner_step: null });
    expect(answered.note).toContain("sbx 0.9.1");
    expect(answered.note).toContain(STEP.do);

    transition(f.db, f.ticketId, "running");
    // The next run sees the answer in its prompt and the first run's commit in its branch.
    const second = await runTicket(
      f.deps(
        new FakeAgent({
          script: "grep -q 'sbx 0.9.1' .forge/prompt.md && git -C site log --format=%s | grep -qx first && cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello",
          result: SUCCESS,
        }),
      ),
      f.ticketId,
    );
    expect(second.state).toBe("done");
    expect((await git(f.origin, ["log", "--format=%s", `main..agent/${f.ticketId}`])).trim().split("\n")).toEqual(["hello", "first"]);
    expect(ticketEvents(f.db, f.ticketId).find((e) => e.kind === "run.resumed")?.data).toEqual({ from: first.runId, commits: 1 });
  });

  test("Can't do sends the reason back so the next run finds another way", async () => {
    const f = await forge();
    await runTicket(f.deps(new FakeAgent({ result: STOP })), f.ticketId);
    const t = answerOwnerStep(f.db, f.ticketId, { done: false, text: "validator is down this week" });
    expect(t.note).toContain("couldn't do the step");
    expect(t.note).toContain("validator is down this week");
    expect(ticketEvents(f.db, f.ticketId).at(-1)).toMatchObject({ kind: "ticket.owner_step_answered", data: { done: false } });
  });

  test("leaving Needs you any other way drops the step", async () => {
    const f = await forge();
    await runTicket(f.deps(new FakeAgent({ result: STOP })), f.ticketId);
    expect(transition(f.db, f.ticketId, "closed").owner_step).toBeNull();
  });

  test("a review can't stop for one; a read-only job can", async () => {
    const f = await forge();
    const review = await runStage(f.deps(new FakeAgent({ result: { version: 2, stage: "code_review", outcome: "needs_input", summary: "s", verdict: null, comments: [], owner_step: STEP } })), f.ticketId, "code_review");
    expect(review).toMatchObject({ ok: false, reason: "the agent reported needs_input: s" });
    expect(getTicket(f.db, f.ticketId)!.owner_step).toBeNull();
    const job = await runStage(f.deps(new FakeAgent({ result: { version: 2, stage: "job", outcome: "needs_input", summary: "s", owner_step: STEP } })), f.ticketId, "job");
    expect(job).toMatchObject({ ok: false, reason: ownerStepReason("validator") });
    expect(JSON.parse(getTicket(f.db, f.ticketId)!.owner_step!)).toEqual(STEP);
  });

  test("the prompt tells implementers, planners and jobs how to ask, and not reviewers", async () => {
    const f = await forge();
    const t = getTicket(f.db, f.ticketId)!;
    const manifest = { repos: [], concurrency: { max_agents: 3 } } as unknown as Parameters<typeof buildPrompt>[2];
    expect(buildPrompt("# x", t, manifest, "implement")).toContain("Commit what you have first");
    expect(buildPrompt("# x", t, manifest, "plan")).toContain('"owner_step"');
    expect(buildPrompt("# x", t, manifest, "code_review")).not.toContain('"owner_step"');
  });
});

describe("admin API: answering an owner step", () => {
  let server: AdminServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });
  const OWNER = "owner@example.com";

  async function waiting() {
    const s = await makeToyForge();
    await runTicket({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent: new FakeAgent({ result: STOP }), github: new FakeGitHubClient() }, s.ticketId);
    server = startAdminServer({ db: s.db, home: s.home, owners: [OWNER], sandboxes: 1 }, 0);
    const answer = (id: number, body: unknown) =>
      fetch(`${server!.url}/api/tickets/${id}/owner-step`, {
        method: "POST",
        headers: { [OWNER_HEADER]: OWNER, [WRITE_HEADER]: "1", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    return { ...s, answer };
  }

  test("Done queues the ticket with the answer as its note", async () => {
    const s = await waiting();
    const r = await s.answer(s.ticketId, { done: true, text: "sbx 0.9.1" });
    expect(r.status).toBe(200);
    expect(getTicket(s.db, s.ticketId)).toMatchObject({ state: "queued", owner_step: null });
  });

  test("an answer holding a secret is refused, so it never reaches the sandbox", async () => {
    const s = await waiting();
    const token = ["gh", "p_", "R7xQ2mZ9vL4kT8wN1bY6cH3jF5dS0aPeUuIo"].join("");
    const r = await s.answer(s.ticketId, { done: true, text: `here you go: ${token}` });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toContain("looks like it holds a secret");
    expect(getTicket(s.db, s.ticketId)!.state).toBe("needs_you");
  });

  test("a ticket not waiting on a step, or an answer without text, is refused", async () => {
    const s = await waiting();
    expect((await s.answer(s.ticketId, { done: true, text: "" })).status).toBe(400);
    expect((await s.answer(s.ticketId, { text: "x" })).status).toBe(400);
    await s.answer(s.ticketId, { done: true, text: "ok" });
    expect((await s.answer(s.ticketId, { done: true, text: "again" })).status).toBe(409);
  });
});
