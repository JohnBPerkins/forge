/**
 * Settings the owner changes from the app, kept in state.db so they survive a
 * restart. config.yaml is the owner-edited per-machine file and the app never
 * writes it; anything the app saves goes here instead, as a string per key.
 */
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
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

/** Sandboxes at once, set in Settings (Phase 4 task 1); it replaces config.yaml's `sandboxes`. */
export const SANDBOXES = "machine.sandboxes";
export const MAX_SANDBOXES = 12;

/** How many sandboxes may run at once: the app's setting, or config.yaml's. */
export function sandboxesAtOnce(db: Db, fromConfig: number): number {
  const n = Number(getSetting(db, SANDBOXES));
  return Number.isInteger(n) && n >= 1 ? n : fromConfig;
}

export function setSandboxesAtOnce(db: Db, n: number, at: Date = new Date()): void {
  if (!Number.isInteger(n) || n < 1 || n > MAX_SANDBOXES) throw new SettingsError(`sandboxes at once must be a whole number from 1 to ${MAX_SANDBOXES}`);
  setSetting(db, SANDBOXES, String(n), at);
}

/**
 * The owner's daily review budget (Phase 4 task 5): minutes a day for
 * decisions, and how many days of waiting work Forge allows before it stops
 * starting new epics. No minutes set: no back-pressure.
 */
export const REVIEW_MINUTES = "review.budget_minutes";
export const REVIEW_DAYS = "review.days";
export const DEFAULT_REVIEW_DAYS = 2;

export function reviewBudget(db: Db): { minutes: number | null; days: number } {
  const m = Number(getSetting(db, REVIEW_MINUTES));
  const d = Number(getSetting(db, REVIEW_DAYS));
  return { minutes: getSetting(db, REVIEW_MINUTES) !== null && Number.isInteger(m) && m > 0 ? m : null, days: Number.isInteger(d) && d > 0 ? d : DEFAULT_REVIEW_DAYS };
}

/** Set the budget; null minutes turns back-pressure off. */
export function setReviewBudget(db: Db, minutes: number | null, days: number, at: Date = new Date()): void {
  if (minutes !== null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 24 * 60)) throw new SettingsError("the daily review budget is a whole number of minutes, from 1 to 1440");
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new SettingsError("the days of waiting work allowed is a whole number from 1 to 30");
  if (minutes === null) deleteSetting(db, REVIEW_MINUTES);
  else setSetting(db, REVIEW_MINUTES, String(minutes), at);
  setSetting(db, REVIEW_DAYS, String(days), at);
}

/**
 * The owner's sign-in passphrase (Phase 4 task 1): asked for again before
 * raising a limit or loosening a permission. Kept only as a scrypt hash.
 */
export const PASSPHRASE = "access.passphrase";
const SCRYPT = { N: 16384, r: 8, p: 1 };
export const MIN_PASSPHRASE = 10;

export const hasPassphrase = (db: Db): boolean => getSetting(db, PASSPHRASE) !== null;

const hash = (pass: string, salt: Buffer) => scryptSync(pass.normalize("NFKC"), salt, 32, SCRYPT);

export function checkPassphrase(db: Db, pass: string): boolean {
  const stored = getSetting(db, PASSPHRASE);
  if (stored === null) return false;
  const [, salt, want] = stored.split("$");
  if (salt === undefined || want === undefined) return false;
  return timingSafeEqual(hash(pass, Buffer.from(salt, "base64")), Buffer.from(want, "base64"));
}

/** Set the passphrase; changing one needs the current one. */
export function setPassphrase(db: Db, next: string, current: string | null, at: Date = new Date()): void {
  if (hasPassphrase(db) && (current === null || !checkPassphrase(db, current))) throw new SettingsError("the current passphrase is wrong");
  if (next.length < MIN_PASSPHRASE) throw new SettingsError(`a passphrase needs at least ${MIN_PASSPHRASE} characters`);
  const salt = randomBytes(16);
  setSetting(db, PASSPHRASE, `scrypt$${salt.toString("base64")}$${hash(next, salt).toString("base64")}`, at);
}

