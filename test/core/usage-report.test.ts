process.env.TZ = "America/New_York";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openDb, type Db } from "../../src/core/db";
import {
  breakdown,
  dailySpend,
  latestLimitStatus,
  limitGauges,
  monthToDateCost,
  topTickets,
  usageReport,
  usageTotals,
  type UsageScope,
  type UsageSums,
} from "../../src/core/usage-report";
import { localDays, type Period, periodRange, SEVEN_DAYS_MS } from "../../src/core/usage-time";
import { tempDir } from "../helpers";

// Tuesday 8 December 2026, 15:00 in New York (EST, UTC-5).
// Today starts 2026-12-08T05:00Z, the week (Monday 7th) 2026-12-07T05:00Z, the month 2026-12-01T05:00Z.
const NOW = new Date("2026-12-08T20:00:00.000Z");
const PERIODS: Period[] = ["today", "week", "month"];
const SCOPES: UsageScope[] = [{}, { project: "alpha" }, { project: "beta" }];

const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const MYSTERY = "mystery-model-9";

type Row = [at: string, project: string, ticket: number, stage: string, model: string, cost: number | null, tokens: [number, number, number, number]];

const TICKETS: Array<[number, string, string]> = [
  [1, "alpha", "Add the login page"],
  [2, "alpha", "Fix the cache"],
  [3, "beta", "Write the docs"],
  [4, "beta", "Speed up the build"],
];

const SPEND: Row[] = [
  ["2026-11-30T23:00:00.000Z", "alpha", 1, "implement", OPUS, 1.5, [100, 50, 10, 1000]], // last month
  ["2026-12-01T04:59:59.999Z", "beta", 3, "implement", SONNET, 0.25, [10, 5, 0, 0]], // Nov 30 local: just before the month
  ["2026-12-01T05:00:00.000Z", "alpha", 1, "review", OPUS, 2.0, [200, 80, 0, 500]], // month start
  ["2026-12-03T12:00:00.000Z", "beta", 4, "implement", OPUS, 3.25, [300, 90, 40, 0]],
  ["2026-12-07T04:59:00.000Z", "alpha", 2, "implement", SONNET, 0.75, [70, 20, 0, 0]], // Dec 6 local (UTC says Dec 7): before the week
  ["2026-12-07T05:00:00.000Z", "beta", 3, "review", SONNET, 0.5, [50, 25, 5, 5]], // week start
  ["2026-12-07T18:00:00.000Z", "alpha", 2, "implement", OPUS, 4.0, [400, 100, 0, 2000]],
  ["2026-12-08T04:59:59.000Z", "alpha", 1, "implement", OPUS, 1.0, [11, 12, 13, 14]], // Dec 7 local: before today
  ["2026-12-08T05:00:00.000Z", "beta", 4, "review", OPUS, 0.125, [1, 2, 3, 4]], // today start
  ["2026-12-08T19:00:00.000Z", "alpha", 2, "implement", MYSTERY, null, [500, 600, 0, 0]], // unpriced
  ["2026-12-08T19:30:00.000Z", "alpha", 1, "implement", SONNET, 0.375, [5, 6, 7, 8]],
  ["2026-12-09T04:59:00.000Z", "beta", 3, "implement", SONNET, 0.0625, [9, 9, 9, 9]], // Dec 8 local, late
  ["2026-12-09T05:00:00.000Z", "beta", 4, "implement", OPUS, 0.875, [20, 20, 20, 20]], // Dec 9 local: this week, not today
  ["2027-01-01T05:00:00.000Z", "alpha", 1, "implement", OPUS, 9.0, [1, 1, 1, 1]], // next month
];

