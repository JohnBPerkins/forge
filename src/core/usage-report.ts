/**
 * Every query the Usage screen needs, so the screen never runs SQL itself.
 * Reads only `spend`, `limits` and `tickets` (for titles).
 *
 * Costs are API-equivalent USD (`spend.api_cost_usd`, worked out by pricing.ts
 * when the call was recorded). Calls on a model the price table doesn't know
 * have no cost; they are counted as `unpriced` and left out of the USD sums.
 *
 * Periods and days are local to the machine, from src/core/usage-time.ts; each
 * range is [start, end) compared against the UTC ISO `at` column.
 */
import type { Db } from "./db";
import {
  breakEven,
  FIVE_HOURS_MS,
  localDays,
  localTimeZone,
  type Period,
  periodRange,
  resetCountdown,
  SEVEN_DAYS_MS,
} from "./usage-time";

export interface UsageScope {
  project?: string;
}

export interface UsageSums {
  /** API-equivalent USD of the calls that have a price. */
  costUsd: number;
  calls: number;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  /** input + output + cacheWrite + cacheRead. */
  tokens: number;
  /** Calls on a model the price table doesn't know; not in costUsd. */
  unpriced: number;
}

export interface PeriodTotals {
  today: UsageSums;
  week: UsageSums;
  month: UsageSums;
}

export interface UsageTotals {
  machine: PeriodTotals;
  /** Every project that has any spend, highest month cost first. */
  projects: Array<{ project: string } & PeriodTotals>;
}

export interface DailyEntry extends UsageSums {
  day: string;
  start: string;
  end: string;
}

export type BreakdownBy = "project" | "stage" | "model";

export interface BreakdownEntry extends UsageSums {
  key: string;
}

export interface TopTicket {
  ticketId: number;
  title: string | null;
  project: string;
  costUsd: number;
  calls: number;
  unpriced: number;
}

export type LimitWindow = "five_hour" | "seven_day";

export interface LimitGauge {
  window: LimitWindow;
  label: string;
  /**
   * Used now against a limit of 1.0: the reading's, or 0 when the window has
   * reset since the reading (a new window starts empty).
   */
  utilization: number;
  percent: number;
  /** What the latest reading said, before any reset. */
  readingUtilization: number;
  readingAt: string;
  resetsAt: string | null;
  countdown: { nextReset: string; msLeft: number; rolledOver: boolean } | null;
  /**
   * The window has reset since the reading, so `utilization` is the new
   * window's 0, not the reading's figure. The gauge never expires: it rolls
   * forward to each next reset until a new reading comes in.
   */
  resetSinceReading: boolean;
}

export interface LimitStatus {
  status: string | null;
  at: string;
}

export interface MonthToDate {
  start: string;
  /** End of today (local), exclusive. */
  end: string;
  totalUsd: number;
  daily: Array<{ day: string; usd: number }>;
}

export interface UsageReport {
  generatedAt: string;
  timeZone: string;
  period: Period;
  project: string | null;
  range: { start: string; end: string };
  totals: UsageTotals;
  /** Sums for the chosen period and scope. */
  summary: UsageSums;
  daily: DailyEntry[];
  byProject: BreakdownEntry[];
  byStage: BreakdownEntry[];
  byModel: BreakdownEntry[];
  topTickets: TopTicket[];
  limits: { status: LimitStatus | null; gauges: LimitGauge[] };
  breakEven: {
    planUsd: number | null;
    monthToDate: MonthToDate;
    cumulative: Array<{ day: string; usd: number }>;
    percent: number | null;
    reachedOn: string | null;
  };
}

const SUMS = `COALESCE(SUM(s.api_cost_usd), 0) AS costUsd, COUNT(s.id) AS calls,
  COALESCE(SUM(s.input_tokens), 0) AS input, COALESCE(SUM(s.output_tokens), 0) AS output,
  COALESCE(SUM(s.cache_write_tokens), 0) AS cacheWrite, COALESCE(SUM(s.cache_read_tokens), 0) AS cacheRead,
  COALESCE(SUM(CASE WHEN s.id IS NOT NULL AND s.api_cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unpriced`;

type RawSums = Omit<UsageSums, "tokens">;

const withTokens = <T extends RawSums>(r: T): T & { tokens: number } => ({
  ...r,
  tokens: r.input + r.output + r.cacheWrite + r.cacheRead,
});

