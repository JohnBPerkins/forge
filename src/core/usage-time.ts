/**
 * Pure time helpers for the Usage screen: periods, local days, reset
 * countdowns and break-even. No database access; everything that depends on
 * the clock takes `now` so tests can fix it.
 *
 * Definitions, used everywhere on the screen:
 * - Times are local to the Forge machine: the server process's time zone,
 *   `Intl.DateTimeFormat().resolvedOptions().timeZone`. spend.at and limits.at
 *   are stored as UTC ISO strings, so boundaries are worked out in local time
 *   and converted to UTC ISO for SQL comparisons (`at >= start AND at < end`).
 * - A day runs from local midnight to the next local midnight, so DST days are
 *   23 or 25 hours long. A week starts at local midnight on Monday. A month
 *   starts at local midnight on the 1st.
 * - src/core/caps.ts still uses UTC days and months for enforcing spend caps.
 *   That is out of scope here; the screen says it uses local time.
 */

export type Period = "today" | "week" | "month";

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/** The machine's time zone, for showing on the screen. */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Local midnight at the start of the given local date (month and day may overflow). */
function localMidnight(year: number, month: number, day: number): Date {
  return new Date(year, month, day, 0, 0, 0, 0);
}

/** The current period, in full: `end` is the start of the next period. */
export function periodRange(period: Period, now: Date): { start: Date; end: Date } {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  switch (period) {
    case "today":
      return { start: localMidnight(y, m, d), end: localMidnight(y, m, d + 1) };
    case "week": {
      const sinceMonday = (now.getDay() + 6) % 7;
      return { start: localMidnight(y, m, d - sinceMonday), end: localMidnight(y, m, d - sinceMonday + 7) };
    }
    case "month":
      return { start: localMidnight(y, m, 1), end: localMidnight(y, m + 1, 1) };
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The local day (YYYY-MM-DD) a UTC ISO time falls on. */
export function localDayOf(isoUtc: string): string {
  return dayKey(new Date(isoUtc));
}

/**
 * The local days from the one containing `start` up to (not including) `end`,
 * each with its UTC ISO bounds. Used for per-day charts and as SQL buckets.
 */
export function localDays(start: Date, end: Date): { day: string; start: string; end: string }[] {
  const days: { day: string; start: string; end: string }[] = [];
  if (start >= end) return days;
  let cur = localMidnight(start.getFullYear(), start.getMonth(), start.getDate());
  while (cur < end) {
    const next = localMidnight(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
    days.push({ day: dayKey(cur), start: cur.toISOString(), end: next.toISOString() });
    cur = next;
  }
  return days;
}

/**
 * Time to a limit window's next reset. If the recorded reset has passed, roll
 * forward by whole windows to the next future reset and set rolledOver: the
 * reading's utilisation is then out of date, as the window has reset since.
 */
export function resetCountdown(
  resetsAtIso: string | null,
  windowMs: number,
  now: Date,
): { nextReset: string; msLeft: number; rolledOver: boolean } | null {
  if (resetsAtIso === null) return null;
  const resetsAt = Date.parse(resetsAtIso);
  if (Number.isNaN(resetsAt) || !(windowMs > 0)) return null;
  const t = now.getTime();
  if (resetsAt > t) return { nextReset: new Date(resetsAt).toISOString(), msLeft: resetsAt - t, rolledOver: false };
  const windows = Math.floor((t - resetsAt) / windowMs) + 1;
  const next = resetsAt + windows * windowMs;
  return { nextReset: new Date(next).toISOString(), msLeft: next - t, rolledOver: true };
}

/** A countdown such as '45 min', '2 h 14 min' or '3 d 4 h'. Rounds up to the minute. */
export function formatCountdown(ms: number): string {
  const totalMin = Math.max(0, Math.ceil(ms / 60_000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return mins > 0 ? `${hours} h ${mins} min` : `${hours} h`;
  return `${mins} min`;
}

/**
 * Month-to-date spend against the plan price. percent is the total over the
 * plan price; reachedOn is the first day the running total is at least the plan
 * price. With no plan price (null or not positive) both are null.
 */
export function breakEven(
  planUsd: number | null,
  daily: { day: string; usd: number }[],
): { cumulative: { day: string; usd: number }[]; percent: number | null; reachedOn: string | null } {
  const sorted = [...daily].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const hasPlan = planUsd !== null && planUsd > 0;
  let total = 0;
  let reachedOn: string | null = null;
  const cumulative = sorted.map(({ day, usd }) => {
    total += usd;
    if (hasPlan && reachedOn === null && total >= planUsd - 1e-9) reachedOn = day;
    return { day, usd: total };
  });
  return { cumulative, percent: hasPlan ? (total / planUsd) * 100 : null, reachedOn };
}
