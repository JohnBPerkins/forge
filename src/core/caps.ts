/**
 * Spend caps and pauses. A project can have a daily and a monthly cap in its
 * manifest; config.yaml can set a monthly cap for the whole machine. Spend is
 * Forge's API-equivalent count (the `spend` table), in UTC days and months.
 *
 * Work is paused per project or for the whole machine: by the owner (Pause,
 * Stop all agents) or by Forge when a cap is reached. A paused project's
 * tickets stay queued until it's resumed.
 */
import type { Config } from "./config";
import type { Db } from "./db";
import { recordEvent } from "./events";
import type { Manifest } from "./manifest";

export const MACHINE = "machine";
export const projectScope = (project: string) => `project:${project}`;

export interface Pause {
  scope: string;
  reason: string;
  by: string;
  at: string;
}

export function pauses(db: Db): Pause[] {
  return db.query<Pause, []>("SELECT * FROM pauses ORDER BY at").all();
}

export function pauseOf(db: Db, scope: string): Pause | null {
  return db.query<Pause, [string]>("SELECT * FROM pauses WHERE scope = ?").get(scope);
}

/** Pause a scope. An existing pause keeps its first reason. */
export function pause(db: Db, scope: string, reason: string, by: string, at: Date = new Date()): void {
  db.transaction(() => {
    if (pauseOf(db, scope) !== null) return;
    db.run("INSERT INTO pauses (scope, reason, by, at) VALUES (?, ?, ?, ?)", [scope, reason, by, at.toISOString()]);
    recordEvent(db, { kind: "pause", data: { scope, reason, by } }, at);
  })();
}

export function resume(db: Db, scope: string, by: string, at: Date = new Date()): boolean {
  return db.transaction(() => {
    const p = pauseOf(db, scope);
    if (p === null) return false;
    db.run("DELETE FROM pauses WHERE scope = ?", [scope]);
    recordEvent(db, { kind: "resume", data: { scope, by, was: p.reason } }, at);
    return true;
  })();
}

const dayStart = (at: Date) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())).toISOString();
const monthStart = (at: Date) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)).toISOString();

function spentSince(db: Db, since: string, project?: string): number {
  return project === undefined
    ? (db.query<{ usd: number | null }, [string]>("SELECT SUM(api_cost_usd) AS usd FROM spend WHERE at >= ?").get(since)?.usd ?? 0)
    : (db.query<{ usd: number | null }, [string, string]>("SELECT SUM(api_cost_usd) AS usd FROM spend WHERE at >= ? AND project = ?").get(since, project)?.usd ??
        0);
}

export interface Spent {
  project_today: number;
  project_month: number;
  machine_month: number;
}

export function spent(db: Db, project: string, at: Date = new Date()): Spent {
  return {
    project_today: spentSince(db, dayStart(at), project),
    project_month: spentSince(db, monthStart(at), project),
    machine_month: spentSince(db, monthStart(at)),
  };
}

/** One cap and how much of it is left. */
export interface Headroom {
  scope: string;
  /** e.g. "toy's daily spend cap ($5.00)". */
  label: string;
  left: number;
}

/** Every cap that applies to a project's next run, with what's left of each. */
export function headroom(db: Db, config: Pick<Config, "spend_per_month_usd">, manifest: Manifest, at: Date = new Date()): Headroom[] {
  const s = spent(db, manifest.project, at);
  const out: Headroom[] = [];
  const p = manifest.project;
  if (manifest.limits.spend_per_day_usd !== null) {
    out.push({ scope: projectScope(p), label: `${p}'s daily spend cap ($${manifest.limits.spend_per_day_usd.toFixed(2)})`, left: manifest.limits.spend_per_day_usd - s.project_today });
  }
  if (manifest.limits.spend_per_month_usd !== null) {
    out.push({ scope: projectScope(p), label: `${p}'s monthly spend cap ($${manifest.limits.spend_per_month_usd.toFixed(2)})`, left: manifest.limits.spend_per_month_usd - s.project_month });
  }
  return [...out, ...machineHeadroom(db, config, at)];
}

/** The machine-wide cap alone, for work that has no project yet (intake). */
export function machineHeadroom(db: Db, config: Pick<Config, "spend_per_month_usd">, at: Date = new Date()): Headroom[] {
  if (config.spend_per_month_usd === null) return [];
  const s = spent(db, "", at);
  return [{ scope: MACHINE, label: `the machine's monthly spend cap ($${config.spend_per_month_usd.toFixed(2)})`, left: config.spend_per_month_usd - s.machine_month }];
}

/** Pause whatever a reached cap covers. Returns the first cap reached, or null. */
export function pauseAtCap(db: Db, rooms: Headroom[], at: Date = new Date()): Headroom | null {
  const reached = rooms.filter((r) => r.left <= 0);
  for (const r of reached) pause(db, r.scope, `Reached ${r.label}`, "forge", at);
  return reached[0] ?? null;
}
