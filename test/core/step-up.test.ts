import { expect, test } from "bun:test";
import { FakeAgent } from "../../src/agents/fake";
import { ticketEvents } from "../../src/core/events";
import { runTicket } from "../../src/core/flow";
import { getRun } from "../../src/core/runs";
import { failedCheckRuns } from "../../src/core/step-up";
import { transition } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge, type ToyOptions } from "../fixtures";

const SUCCESS = { version: 2, stage: "implement", outcome: "success", summary: "Did it." };
// The toy project's check wants hello.txt; this commits something else, so the check fails.
const FAILS_CHECK = "cd site && echo x > other.txt && git add other.txt && git commit -qm other";
const PASSES = "cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello";

async function forge(opts: ToyOptions = {}) {
  const s = await makeToyForge({ model: "sonnet", planner: "opus", accept: "true", ...opts });
  const run = async (script: string) => {
    const agent = new FakeAgent({ script, result: SUCCESS });
    const o = await runTicket({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github: new FakeGitHubClient() }, s.ticketId);
    return { o, model: agent.runs[0]?.model, recorded: getRun(s.db, o.runId)?.model };
  };
  const again = () => {
    transition(s.db, s.ticketId, "queued");
    transition(s.db, s.ticketId, "running");
  };
  return { ...s, run, again };
}

test("after two failed check runs, the next attempt uses the larger model, and each run records its model", async () => {
  const f = await forge();
  const first = await f.run(FAILS_CHECK);
  expect(first).toMatchObject({ model: "sonnet", recorded: "sonnet" });
  expect(first.o.reason).toStartWith("check failed:");
  f.again();
  expect((await f.run(FAILS_CHECK)).model).toBe("sonnet");
  expect(failedCheckRuns(f.db, f.ticketId)).toBe(2);
  f.again();
  const third = await f.run(PASSES);
  expect(third).toMatchObject({ model: "opus", recorded: "opus" });
  expect(third.o.state).toBe("done");
  expect(ticketEvents(f.db, f.ticketId).find((e) => e.kind === "model.step_up")?.data).toEqual({ model: "opus", why: "2 earlier runs failed their checks" });
});

test("other failures don't count toward the step-up", async () => {
  const f = await forge();
  await f.run("true"); // no commits: waits for the owner, not a check failure
  f.again();
  await f.run("true");
  f.again();
  expect((await f.run(PASSES)).model).toBe("sonnet");
});

test("a ticket that declares an always-needs-you path uses the larger model from the start", async () => {
  const f = await forge({ manifestExtra: "always_needs_you: [auth/]\n" });
  f.db.run("UPDATE tickets SET paths = ? WHERE id = ?", [JSON.stringify(["site/auth/login.ts"]), f.ticketId]);
  expect((await f.run(PASSES)).model).toBe("opus");
  expect(ticketEvents(f.db, f.ticketId).find((e) => e.kind === "model.step_up")?.data.why).toBe("it touches an always-needs-you path");
});

test("with no larger model named, there's nothing to step up to", async () => {
  const f = await forge({ planner: "sonnet" });
  await f.run(FAILS_CHECK);
  f.again();
  await f.run(FAILS_CHECK);
  f.again();
  expect((await f.run(PASSES)).model).toBe("sonnet");
});
