/**
 * Cron schedules for jobs (Phase 3, task 11): the five classic fields, minute
 * hour day-of-month month day-of-week, each `*`, a number, a range `a-b`, a
 * list `a,b`, or a step `*\/n` or `a-b/n`. Day of week is 0-6 from Sunday
 * (7 is Sunday too). As in cron, when both day fields are restricted, either
 * may match. Times are read in an IANA time zone through Intl, so no
 * dependency is needed.
 */

export interface Cron {
  text: string;
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

export class CronError extends Error {
  override name = "CronError";
}

const FIELDS: [name: string, lo: number, hi: number][] = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["day of week", 0, 7],
];

function field(text: string, [name, lo, hi]: (typeof FIELDS)[number]): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (m === null) throw new CronError(`${name}: "${part}" isn't a number, a range, a list or a step`);
    const from = m[1] === "*" ? lo : Number(m[2]);
    const to = m[1] === "*" ? hi : m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? hi : from;
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (from < lo || to > hi || from > to || step < 1) throw new CronError(`${name}: "${part}" is outside ${lo}-${hi}`);
    for (let v = from; v <= to; v += step) out.add(name === "day of week" && v === 7 ? 0 : v);
  }
  return out;
}

export function parseCron(text: string): Cron {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) throw new CronError(`"${text}" needs five fields: minute hour day-of-month month day-of-week`);
  const [minute, hour, dom, month, dow] = parts.map((p, i) => field(p, FIELDS[i]!));
  return { text, minute: minute!, hour: hour!, dom: dom!, month: month!, dow: dow!, domAny: parts[2] === "*", dowAny: parts[4] === "*" };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const formats = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock fields of `at` in `tz`. */
export function wallClock(at: Date, tz: string): { minute: number; hour: number; day: number; month: number; weekday: number } {
  let f = formats.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short" });
    formats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { minute: Number(p.minute), hour: Number(p.hour), day: Number(p.day), month: Number(p.month), weekday: WEEKDAYS.indexOf(String(p.weekday)) };
}

/** Whether the schedule fires in the minute `at` falls in. */
export function fires(c: Cron, at: Date, tz: string): boolean {
  const w = wallClock(at, tz);
  if (!c.minute.has(w.minute) || !c.hour.has(w.hour) || !c.month.has(w.month)) return false;
  const dom = c.dom.has(w.day);
  const dow = c.dow.has(w.weekday);
  return c.domAny && c.dowAny ? true : c.domAny ? dow : c.dowAny ? dom : dom || dow;
}

/** The latest minute in (after, upTo] when the schedule fires, or null. Looks back at most `maxDays`. */
export function lastFiring(c: Cron, tz: string, after: Date, upTo: Date, maxDays = 35): Date | null {
  const start = Math.max(after.getTime(), upTo.getTime() - maxDays * 86_400_000);
  // Whole minutes, newest first.
  for (let t = Math.floor(upTo.getTime() / 60_000) * 60_000; t > start; t -= 60_000) {
    if (fires(c, new Date(t), tz)) return new Date(t);
  }
  return null;
}

/** The next minute after `from` when the schedule fires, or null within `maxDays`. Skips whole days and hours that can't match. */
export function nextFiring(c: Cron, tz: string, from: Date, maxDays = 35): Date | null {
  const end = from.getTime() + maxDays * 86_400_000;
  for (let t = Math.floor(from.getTime() / 60_000) * 60_000 + 60_000; t <= end; ) {
    const w = wallClock(new Date(t), tz);
    const dom = c.dom.has(w.day);
    const dow = c.dow.has(w.weekday);
    const day = c.month.has(w.month) && (c.domAny && c.dowAny ? true : c.domAny ? dow : c.dowAny ? dom : dom || dow);
    if (!day) t += (24 * 60 - (w.hour * 60 + w.minute)) * 60_000;
    else if (!c.hour.has(w.hour)) t += (60 - w.minute) * 60_000;
    else if (c.minute.has(w.minute)) return new Date(t);
    else t += 60_000;
  }
  return null;
}

/** Whether an IANA time zone name is one Intl knows. */
export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