const ZERO: UsageSums = { costUsd: 0, calls: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, tokens: 0, unpriced: 0 };

const isoRange = (r: { start: Date; end: Date }) => ({ start: r.start.toISOString(), end: r.end.toISOString() });

const byCost = <T extends { costUsd: number }>(key: (x: T) => string | number) => (a: T, b: T) =>
  b.costUsd - a.costUsd || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

/** Sums over [start, end), for the machine or one project. */
export function sumsBetween(db: Db, start: string, end: string, scope: UsageScope = {}): UsageSums {
  const r = db
    .query<RawSums, [string, string, string | null]>(
      `SELECT ${SUMS} FROM spend s WHERE s.at >= ?1 AND s.at < ?2 AND (?3 IS NULL OR s.project = ?3)`,
    )
    .get(start, end, scope.project ?? null);
  return r === null ? { ...ZERO } : withTokens(r);
}

export function periodSums(db: Db, period: Period, scope: UsageScope, now: Date): UsageSums {
  const { start, end } = isoRange(periodRange(period, now));
  return sumsBetween(db, start, end, scope);
}

/** Today, this week and this month, for the machine and every project with spend. */
export function usageTotals(db: Db, now: Date): UsageTotals {
  const all = (scope: UsageScope): PeriodTotals => ({
    today: periodSums(db, "today", scope, now),
    week: periodSums(db, "week", scope, now),
    month: periodSums(db, "month", scope, now),
  });
  const names = db.query<{ project: string }, []>("SELECT DISTINCT project FROM spend").all().map((r) => r.project);
  const projects = names.map((project) => ({ project, ...all({ project }) }));
  projects.sort((a, b) => b.month.costUsd - a.month.costUsd || (a.project < b.project ? -1 : a.project > b.project ? 1 : 0));
  return { machine: all({}), projects };
}

/** Sums per local day over [start, end), one entry for every day including empty ones. */
export function dailyBetween(db: Db, start: Date, end: Date, scope: UsageScope = {}): DailyEntry[] {
  const days = localDays(start, end);
  if (days.length === 0) return [];
  const rows = db
    .query<RawSums & { day: string; start: string; end: string }, [string, string | null]>(
      `WITH b AS (
         SELECT json_extract(value, '$.day') AS day, json_extract(value, '$.start') AS start, json_extract(value, '$.end') AS end
         FROM json_each(?1)
       )
       SELECT b.day AS day, b.start AS start, b.end AS end, ${SUMS}
       FROM b LEFT JOIN spend s ON s.at >= b.start AND s.at < b.end AND (?2 IS NULL OR s.project = ?2)
       GROUP BY b.day, b.start, b.end
       ORDER BY b.start`,
    )
    .all(JSON.stringify(days), scope.project ?? null);
  return rows.map(withTokens);
}

/** One entry per local day in the period, including days with no spend. */
export function dailySpend(db: Db, period: Period, scope: UsageScope, now: Date): DailyEntry[] {
  const { start, end } = periodRange(period, now);
  return dailyBetween(db, start, end, scope);
}

const BREAKDOWN_COLUMN: Record<BreakdownBy, string> = { project: "s.project", stage: "s.stage", model: "s.model" };

/** Sums grouped by project, stage or model, highest cost first. */
export function breakdown(db: Db, period: Period, scope: UsageScope, now: Date, by: BreakdownBy): BreakdownEntry[] {
  const col = BREAKDOWN_COLUMN[by];
  if (col === undefined) throw new Error(`unknown breakdown: ${String(by)}`);
  const { start, end } = isoRange(periodRange(period, now));
  const rows = db
    .query<RawSums & { key: string }, [string, string, string | null]>(
      `SELECT ${col} AS key, ${SUMS} FROM spend s
       WHERE s.at >= ?1 AND s.at < ?2 AND (?3 IS NULL OR s.project = ?3)
       GROUP BY ${col}`,
    )
    .all(start, end, scope.project ?? null)
    .map(withTokens);
  return rows.sort(byCost((x) => x.key));
}

