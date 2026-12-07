/**
 * The Usage screen's routes: the report for a period, and the owner's plan
 * price. admin.ts registers them behind its owner and write checks.
 */
import type { Db } from "../core/db";
import { planPriceUsd, setPlanPriceUsd } from "../core/settings";
import { latestLimitStatus, limitGauges, usageReport, type LimitGauge, type LimitStatus, type UsageReport } from "../core/usage-report";
import { localTimeZone, type Period } from "../core/usage-time";

const PERIODS: readonly Period[] = ["today", "week", "month"];

/** A request the Usage routes refuse, with the HTTP status to answer. */
export class UsageRequestError extends Error {
  override name = "UsageRequestError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** GET /api/usage: the report plus what the screen needs to count down from server time. */
export interface UsageResponse extends UsageReport {
  planPriceUsd: number | null;
  /** The server's time zone name; periods and days are local to it. */
  timeZone: string;
  weekStartsOn: "Monday";
  /** The period's start, inclusive (UTC ISO). */
  start: string;
  /** The period's end, exclusive (UTC ISO). */
  end: string;
  /** Server time when the report was made (UTC ISO). */
  now: string;
}

/**
 * GET /api/usage/limits: just the rate-limit gauges, cheap enough for the
 * Usage screen to poll so readings from running agents show up as they come.
 */
export interface LimitsResponse {
  status: LimitStatus | null;
  gauges: LimitGauge[];
  /** Server time when the gauges were made (UTC ISO). */
  now: string;
}

export function limitsResponse(db: Db, now: Date): LimitsResponse {
  return { status: latestLimitStatus(db, now), gauges: limitGauges(db, now), now: now.toISOString() };
}

export interface PlanPriceResponse {
  planPriceUsd: number | null;
}

/** `?period=` (default month) and `?project=` from the query string. */
export function usageQuery(url: URL): { period: Period; project?: string } {
  const raw = url.searchParams.get("period");
  const period = raw === null || raw === "" ? "month" : raw;
  if (!(PERIODS as readonly string[]).includes(period)) {
    throw new UsageRequestError(400, `unknown period "${period}": use today, week or month`);
  }
  const project = url.searchParams.get("project");
  return { period: period as Period, ...(project !== null && project !== "" && { project }) };
}

export function usageResponse(db: Db, url: URL, now: Date): UsageResponse {
  const query = usageQuery(url);
  const plan = planPriceUsd(db);
  const report = usageReport(db, query, plan, now);
  return {
    ...report,
    planPriceUsd: plan,
    timeZone: localTimeZone(),
    weekStartsOn: "Monday",
    start: report.range.start,
    end: report.range.end,
    now: now.toISOString(),
  };
}

/** PUT /api/settings/plan-price with `{ usd: number | null }`. */
export function savePlanPrice(db: Db, body: Record<string, unknown>, now: Date): PlanPriceResponse {
  if (!("usd" in body)) throw new UsageRequestError(400, `"usd" is required: a number of dollars, or null to clear`);
  const usd = body.usd;
  if (usd !== null && (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0)) {
    throw new UsageRequestError(400, `"usd" must be a finite number of dollars, 0 or more, or null (got ${JSON.stringify(usd)})`);
  }
  setPlanPriceUsd(db, usd, now);
  return { planPriceUsd: planPriceUsd(db) };
}
