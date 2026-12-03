/**
 * `forge usage [--project p] [--since YYYY-MM-DD]`: model use and its
 * API-equivalent cost, overall, per project and per day, from the `spend`
 * table; then the latest rate-limit reading.
 */
import { parseArgs } from "node:util";
import type { Io } from "../cli";
import { ConfigError, loadConfig } from "../core/config";
import { openState, type Db } from "../core/db";
import { forgeHome, type Env } from "../core/paths";
import { PRICES_CHECKED } from "../core/pricing";

const USAGE = "Usage: forge usage [--project <name>] [--since <YYYY-MM-DD>]";

export interface UsageTotals {
  calls: number;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  /** Sum of the calls that have a price. */
  costUsd: number;
  /** Calls on a model the price table doesn't know. */
  unpriced: number;
}

export interface UsageReport {
  total: UsageTotals;
  byProject: Array<{ project: string } & UsageTotals>;
  byDay: Array<{ day: string } & UsageTotals>;
}

const SUMS = `COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output,
  COALESCE(SUM(cache_write_tokens), 0) AS cacheWrite, COALESCE(SUM(cache_read_tokens), 0) AS cacheRead,
  COALESCE(SUM(api_cost_usd), 0) AS costUsd, COALESCE(SUM(api_cost_usd IS NULL), 0) AS unpriced`;

/** Totals from `spend`. `since` is a UTC date; days are UTC. */
export function usageReport(db: Db, filter: { project?: string; since?: string } = {}): UsageReport {
  const where = "WHERE (?1 IS NULL OR project = ?1) AND (?2 IS NULL OR at >= ?2)";
  const params: [string | null, string | null] = [filter.project ?? null, filter.since ?? null];
  const total = db.query<UsageTotals, typeof params>(`SELECT ${SUMS} FROM spend ${where}`).get(...params) as UsageTotals;
  const byProject = db
    .query<{ project: string } & UsageTotals, typeof params>(`SELECT project, ${SUMS} FROM spend ${where} GROUP BY project ORDER BY project`)
    .all(...params);
  const byDay = db
    .query<{ day: string } & UsageTotals, typeof params>(`SELECT substr(at, 1, 10) AS day, ${SUMS} FROM spend ${where} GROUP BY day ORDER BY day`)
    .all(...params);
  return { total, byProject, byDay };
}

const count = (n: number) => n.toLocaleString("en-US");
const usd = (n: number) => `$${n.toFixed(2)}`;

function table(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
  // First column left-aligned, numbers right-aligned.
  return rows.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join("  ").trimEnd());
}

const HEAD = ["", "calls", "input", "output", "cache write", "cache read", "API cost"];
const row = (label: string, t: UsageTotals) => [label, count(t.calls), count(t.input), count(t.output), count(t.cacheWrite), count(t.cacheRead), usd(t.costUsd)];

export async function usage(args: string[], io: Io, env: Env): Promise<number> {
  let values: { project?: string | undefined; since?: string | undefined };
  try {
    ({ values } = parseArgs({ args, options: { project: { type: "string" }, since: { type: "string" } } }));
  } catch (e) {
    io.err(`forge usage: ${(e as Error).message}\n${USAGE}`);
    return 1;
  }
  if (values.since !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(values.since) || Number.isNaN(Date.parse(values.since)))) {
    io.err(`forge usage: --since must be a date like 2026-12-01\n${USAGE}`);
    return 1;
  }
  const home = forgeHome(env);
  try {
    loadConfig(home);
  } catch (e) {
    if (e instanceof ConfigError) {
      io.err(`forge usage: ${e.message}`);
      return 1;
    }
    throw e;
  }
  const db = openState(home);
  try {
    const filter = { ...(values.project !== undefined && { project: values.project }), ...(values.since !== undefined && { since: values.since }) };
    const r = usageReport(db, filter);
    const scope = [values.project !== undefined ? `project ${values.project}` : "all projects", values.since !== undefined ? `since ${values.since}` : "all time"];
    io.out(`Usage, ${scope.join(", ")}. API cost is what the same calls would cost on an API key (prices checked ${PRICES_CHECKED}).`);
    io.out("");
    for (const l of table([HEAD, row("total", r.total)])) io.out(l);
    if (r.total.unpriced > 0) io.out(`(${r.total.unpriced} calls used a model with no price; they aren't in the cost)`);
    if (r.byProject.length > 0) {
      io.out("");
      for (const l of table([["project", ...HEAD.slice(1)], ...r.byProject.map((p) => row(p.project, p))])) io.out(l);
    }
    if (r.byDay.length > 0) {
      io.out("");
      for (const l of table([["day (UTC)", ...HEAD.slice(1)], ...r.byDay.map((d) => row(d.day, d))])) io.out(l);
    }
    const latest = db
      .query<{ at: string; status: string | null; fh: number | null; fhr: string | null; sd: number | null; sdr: string | null }, []>(
        `SELECT at, status, five_hour_utilization AS fh, five_hour_resets_at AS fhr, seven_day_utilization AS sd, seven_day_resets_at AS sdr
         FROM limits ORDER BY at DESC, id DESC LIMIT 1`,
      )
      .get();
    if (latest !== null) {
      const win = (u: number | null, at: string | null, name: string) => (u === null ? null : `${name} ${Math.round(u * 100)}%${at !== null ? ` (resets ${at})` : ""}`);
      const parts = [win(latest.fh, latest.fhr, "5-hour"), win(latest.sd, latest.sdr, "7-day")].filter((x) => x !== null);
      io.out("");
      io.out(`Account limits at ${latest.at}: ${latest.status ?? "unknown"}${parts.length > 0 ? `; ${parts.join(", ")}` : ""}`);
    }
    return 0;
  } finally {
    db.close();
  }
}