function seed(db: Db): void {
  for (const [id, project, title] of TICKETS) {
    db.run("INSERT INTO tickets (id, project, title, state, created_at, updated_at) VALUES (?, ?, ?, 'done', ?, ?)", [
      id,
      project,
      title,
      "2026-11-01T00:00:00.000Z",
      "2026-11-01T00:00:00.000Z",
    ]);
    db.run("INSERT INTO runs (id, ticket_id, stage, state, started_at) VALUES (?, ?, 'implement', 'succeeded', ?)", [id, id, "2026-11-01T00:00:00.000Z"]);
  }
  SPEND.forEach(([at, project, ticket, stage, model, cost, [i, o, w, r]], n) => {
    db.run(
      `INSERT INTO spend (at, project, ticket_id, run_id, stage, model, message_id, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, api_cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [at, project, ticket, ticket, stage, model, `msg_${n}`, i, o, w, r, cost],
    );
  });
  const limit = (at: string, status: string | null, fh: number | null, fhr: string | null, sd: number | null, sdr: string | null) =>
    db.run(
      `INSERT INTO limits (at, run_id, status, five_hour_utilization, five_hour_resets_at, seven_day_utilization, seven_day_resets_at, raw)
       VALUES (?, NULL, ?, ?, ?, ?, ?, '{}')`,
      [at, status, fh, fhr, sd, sdr],
    );
  // Both windows; the 7-day reset has since passed.
  limit("2026-11-28T10:00:00.000Z", "allowed", 0.4, "2026-11-28T12:00:00.000Z", 0.55, "2026-12-01T00:00:00.000Z");
  // Only the 5-hour window, still current.
  limit("2026-12-08T18:00:00.000Z", "allowed_warning", 0.82, "2026-12-08T21:30:00.000Z", null, null);
  // The latest reading has no windows (as on an API key).
  limit("2026-12-08T19:45:00.000Z", "allowed", null, null, null, null);
}

let db: Db;
let empty: Db;

beforeAll(() => {
  db = openDb(join(tempDir(), "state.db"));
  seed(db);
  empty = openDb(join(tempDir(), "state.db"));
});

afterAll(() => {
  db.close();
  empty.close();
});

const range = (p: Period) => {
  const r = periodRange(p, NOW);
  return [r.start.toISOString(), r.end.toISOString()] as const;
};

/** The same sums, worked out directly in SQL. */
function direct(start: string, end: string, scope: UsageScope): UsageSums {
  const r = db
    .query<Omit<UsageSums, "tokens">, [string, string, string | null]>(
      `SELECT COALESCE(SUM(api_cost_usd), 0) AS costUsd, COUNT(*) AS calls,
         COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output,
         COALESCE(SUM(cache_write_tokens), 0) AS cacheWrite, COALESCE(SUM(cache_read_tokens), 0) AS cacheRead,
         COALESCE(SUM(api_cost_usd IS NULL), 0) AS unpriced
       FROM spend WHERE at >= ? AND at < ? AND (?3 IS NULL OR project = ?3)`,
    )
    .get(start, end, scope.project ?? null)!;
  return { ...r, tokens: r.input + r.output + r.cacheWrite + r.cacheRead };
}

function expectSums(actual: UsageSums, expected: UsageSums): void {
  const pick = ({ calls, input, output, cacheWrite, cacheRead, tokens, unpriced }: UsageSums) => ({ calls, input, output, cacheWrite, cacheRead, tokens, unpriced });
  expect(actual.costUsd).toBeCloseTo(expected.costUsd, 9);
  expect(pick(actual)).toEqual(pick(expected));
}

const label = (s: UsageScope) => s.project ?? "machine";

describe("usageTotals", () => {
  test("every period, for the machine and each project, equals a direct SUM over [start, end)", () => {
    const t = usageTotals(db, NOW);
    for (const p of PERIODS) {
      const [start, end] = range(p);
      expectSums(t.machine[p], direct(start, end, {}));
      for (const project of ["alpha", "beta"]) {
        const entry = t.projects.find((x) => x.project === project);
        expect(entry).toBeDefined();
        expectSums(entry![p], direct(start, end, { project }));
      }
    }
    expect(t.projects.map((x) => x.project).sort()).toEqual(["alpha", "beta"]);
  });

  test("local boundaries: rows just before midnight, the week start and the month start fall on the right side", () => {
    const t = usageTotals(db, NOW);
    // Today: 05:00Z (0.125), 19:00Z unpriced, 19:30Z (0.375), next day 04:59Z (0.0625).
    expect(t.machine.today.calls).toBe(4);
    expect(t.machine.today.costUsd).toBeCloseTo(0.5625, 9);
    expect(t.machine.today.unpriced).toBe(1);
    // Week: from the 05:00Z row on the 7th through the 9th local.
    expect(t.machine.week.calls).toBe(8);
    expect(t.machine.week.costUsd).toBeCloseTo(0.5 + 4 + 1 + 0.125 + 0.375 + 0.0625 + 0.875, 9);
    // Month: from the 05:00Z row on the 1st; not last month's or January's.
    expect(t.machine.month.calls).toBe(11);
    expect(t.machine.month.costUsd).toBeCloseTo(2 + 3.25 + 0.75 + 0.5 + 4 + 1 + 0.125 + 0.375 + 0.0625 + 0.875, 9);
    expect(t.machine.month.unpriced).toBe(1);
  });
});

describe("dailySpend", () => {
  for (const p of PERIODS) {
    for (const scope of SCOPES) {
      test(`${p}, ${label(scope)}: one entry per local day, each equal to a direct SUM`, () => {
        const r = periodRange(p, NOW);
        const days = localDays(r.start, r.end);
        const daily = dailySpend(db, p, scope, NOW);
        expect(daily.map((d) => d.day)).toEqual(days.map((d) => d.day));
        for (const [i, d] of daily.entries()) {
          expect(d.start).toBe(days[i]!.start);
          expect(d.end).toBe(days[i]!.end);
          expectSums(d, direct(d.start, d.end, scope));
        }
        const total = daily.reduce((s, d) => s + d.costUsd, 0);
        expect(total).toBeCloseTo(direct(r.start.toISOString(), r.end.toISOString(), scope).costUsd, 9);
      });
    }
  }

  test("buckets by local day, not UTC day, and keeps empty days at 0", () => {
    const month = dailySpend(db, "month", {}, NOW);
    expect(month).toHaveLength(31);
    const day = (d: string) => month.find((x) => x.day === d)!;
    expect(day("2026-12-01").costUsd).toBeCloseTo(2, 9);
    expect(day("2026-12-02")).toMatchObject({ costUsd: 0, calls: 0, tokens: 0, unpriced: 0 });
    expect(day("2026-12-06").costUsd).toBeCloseTo(0.75, 9);
    expect(day("2026-12-07").costUsd).toBeCloseTo(0.5 + 4 + 1, 9);
    expect(day("2026-12-08")).toMatchObject({ calls: 4, unpriced: 1 });
    expect(dailySpend(db, "week", {}, NOW).map((d) => d.day)).toEqual([
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
      "2026-12-11",
      "2026-12-12",
      "2026-12-13",
    ]);
  });
});

describe("breakdown", () => {
  const COLUMNS = { project: "project", stage: "stage", model: "model" } as const;
  for (const p of PERIODS) {
    for (const scope of SCOPES) {
      for (const by of ["project", "stage", "model"] as const) {
        test(`${p}, ${label(scope)}, by ${by}: matches a direct GROUP BY, highest cost first`, () => {
          const [start, end] = range(p);
          const keys = db
            .query<{ k: string }, [string, string, string | null]>(
              `SELECT DISTINCT ${COLUMNS[by]} AS k FROM spend WHERE at >= ? AND at < ? AND (?3 IS NULL OR project = ?3)`,
            )
            .all(start, end, scope.project ?? null)
            .map((r) => r.k);
          const rows = breakdown(db, p, scope, NOW, by);
          expect(rows.map((r) => r.key).sort()).toEqual(keys.sort());
          for (const r of rows) {
            const exp = db
              .query<{ c: number; n: number; u: number }, [string, string, string | null, string]>(
                `SELECT COALESCE(SUM(api_cost_usd), 0) AS c, COUNT(*) AS n, COALESCE(SUM(api_cost_usd IS NULL), 0) AS u
                 FROM spend WHERE at >= ? AND at < ? AND (?3 IS NULL OR project = ?3) AND ${COLUMNS[by]} = ?4`,
              )
              .get(start, end, scope.project ?? null, r.key)!;
            expect(r.costUsd).toBeCloseTo(exp.c, 9);
            expect(r.calls).toBe(exp.n);
            expect(r.unpriced).toBe(exp.u);
          }
          for (let i = 1; i < rows.length; i++) expect(rows[i - 1]!.costUsd).toBeGreaterThanOrEqual(rows[i]!.costUsd);
        });
      }
    }
  }

  test("the unpriced model shows with 0 cost and its call counted", () => {
    const models = breakdown(db, "today", {}, NOW, "model");
    expect(models.find((m) => m.key === MYSTERY)).toMatchObject({ costUsd: 0, calls: 1, unpriced: 1, input: 500, output: 600 });
    expect(models.at(-1)?.key).toBe(MYSTERY);
  });
});

describe("topTickets", () => {
  for (const p of PERIODS) {
    for (const scope of SCOPES) {
      test(`${p}, ${label(scope)}: matches a direct SELECT, highest first, with titles`, () => {
        const [start, end] = range(p);
        const exp = db
          .query<{ ticketId: number; title: string; project: string; costUsd: number }, [string, string, string | null]>(
            `SELECT s.ticket_id AS ticketId, t.title AS title, s.project AS project, SUM(COALESCE(s.api_cost_usd, 0)) AS costUsd
             FROM spend s JOIN tickets t ON t.id = s.ticket_id
             WHERE s.at >= ? AND s.at < ? AND (?3 IS NULL OR s.project = ?3)
             GROUP BY s.ticket_id ORDER BY costUsd DESC, s.ticket_id`,
          )
          .all(start, end, scope.project ?? null);
        const got = topTickets(db, p, scope, NOW);
        expect(got.map(({ ticketId, title, project }) => ({ ticketId, title, project }))).toEqual(
          exp.map(({ ticketId, title, project }) => ({ ticketId, title, project })),
        );
        for (const [i, t] of got.entries()) expect(t.costUsd).toBeCloseTo(exp[i]!.costUsd, 9);
      });
    }
  }

  test("n limits the list", () => {
    const got = topTickets(db, "month", {}, NOW, 2);
    expect(got.map((t) => t.ticketId)).toEqual([2, 4]);
    expect(got[0]).toMatchObject({ title: "Fix the cache", project: "alpha", unpriced: 1 });
    expect(got[0]!.costUsd).toBeCloseTo(4.75, 9);
  });
});

describe("limitGauges", () => {
  test("each window comes from the latest reading that has it", () => {
    const g = limitGauges(db, NOW);
    expect(g.map((x) => x.window)).toEqual(["five_hour", "seven_day"]);
    for (const gauge of g) {
      const exp = db
        .query<{ at: string; u: number; r: string }, []>(
          `SELECT at, ${gauge.window}_utilization AS u, ${gauge.window}_resets_at AS r FROM limits
           WHERE ${gauge.window}_utilization IS NOT NULL ORDER BY at DESC, id DESC LIMIT 1`,
        )
        .get()!;
      expect(gauge.readingAt).toBe(exp.at);
      expect(gauge.readingUtilization).toBe(exp.u);
      expect(gauge.utilization).toBe(gauge.resetSinceReading ? 0 : exp.u);
      expect(gauge.percent).toBeCloseTo(gauge.utilization * 100, 9);
      expect(gauge.resetsAt).toBe(exp.r);
    }
  });

  test("a current window counts down; a passed one rolls over to a new, empty window", () => {
    const [fh, sd] = limitGauges(db, NOW);
    expect(fh).toMatchObject({
      label: "5-hour",
      utilization: 0.82,
      readingUtilization: 0.82,
      resetSinceReading: false,
      countdown: { nextReset: "2026-12-08T21:30:00.000Z", msLeft: 90 * 60_000, rolledOver: false },
    });
    expect(sd).toMatchObject({ label: "7-day", utilization: 0, percent: 0, readingUtilization: 0.55, resetSinceReading: true });
    expect(sd!.countdown).toEqual({
      nextReset: new Date(Date.parse("2026-12-01T00:00:00.000Z") + SEVEN_DAYS_MS * 2).toISOString(),
      msLeft: Date.parse("2026-12-15T00:00:00.000Z") - NOW.getTime(),
      rolledOver: true,
    });
  });

  test("the latest status comes from the latest reading, windows or not", () => {
    expect(latestLimitStatus(db, NOW)).toEqual({ status: "allowed", at: "2026-12-08T19:45:00.000Z" });
  });

  test("readings without windows give no gauges", () => {
    const d = openDb(join(tempDir(), "state.db"));
    d.run("INSERT INTO limits (at, status, raw) VALUES (?, 'allowed', '{}')", ["2026-12-08T10:00:00.000Z"]);
    expect(limitGauges(d, NOW)).toEqual([]);
    expect(latestLimitStatus(d, NOW)).toEqual({ status: "allowed", at: "2026-12-08T10:00:00.000Z" });
    d.close();
  });
});

describe("monthToDateCost and break-even", () => {
  for (const scope of SCOPES) {
    test(`${label(scope)}: one day per local day through today, summing to a direct SUM`, () => {
      const m = monthToDateCost(db, scope, NOW);
      expect(m.start).toBe("2026-12-01T05:00:00.000Z");
      expect(m.end).toBe("2026-12-09T05:00:00.000Z");
      expect(m.daily.map((d) => d.day)).toEqual(Array.from({ length: 8 }, (_, i) => `2026-12-0${i + 1}`));
      expect(m.totalUsd).toBeCloseTo(direct(m.start, m.end, scope).costUsd, 9);
    });
  }

  test("the report's break-even uses month-to-date spend and the plan price", () => {
    const r = usageReport(db, { period: "week" }, 10, NOW);
    const total = direct("2026-12-01T05:00:00.000Z", "2026-12-09T05:00:00.000Z", {}).costUsd; // 12.3125
    expect(r.breakEven.planUsd).toBe(10);
    expect(r.breakEven.percent).toBeCloseTo((total / 10) * 100, 9);
    expect(r.breakEven.reachedOn).toBe("2026-12-07");
    expect(r.breakEven.cumulative.at(-1)!.usd).toBeCloseTo(total, 9);
    expect(usageReport(db, { period: "week" }, null, NOW).breakEven).toMatchObject({ planUsd: null, percent: null, reachedOn: null });
  });
});

describe("usageReport", () => {
  test("puts everything together for the period and project, and survives JSON", () => {
    const r = usageReport(db, { period: "month", project: "alpha" }, 20, NOW);
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
    expect(r).toMatchObject({ period: "month", project: "alpha", timeZone: "America/New_York", generatedAt: NOW.toISOString() });
    const [start, end] = range("month");
    expect(r.range).toEqual({ start, end });
    expectSums(r.summary, direct(start, end, { project: "alpha" }));
    expect(r.daily).toEqual(dailySpend(db, "month", { project: "alpha" }, NOW));
    expect(r.byProject.map((x) => x.key)).toEqual(["alpha"]);
    expect(r.byStage).toEqual(breakdown(db, "month", { project: "alpha" }, NOW, "stage"));
    expect(r.byModel).toEqual(breakdown(db, "month", { project: "alpha" }, NOW, "model"));
    expect(r.topTickets).toEqual(topTickets(db, "month", { project: "alpha" }, NOW));
    expect(r.totals).toEqual(usageTotals(db, NOW));
    expect(r.limits.gauges).toEqual(limitGauges(db, NOW));
    expect(r.limits.status?.status).toBe("allowed");
  });
});

describe("an empty database", () => {
  test("zeros and empty lists, no throws", () => {
    const zero = { costUsd: 0, calls: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, tokens: 0, unpriced: 0 };
    const t = usageTotals(empty, NOW);
    expect(t).toEqual({ machine: { today: zero, week: zero, month: zero }, projects: [] });
    for (const p of PERIODS) {
      const daily = dailySpend(empty, p, {}, NOW);
      expect(daily.length).toBeGreaterThan(0);
      for (const d of daily) expect(d).toMatchObject(zero);
      for (const by of ["project", "stage", "model"] as const) expect(breakdown(empty, p, {}, NOW, by)).toEqual([]);
      expect(topTickets(empty, p, {}, NOW)).toEqual([]);
    }
    expect(limitGauges(empty, NOW)).toEqual([]);
    expect(latestLimitStatus(empty, NOW)).toBeNull();
    expect(monthToDateCost(empty, {}, NOW).totalUsd).toBe(0);
    const r = usageReport(empty, { period: "today" }, 100, NOW);
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
    expect(r.summary).toEqual(zero);
    expect(r.breakEven).toMatchObject({ percent: 0, reachedOn: null });
    expect(r.limits).toEqual({ status: null, gauges: [] });
  });
});
