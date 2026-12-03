import { describe, expect, test } from "bun:test";
import { main } from "../../src/cli";
import { usageReport } from "../../src/commands/usage";
import { recordLimits } from "../../src/core/usage";
import { makeToyForge } from "../fixtures";
import { capture } from "../helpers";

interface Row {
  at: string;
  project: string;
  model: string;
  input: number;
  output: number;
  cw: number;
  cr: number;
  cost: number | null;
}

const ROWS: Row[] = [
  { at: "2026-12-01T10:00:00.000Z", project: "toy", model: "claude-sonnet-5-5", input: 1000, output: 100, cw: 500, cr: 2000, cost: 0.25 },
  { at: "2026-12-01T11:00:00.000Z", project: "toy", model: "claude-sonnet-5-5", input: 10, output: 20, cw: 0, cr: 3000, cost: 0.5 },
  { at: "2026-12-02T09:00:00.000Z", project: "site", model: "claude-opus-5-5", input: 7, output: 8, cw: 9, cr: 10, cost: 1.25 },
  { at: "2026-12-03T09:00:00.000Z", project: "toy", model: "claude-future-9", input: 1, output: 1, cw: 0, cr: 0, cost: null },
];

async function withSpend() {
  const forge = await makeToyForge();
  forge.db.run("INSERT INTO runs (ticket_id, stage, state, started_at) VALUES (?, 'implement', 'running', 'x')", [forge.ticketId]);
  for (const r of ROWS) {
    forge.db.run(
      `INSERT INTO spend (at, project, ticket_id, run_id, stage, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, api_cost_usd)
       VALUES (?, ?, ?, 1, 'implement', ?, ?, ?, ?, ?, ?)`,
      [r.at, r.project, forge.ticketId, r.model, r.input, r.output, r.cw, r.cr, r.cost],
    );
  }
  return forge;
}

const sum = (rows: Row[]) => ({
  calls: rows.length,
  input: rows.reduce((n, r) => n + r.input, 0),
  output: rows.reduce((n, r) => n + r.output, 0),
  cacheWrite: rows.reduce((n, r) => n + r.cw, 0),
  cacheRead: rows.reduce((n, r) => n + r.cr, 0),
  costUsd: rows.reduce((n, r) => n + (r.cost ?? 0), 0),
  unpriced: rows.filter((r) => r.cost === null).length,
});

describe("usageReport", () => {
  test("totals match the rows, overall, per project and per day", async () => {
    const forge = await withSpend();
    const r = usageReport(forge.db);
    expect(r.total).toEqual(sum(ROWS));
    expect(r.byProject).toEqual([
      { project: "site", ...sum(ROWS.filter((x) => x.project === "site")) },
      { project: "toy", ...sum(ROWS.filter((x) => x.project === "toy")) },
    ]);
    expect(r.byDay.map((d) => d.day)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
    expect(r.byDay[0]).toEqual({ day: "2026-12-01", ...sum(ROWS.slice(0, 2)) });
  });

  test("filters by project and start date", async () => {
    const forge = await withSpend();
    expect(usageReport(forge.db, { project: "toy" }).total).toEqual(sum(ROWS.filter((x) => x.project === "toy")));
    expect(usageReport(forge.db, { since: "2026-12-02" }).total).toEqual(sum(ROWS.slice(2)));
    expect(usageReport(forge.db, { project: "nobody" }).total).toEqual(sum([]));
  });
});

describe("forge usage", () => {
  test("prints the totals, per project, per day, and the latest limits", async () => {
    const forge = await withSpend();
    recordLimits(
      forge.db,
      null,
      { status: "allowed", fiveHour: { utilization: 0.06, resetsAt: 1796235600, status: "allowed" }, sevenDay: { utilization: 0.12, resetsAt: null, status: null }, raw: {} },
      new Date("2026-12-03T10:00:00.000Z"),
    );
    const io = capture();
    expect(await main(["usage"], io, { FORGE_HOME: forge.home })).toBe(0);
    const out = io.stdout.join("\n");
    expect(out).toContain("all projects, all time");
    expect(out).toMatch(/total\s+4\s+1,018\s+129\s+509\s+5,010\s+\$2\.00/);
    expect(out).toContain("(1 calls used a model with no price; they aren't in the cost)");
    expect(out).toMatch(/site\s+1\s+7\s+8\s+9\s+10\s+\$1\.25/);
    expect(out).toMatch(/2026-12-01\s+2\s+1,010\s+120\s+500\s+5,000\s+\$0\.75/);
    expect(out).toContain(`Account limits at 2026-12-03T10:00:00.000Z: allowed; 5-hour 6% (resets ${new Date(1796235600 * 1000).toISOString()}), 7-day 12%`);
  });

  test("--project and --since narrow it", async () => {
    const forge = await withSpend();
    const io = capture();
    expect(await main(["usage", "--project", "toy", "--since", "2026-12-02"], io, { FORGE_HOME: forge.home })).toBe(0);
    expect(io.stdout.join("\n")).toMatch(/total\s+1\s+1\s+1\s+0\s+0\s+\$0\.00/);
  });

  test("an empty table is fine", async () => {
    const forge = await makeToyForge();
    const io = capture();
    expect(await main(["usage"], io, { FORGE_HOME: forge.home })).toBe(0);
    expect(io.stdout.join("\n")).toMatch(/total\s+0\s+0\s+0\s+0\s+0\s+\$0\.00/);
  });

  test("a bad --since is a usage error", async () => {
    const forge = await makeToyForge();
    const io = capture();
    expect(await main(["usage", "--since", "yesterday"], io, { FORGE_HOME: forge.home })).toBe(1);
    expect(io.stderr.join("\n")).toContain("--since must be a date");
  });
});
