import { afterEach, describe, expect, test } from "bun:test";
import { openState, type Db } from "../../src/core/db";
import { startRun } from "../../src/core/runs";
import { planPriceUsd, setPlanPriceUsd } from "../../src/core/settings";
import { addTicket } from "../../src/core/tickets";
import { usageReport } from "../../src/core/usage-report";
import { OWNER_HEADER, startAdminServer, WRITE_HEADER, type AdminServer } from "../../src/server/admin";
import type { LimitsResponse, UsageResponse } from "../../src/server/usage";
import { tempDir } from "../helpers";

const OWNER = "owner@example.com";
const NOW = new Date("2026-12-09T15:30:00.000Z");
const AN_HOUR = 60 * 60 * 1000;

/** Two projects with spend in the hours before NOW (so within today, the week and the month), and a limits reading. */
function seed(db: Db): void {
  for (const [project, cost, stage, model] of [
    ["site", 0.5, "implement", "claude-sonnet"],
    ["site", 1.25, "review", "claude-opus"],
    ["blog", 0.2, "implement", "claude-sonnet"],
    ["blog", null, "implement", "mystery-model"],
  ] as const) {
    const t = addTicket(db, { project, title: `${project} ${stage}` });
    const run = startRun(db, t.id, stage);
    db.run(
      `INSERT INTO spend (at, project, ticket_id, run_id, stage, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, api_cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, 100, 50, 10, 1000, ?)`,
      [new Date(NOW.getTime() - AN_HOUR).toISOString(), project, t.id, run.id, stage, model, cost],
    );
  }
  db.run(
    `INSERT INTO limits (at, status, five_hour_utilization, five_hour_resets_at, seven_day_utilization, seven_day_resets_at, raw)
     VALUES (?, 'allowed', 0.4, ?, 0.1, ?, '{}')`,
    [new Date(NOW.getTime() - AN_HOUR).toISOString(), new Date(NOW.getTime() + AN_HOUR).toISOString(), new Date(NOW.getTime() + 3 * 24 * AN_HOUR).toISOString()],
  );
}