/** The tickets that cost the most in the period, highest first. */
export function topTickets(db: Db, period: Period, scope: UsageScope, now: Date, n = 10): TopTicket[] {
  if (!(n > 0)) return [];
  const { start, end } = isoRange(periodRange(period, now));
  return db
    .query<TopTicket, [string, string, string | null, number]>(
      `SELECT s.ticket_id AS ticketId, t.title AS title, s.project AS project,
         COALESCE(SUM(s.api_cost_usd), 0) AS costUsd, COUNT(*) AS calls,
         COALESCE(SUM(s.api_cost_usd IS NULL), 0) AS unpriced
       FROM spend s LEFT JOIN tickets t ON t.id = s.ticket_id
       WHERE s.at >= ?1 AND s.at < ?2 AND (?3 IS NULL OR s.project = ?3)
       GROUP BY s.ticket_id, s.project
       ORDER BY costUsd DESC, s.ticket_id ASC
       LIMIT ?4`,
    )
    .all(start, end, scope.project ?? null, Math.floor(n));
}

const WINDOWS: Array<{ window: LimitWindow; label: string; ms: number }> = [
  { window: "five_hour", label: "5-hour", ms: FIVE_HOURS_MS },
  { window: "seven_day", label: "7-day", ms: SEVEN_DAYS_MS },
];

/**
 * One gauge per limit window, each from the latest reading (at or before
 * `now`) that has that window. [] when there are no readings with windows, as
 * on an API key. A window that has reset since its reading shows the new
 * window's 0% and counts down to the next reset, rather than going stale.
 */
export function limitGauges(db: Db, now: Date): LimitGauge[] {
  const nowIso = now.toISOString();
  const gauges: LimitGauge[] = [];
  for (const w of WINDOWS) {
    const row = db
      .query<{ at: string; u: number; resetsAt: string | null }, [string]>(
        `SELECT at, ${w.window}_utilization AS u, ${w.window}_resets_at AS resetsAt FROM limits
         WHERE ${w.window}_utilization IS NOT NULL AND at <= ?1
         ORDER BY at DESC, id DESC LIMIT 1`,
      )
      .get(nowIso);
    if (row === null) continue;
    const countdown = resetCountdown(row.resetsAt, w.ms, now);
    const reset = countdown?.rolledOver ?? false;
    const u = reset ? 0 : row.u;
    gauges.push({
      window: w.window,
      label: w.label,
      utilization: u,
      percent: u * 100,
      readingUtilization: row.u,
      readingAt: row.at,
      resetsAt: row.resetsAt,
      countdown,
      resetSinceReading: reset,
    });
  }
  return gauges;
}

/** The status of the latest limits reading at or before `now`, or null with none. */
export function latestLimitStatus(db: Db, now: Date): LimitStatus | null {
  return db
    .query<LimitStatus, [string]>("SELECT status, at FROM limits WHERE at <= ?1 ORDER BY at DESC, id DESC LIMIT 1")
    .get(now.toISOString());
}

/** Spend per local day from the 1st of this month through today, for break-even. */
export function monthToDateCost(db: Db, scope: UsageScope, now: Date): MonthToDate {
  const start = periodRange("month", now).start;
  const end = periodRange("today", now).end;
  const daily = dailyBetween(db, start, end, scope).map((d) => ({ day: d.day, usd: d.costUsd }));
  const totalUsd = daily.reduce((sum, d) => sum + d.usd, 0);
  return { start: start.toISOString(), end: end.toISOString(), totalUsd, daily };
}

/** Everything the Usage screen shows, as one JSON-safe object. */
export function usageReport(db: Db, opts: { period: Period; project?: string }, planUsd: number | null, now: Date): UsageReport {
  const scope: UsageScope = opts.project !== undefined ? { project: opts.project } : {};
  const plan = planUsd !== null && Number.isFinite(planUsd) ? planUsd : null;
  const mtd = monthToDateCost(db, scope, now);
  const be = breakEven(plan, mtd.daily);
  return {
    generatedAt: now.toISOString(),
    timeZone: localTimeZone(),
    period: opts.period,
    project: opts.project ?? null,
    range: isoRange(periodRange(opts.period, now)),
    totals: usageTotals(db, now),
    summary: periodSums(db, opts.period, scope, now),
    daily: dailySpend(db, opts.period, scope, now),
    byProject: breakdown(db, opts.period, scope, now, "project"),
    byStage: breakdown(db, opts.period, scope, now, "stage"),
    byModel: breakdown(db, opts.period, scope, now, "model"),
    topTickets: topTickets(db, opts.period, scope, now),
    limits: { status: latestLimitStatus(db, now), gauges: limitGauges(db, now) },
    breakEven: { planUsd: plan, monthToDate: mtd, ...be },
  };
}
