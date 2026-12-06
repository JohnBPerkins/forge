/**
 * Settings the owner changes from the app, kept in state.db so they survive a
 * restart. config.yaml is the owner-edited per-machine file and the app never
 * writes it; anything the app saves goes here instead, as a string per key.
 */
import type { Db } from "./db";

export class SettingsError extends Error {
  override name = "SettingsError";
}

export function getSetting(db: Db, key: string): string | null {
  return db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(key)?.value ?? null;
}

/** Set a key, replacing any value it had. */
export function setSetting(db: Db, key: string, value: string, at: Date = new Date()): void {
  db.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", [
    key,
    value,
    at.toISOString(),
  ]);
}

export function deleteSetting(db: Db, key: string): void {
  db.run("DELETE FROM settings WHERE key = ?", [key]);
}

/** The owner's monthly plan price, for the Usage screen. */
export const PLAN_PRICE_USD = "usage.plan_price_usd";

export function planPriceUsd(db: Db): number | null {
  const v = getSetting(db, PLAN_PRICE_USD);
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Save the monthly plan price; null clears it. Throws SettingsError for NaN, Infinity or a negative number. */
export function setPlanPriceUsd(db: Db, usd: number | null, at: Date = new Date()): void {
  if (usd === null) return deleteSetting(db, PLAN_PRICE_USD);
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) throw new SettingsError(`plan price must be a finite number of dollars, 0 or more (got ${usd})`);
  setSetting(db, PLAN_PRICE_USD, String(usd), at);
}
