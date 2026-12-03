import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent } from "../../src/agents/adapter";
import { parseStreamLine } from "../../src/agents/claude-code";
import { FakeAgent } from "../../src/agents/fake";
import { openState } from "../../src/core/db";
import { ticketEvents } from "../../src/core/events";
import { runTicket } from "../../src/core/flow";
import { apiCost, HIGHEST_PRICE, priceFor, type TokenUsage } from "../../src/core/pricing";
import { getRun } from "../../src/core/runs";
import { getTicket } from "../../src/core/tickets";
import { recordLimits, SpendRecorder } from "../../src/core/usage";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge } from "../fixtures";
import { tempDir } from "../helpers";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "stream-json-subscription.jsonl");
const fixtureEvents = (): AgentEvent[] => readFileSync(FIXTURE, "utf8").split("\n").filter((l) => l !== "").flatMap(parseStreamLine);

const usage = (over: Partial<TokenUsage> = {}): TokenUsage => ({
  input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, fast: false, usOnly: false, ...over,
});

describe("reading Claude Code's stream-json", () => {
  test("one usage event per call, with the model and every token kind", () => {
    const u = fixtureEvents().filter((e) => e.kind === "usage");
    expect(u).toEqual([
      {
        kind: "usage",
        messageId: "msg_011Chd3kRYGEmyujW7pxB5bB",
        model: "claude-opus-5-5",
        usage: { input: 2, output: 4, cacheWrite5m: 0, cacheWrite1h: 13151, cacheRead: 11834, fast: false, usOnly: false },
      },
    ]);
  });

  test("the price table gives exactly the cost Claude Code reported for the captured run", () => {
    const e = fixtureEvents();
    const call = e.find((x) => x.kind === "usage");
    const result = e.find((x) => x.kind === "result");
    if (call?.kind !== "usage" || result?.kind !== "result") throw new Error("fixture changed");
    expect(apiCost(call.model, call.usage)).toBeCloseTo(result.costUsd as number, 10);
  });

  test("a subscription's rate-limit windows", () => {
    const l = fixtureEvents().find((x) => x.kind === "limits");
    expect(l).toMatchObject({
      kind: "limits",
      reading: {
        status: "allowed",
        fiveHour: { utilization: 0.06, resetsAt: 1796235600, status: "allowed" },
        sevenDay: { utilization: 0.12, resetsAt: 1796241600, status: "allowed" },
      },
    });
  });

  test("an API key's reading has no windows", () => {
    const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1796235600 } });
    expect(parseStreamLine(line)).toEqual([
      { kind: "limits", reading: { status: "allowed", fiveHour: null, sevenDay: null, raw: { status: "allowed", resetsAt: 1796235600 } } },
    ]);
  });

  test("cache writes without a breakdown count as 1-hour writes", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { id: "m1", model: "claude-sonnet-5-5", content: [], usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 300 } },
    });
    expect(parseStreamLine(line)).toEqual([
      { kind: "usage", messageId: "m1", model: "claude-sonnet-5-5", usage: usage({ input: 1, output: 2, cacheWrite1h: 300 }) },
    ]);
  });
});

describe("pricing", () => {
  test("dated and context-suffixed model names find their price", () => {
    expect(priceFor("claude-sonnet-4-5-20250929")).toEqual(priceFor("claude-sonnet-4-5"));
    expect(priceFor("claude-opus-5-5[1m]")).toEqual(priceFor("claude-opus-5-5"));
    expect(priceFor("gpt-5")).toBeNull();
    expect(apiCost("gpt-5", usage({ input: 1 }))).toBeNull();
  });

  test("a million of each token kind on Sonnet 5.5", () => {
    expect(apiCost("claude-sonnet-5-5", usage({ input: 1e6 }))).toBe(2);
    expect(apiCost("claude-sonnet-5-5", usage({ output: 1e6 }))).toBe(10);
    expect(apiCost("claude-sonnet-5-5", usage({ cacheWrite5m: 1e6 }))).toBe(2.5);
    expect(apiCost("claude-sonnet-5-5", usage({ cacheWrite1h: 1e6 }))).toBe(4);
    expect(apiCost("claude-sonnet-5-5", usage({ cacheRead: 1e6 }))).toBe(0.1);
  });

  test("fast mode doubles it and US-only inference adds 10%", () => {
    expect(apiCost("claude-opus-5-5", usage({ input: 1e6, fast: true }))).toBe(8);
    expect(apiCost("claude-opus-5-5", usage({ input: 1e6, usOnly: true }))).toBeCloseTo(4.4, 10);
  });

  test("Haiku 5.5 prompts over 100,000 tokens use the higher prices", () => {
    expect(apiCost("claude-haiku-5-5", usage({ input: 100_000 }))).toBeCloseTo(0.01, 10);
    expect(apiCost("claude-haiku-5-5", usage({ input: 50_000, cacheRead: 50_001 }))).toBeCloseTo(0.025 + 0.0025, 6);
  });
});