describe("admin API: the Usage screen", () => {
  let server: AdminServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  function start(home: string, db: Db = openState(home)) {
    const s = startAdminServer({ db, home, owners: [OWNER], sandboxes: 1, now: () => NOW }, 0);
    server = s;
    const get = (path: string, headers: Record<string, string> = { [OWNER_HEADER]: OWNER }) => fetch(`${s.url}${path}`, { headers });
    const put = (body: unknown, headers: Record<string, string> = { [OWNER_HEADER]: OWNER, [WRITE_HEADER]: "1", "Content-Type": "application/json" }) =>
      fetch(`${s.url}/api/settings/plan-price`, { method: "PUT", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { db, get, put };
  }

  test("is refused without an owner", async () => {
    const a = start(tempDir());
    expect((await a.get("/api/usage", {})).status).toBe(403);
    expect((await a.get("/api/usage/limits", {})).status).toBe(403);
    expect((await a.get("/api/usage", { [OWNER_HEADER]: "someone@example.com" })).status).toBe(403);
    expect((await a.put({ usd: 20 }, { [WRITE_HEADER]: "1", "Content-Type": "application/json" })).status).toBe(403);
    expect(planPriceUsd(a.db)).toBeNull();
  });

  test("GET /api/usage is usageReport for the period, with the plan price and server time", async () => {
    const a = start(tempDir());
    seed(a.db);
    setPlanPriceUsd(a.db, 100);
    for (const period of ["today", "week", "month"] as const) {
      const r = await a.get(`/api/usage?period=${period}`);
      expect(r.status).toBe(200);
      const body = (await r.json()) as UsageResponse;
      const report = usageReport(a.db, { period }, 100, NOW);
      const { planPriceUsd: plan, weekStartsOn, start, end, now, ...rest } = body;
      expect(rest).toEqual(report);
      expect(plan).toBe(100);
      expect(weekStartsOn).toBe("Monday");
      expect({ start, end }).toEqual(report.range);
      expect(now).toBe(NOW.toISOString());
      expect(body.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    }
    // No period means the month.
    const month = (await (await a.get("/api/usage")).json()) as UsageResponse;
    expect(month.period).toBe("month");
    expect(month.summary).toEqual(usageReport(a.db, { period: "month" }, 100, NOW).summary);
    expect(month.summary.calls).toBe(4);
    expect(month.summary.costUsd).toBeCloseTo(1.95);
    expect(month.summary.unpriced).toBe(1);
  });

  test("the project filter scopes the report, and a project with no spend gets empty results", async () => {
    const a = start(tempDir());
    seed(a.db);
    const site = (await (await a.get("/api/usage?period=week&project=site")).json()) as UsageResponse;
    expect(site.project).toBe("site");
    expect(site).toMatchObject(usageReport(a.db, { period: "week", project: "site" }, null, NOW));
    expect(site.summary.calls).toBe(2);
    expect(site.summary.costUsd).toBeCloseTo(1.75);
    expect(site.byProject.map((b) => b.key)).toEqual(["site"]);
    expect(site.topTickets.every((t) => t.project === "site")).toBe(true);

    const r = await a.get("/api/usage?period=week&project=nothing-here");
    expect(r.status).toBe(200);
    const none = (await r.json()) as UsageResponse;
    expect(none.summary.calls).toBe(0);
    expect(none.summary.costUsd).toBe(0);
    expect(none.byProject).toEqual([]);
    expect(none.byStage).toEqual([]);
    expect(none.topTickets).toEqual([]);
  });

  test("GET /api/usage/limits is the report's gauges and status, with server time", async () => {
    const a = start(tempDir());
    seed(a.db);
    const r = await a.get("/api/usage/limits");
    expect(r.status).toBe(200);
    const body = (await r.json()) as LimitsResponse;
    expect(body).toEqual({ ...usageReport(a.db, { period: "month" }, null, NOW).limits, now: NOW.toISOString() });
    expect(body.gauges.map((g) => [g.window, g.utilization])).toEqual([
      ["five_hour", 0.4],
      ["seven_day", 0.1],
    ]);
  });

  test("a new reading shows up in the next poll of the limits", async () => {
    const a = start(tempDir());
    seed(a.db);
    a.db.run(
      `INSERT INTO limits (at, status, five_hour_utilization, five_hour_resets_at, raw) VALUES (?, 'allowed', 0.65, ?, '{}')`,
      [new Date(NOW.getTime() - 60_000).toISOString(), new Date(NOW.getTime() + AN_HOUR).toISOString()],
    );
    const body = (await (await a.get("/api/usage/limits")).json()) as LimitsResponse;
    expect(body.gauges.map((g) => [g.window, g.utilization])).toEqual([
      ["five_hour", 0.65],
      ["seven_day", 0.1],
    ]);
  });

  test("an unknown period is 400", async () => {
    const a = start(tempDir());
    const r = await a.get("/api/usage?period=year");
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toContain("unknown period");
  });

  test("the plan price write follows the write rules and validates its value", async () => {
    const a = start(tempDir());
    expect((await a.put({ usd: 20 }, { [OWNER_HEADER]: OWNER, "Content-Type": "application/json" })).status).toBe(403);
    expect((await a.put({ usd: 20 }, { [OWNER_HEADER]: OWNER, [WRITE_HEADER]: "1", "Content-Type": "application/json", Origin: "https://evil.example.com" })).status).toBe(403);
    expect(planPriceUsd(a.db)).toBeNull();

    const ok = await a.put({ usd: 20 });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ planPriceUsd: 20 });
    expect(((await (await a.get("/api/usage")).json()) as UsageResponse).planPriceUsd).toBe(20);

    for (const bad of [{ usd: -1 }, { usd: "20" }, { usd: true }, {}, { usd: [] }]) {
      const r = await a.put(bad);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toContain("usd");
    }
    expect((await a.put("{not json")).status).toBe(400);
    expect(planPriceUsd(a.db)).toBe(20);

    expect(await (await a.put({ usd: 0 })).json()).toEqual({ planPriceUsd: 0 });
    expect(await (await a.put({ usd: null })).json()).toEqual({ planPriceUsd: null });
    expect(planPriceUsd(a.db)).toBeNull();
  });

  test("the saved plan price survives a restart", async () => {
    const home = tempDir();
    const first = start(home);
    expect((await first.put({ usd: 200 })).status).toBe(200);
    await server?.stop();
    server = undefined;
    first.db.close();

    const second = start(home);
    const body = (await (await second.get("/api/usage")).json()) as UsageResponse;
    expect(body.planPriceUsd).toBe(200);
    expect(body.breakEven.planUsd).toBe(200);
    second.db.close();
  });
});