describe("SpendRecorder", () => {
  async function recorder() {
    const forge = await makeToyForge();
    return { forge, spend: new SpendRecorder(forge.db, { project: "toy", ticketId: forge.ticketId, runId: 1, stage: "implement" }) };
  }

  test("a call reported twice is one row with its last counts", async () => {
    const { forge, spend } = await recorder();
    forge.db.run("INSERT INTO runs (ticket_id, stage, state, started_at) VALUES (?, 'implement', 'running', 'x')", [forge.ticketId]);
    spend.usage("m1", "claude-sonnet-5-5", usage({ input: 10, output: 1 }));
    spend.usage("m1", "claude-sonnet-5-5", usage({ input: 10, output: 500_000 }));
    spend.usage("m2", "claude-sonnet-5-5", usage({ input: 1_000_000 }));
    const rows = forge.db.query("SELECT message_id, output_tokens, api_cost_usd FROM spend ORDER BY id").all();
    expect(rows).toEqual([
      { message_id: "m1", output_tokens: 500_000, api_cost_usd: expect.closeTo(5.00002, 8) },
      { message_id: "m2", output_tokens: 0, api_cost_usd: 2 },
    ]);
    expect(spend.totalUsd).toBeCloseTo(7.00002, 8);
  });

  test("an unknown model has no API cost but counts at the highest rates", async () => {
    const { forge, spend } = await recorder();
    forge.db.run("INSERT INTO runs (ticket_id, stage, state, started_at) VALUES (?, 'implement', 'running', 'x')", [forge.ticketId]);
    spend.usage("m1", "claude-future-9", usage({ output: 1_000_000 }));
    expect(forge.db.query("SELECT api_cost_usd FROM spend").get()).toEqual({ api_cost_usd: null });
    expect(spend.totalUsd).toBe(HIGHEST_PRICE.output);
    expect(spend.unpriced).toBe(1);
  });

  test("limits readings keep reset times as ISO dates and the raw message", () => {
    const db = openState(tempDir());
    recordLimits(db, null, { status: "allowed", fiveHour: { utilization: 0.5, resetsAt: 1796235600, status: "allowed" }, sevenDay: null, raw: { a: 1 } });
    expect(db.query("SELECT status, five_hour_utilization, five_hour_resets_at, seven_day_utilization, raw FROM limits").get()).toEqual({
      status: "allowed",
      five_hour_utilization: 0.5,
      five_hour_resets_at: new Date(1796235600 * 1000).toISOString(),
      seven_day_utilization: null,
      raw: '{"a":1}',
    });
  });
});

describe("spend and time limits in a run", () => {
  const COMMIT = 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello';
  const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] };

  async function run(agent: FakeAgent, opts: Parameters<typeof makeToyForge>[0] = {}) {
    const forge = await makeToyForge(opts);
    const runner = new FakeRunner([forge.home]);
    const outcome = await runTicket(
      { db: forge.db, home: forge.home, config: forge.config, runner, agent, github: new FakeGitHubClient(), token: undefined },
      forge.ticketId,
    );
    return { forge, runner, outcome };
  }

  test("every usage row carries its project, ticket, run, stage and model", async () => {
    const agent = new FakeAgent({
      script: COMMIT,
      result: SUCCESS,
      usage: [
        { model: "claude-sonnet-5-5", input: 1000, output: 200 },
        { model: "claude-haiku-5-5", input: 50 },
      ],
      limits: [{ status: "allowed", fiveHour: { utilization: 0.2, resetsAt: 1796235600, status: "allowed" }, sevenDay: null, raw: {} }],
    });
    const { forge, outcome } = await run(agent);
    expect(outcome.state).toBe("done");
    const rows = forge.db.query("SELECT project, ticket_id, run_id, stage, model FROM spend ORDER BY id").all();
    expect(rows).toEqual([
      { project: "toy", ticket_id: forge.ticketId, run_id: outcome.runId, stage: "implement", model: "claude-sonnet-5-5" },
      { project: "toy", ticket_id: forge.ticketId, run_id: outcome.runId, stage: "implement", model: "claude-haiku-5-5" },
    ]);
    expect(forge.db.query("SELECT run_id, five_hour_utilization FROM limits").all()).toEqual([{ run_id: outcome.runId, five_hour_utilization: 0.2 }]);
    const spendEvent = ticketEvents(forge.db, forge.ticketId).find((e) => e.kind === "spend");
    expect(spendEvent?.data).toMatchObject({ calls: 2, apiCostUsd: expect.closeTo(0.004005, 9) });
  });

  test("reaching spend_per_run_usd stops the sandbox and the run needs you", async () => {
    // $1 limit; this call costs $2 on Sonnet 5.5.
    const agent = new FakeAgent({ script: `${COMMIT} && sleep 30`, result: SUCCESS, usage: [{ model: "claude-sonnet-5-5", input: 1_000_000 }] });
    const started = Date.now();
    const { forge, runner, outcome } = await run(agent);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(outcome.state).toBe("needs_you");
    expect(outcome.reason).toBe("stopped at the $1 spend limit ($2.00 so far)");
    expect(getRun(forge.db, outcome.runId)?.state).toBe("stopped");
    expect(getTicket(forge.db, forge.ticketId)?.reason).toBe(outcome.reason);
    expect(await runner.list()).toEqual([]);
  }, 15_000);

  test("under the limit the run goes on", async () => {
    const agent = new FakeAgent({ script: COMMIT, result: SUCCESS, usage: [{ model: "claude-sonnet-5-5", input: 100_000 }] });
    expect((await run(agent)).outcome.state).toBe("done");
  });

  test("reaching minutes_per_run stops the sandbox and the run needs you", async () => {
    const { forge, outcome } = await run(new FakeAgent({ script: "sleep 30", result: SUCCESS }), { minutes: 0.005 });
    expect(outcome.reason).toBe("stopped after the 0.005-minute limit");
    expect(getRun(forge.db, outcome.runId)?.state).toBe("stopped");
  }, 15_000);

  test("the agent's own cost report is kept on the run", async () => {
    const { forge, outcome } = await run(new FakeAgent({ script: COMMIT, result: SUCCESS, costUsd: 0.37 }));
    expect(forge.db.query("SELECT reported_cost_usd FROM runs WHERE id = ?").get(outcome.runId)).toEqual({ reported_cost_usd: 0.37 });
  });
});
