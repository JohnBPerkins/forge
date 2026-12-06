process.env.TZ = "America/New_York";

import { afterAll, describe, expect, test } from "bun:test";
import {
  breakEven,
  FIVE_HOURS_MS,
  formatCountdown,
  localDayOf,
  localDays,
  localTimeZone,
  periodRange,
  resetCountdown,
  SEVEN_DAYS_MS,
} from "../../src/core/usage-time";

const iso = (r: { start: Date; end: Date }) => ({ start: r.start.toISOString(), end: r.end.toISOString() });

function inZone<T>(tz: string, fn: () => T): T {
  const before = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

afterAll(() => {
  process.env.TZ = "America/New_York";
});

describe("local time in America/New_York", () => {
  test("the machine's zone is the process's zone", () => {
    expect(localTimeZone()).toBe("America/New_York");
  });

  test("today: just before and just after local midnight", () => {
    // 23:59 EST on 2026-01-14 is 04:59 UTC on the 15th.
    expect(iso(periodRange("today", new Date("2026-01-15T04:59:00Z")))).toEqual({
      start: "2026-01-14T05:00:00.000Z",
      end: "2026-01-15T05:00:00.000Z",
    });
    expect(iso(periodRange("today", new Date("2026-01-15T05:00:00Z")))).toEqual({
      start: "2026-01-15T05:00:00.000Z",
      end: "2026-01-16T05:00:00.000Z",
    });
    expect(localDayOf("2026-01-15T04:59:59.999Z")).toBe("2026-01-14");
    expect(localDayOf("2026-01-15T05:00:00.000Z")).toBe("2026-01-15");
  });

  test("week: Sunday 23:59 is in the week before, Monday 00:00 starts a new one", () => {
    // Sunday 2026-01-18 23:59 EST, then Monday 2026-01-19 00:00 EST.
    expect(iso(periodRange("week", new Date("2026-01-19T04:59:00Z")))).toEqual({
      start: "2026-01-12T05:00:00.000Z",
      end: "2026-01-19T05:00:00.000Z",
    });
    expect(iso(periodRange("week", new Date("2026-01-19T05:00:00Z")))).toEqual({
      start: "2026-01-19T05:00:00.000Z",
      end: "2026-01-26T05:00:00.000Z",
    });
  });

  test("month: the last day of a month vs the 1st", () => {
    // 2026-01-31 23:59 EST, then 2026-02-01 00:00 EST.
    expect(iso(periodRange("month", new Date("2026-02-01T04:59:00Z")))).toEqual({
      start: "2026-01-01T05:00:00.000Z",
      end: "2026-02-01T05:00:00.000Z",
    });
    expect(iso(periodRange("month", new Date("2026-02-01T05:00:00Z")))).toEqual({
      start: "2026-02-01T05:00:00.000Z",
      end: "2026-03-01T05:00:00.000Z",
    });
    // December rolls into the next year.
    expect(iso(periodRange("month", new Date("2026-12-15T12:00:00Z")))).toEqual({
      start: "2026-12-01T05:00:00.000Z",
      end: "2027-01-01T05:00:00.000Z",
    });
  });

  test("DST days are 23 and 25 hours long", () => {
    // Clocks go forward on Sunday 2026-03-08 and back on Sunday 2026-11-01.
    const spring = periodRange("today", new Date("2026-03-08T12:00:00Z"));
    expect(iso(spring)).toEqual({ start: "2026-03-08T05:00:00.000Z", end: "2026-03-09T04:00:00.000Z" });
    expect(spring.end.getTime() - spring.start.getTime()).toBe(23 * 3600_000);

    const fall = periodRange("today", new Date("2026-11-01T12:00:00Z"));
    expect(iso(fall)).toEqual({ start: "2026-11-01T04:00:00.000Z", end: "2026-11-02T05:00:00.000Z" });
    expect(fall.end.getTime() - fall.start.getTime()).toBe(25 * 3600_000);

    // The week containing the spring change is 167 hours.
    const week = periodRange("week", new Date("2026-03-08T12:00:00Z"));
    expect(iso(week)).toEqual({ start: "2026-03-02T05:00:00.000Z", end: "2026-03-09T04:00:00.000Z" });
  });

  test("localDays splits a range into local days across a DST change", () => {
    const { start, end } = { start: new Date("2026-03-07T05:00:00Z"), end: new Date("2026-03-10T04:00:00Z") };
    expect(localDays(start, end)).toEqual([
      { day: "2026-03-07", start: "2026-03-07T05:00:00.000Z", end: "2026-03-08T05:00:00.000Z" },
      { day: "2026-03-08", start: "2026-03-08T05:00:00.000Z", end: "2026-03-09T04:00:00.000Z" },
      { day: "2026-03-09", start: "2026-03-09T04:00:00.000Z", end: "2026-03-10T04:00:00.000Z" },
    ]);
  });

  test("localDays covers a whole month period", () => {
    const month = periodRange("month", new Date("2026-02-10T12:00:00Z"));
    const days = localDays(month.start, month.end);
    expect(days).toHaveLength(28);
    expect(days[0]!.day).toBe("2026-02-01");
    expect(days[27]!.day).toBe("2026-02-28");
    expect(days[27]!.end).toBe("2026-03-01T05:00:00.000Z");
    expect(localDays(new Date("2026-02-10T12:00:00Z"), new Date("2026-02-10T12:00:00Z"))).toEqual([]);
  });
});

describe("local time in UTC", () => {
  test("periods and days line up with UTC", () => {
    inZone("UTC", () => {
      expect(localTimeZone()).toBe("UTC");
      expect(iso(periodRange("today", new Date("2026-01-14T23:59:00Z")))).toEqual({
        start: "2026-01-14T00:00:00.000Z",
        end: "2026-01-15T00:00:00.000Z",
      });
      expect(iso(periodRange("today", new Date("2026-01-15T00:00:00Z")))).toEqual({
        start: "2026-01-15T00:00:00.000Z",
        end: "2026-01-16T00:00:00.000Z",
      });
      expect(iso(periodRange("week", new Date("2026-01-18T23:59:00Z")))).toEqual({
        start: "2026-01-12T00:00:00.000Z",
        end: "2026-01-19T00:00:00.000Z",
      });
      expect(iso(periodRange("week", new Date("2026-01-19T00:00:00Z")))).toEqual({
        start: "2026-01-19T00:00:00.000Z",
        end: "2026-01-26T00:00:00.000Z",
      });
      expect(iso(periodRange("month", new Date("2026-01-31T23:59:00Z")))).toEqual({
        start: "2026-01-01T00:00:00.000Z",
        end: "2026-02-01T00:00:00.000Z",
      });
      expect(iso(periodRange("month", new Date("2026-02-01T00:00:00Z")))).toEqual({
        start: "2026-02-01T00:00:00.000Z",
        end: "2026-03-01T00:00:00.000Z",
      });
      // No DST: 2026-03-08 is 24 hours.
      const day = periodRange("today", new Date("2026-03-08T12:00:00Z"));
      expect(day.end.getTime() - day.start.getTime()).toBe(24 * 3600_000);
      expect(localDayOf("2026-01-15T04:59:00Z")).toBe("2026-01-15");
      expect(localDays(new Date("2026-01-14T12:00:00Z"), new Date("2026-01-16T00:00:00Z")).map((d) => d.day)).toEqual(["2026-01-14", "2026-01-15"]);
    });
  });
});

describe("reset countdowns", () => {
  const now = new Date("2026-06-10T12:00:00Z");

  test("no recorded reset gives no countdown", () => {
    expect(resetCountdown(null, FIVE_HOURS_MS, now)).toBeNull();
  });

  test("before the reset", () => {
    expect(resetCountdown("2026-06-10T14:14:00Z", FIVE_HOURS_MS, now)).toEqual({
      nextReset: "2026-06-10T14:14:00.000Z",
      msLeft: (2 * 60 + 14) * 60_000,
      rolledOver: false,
    });
  });

  test("after the reset, rolled over by one window", () => {
    expect(resetCountdown("2026-06-10T09:30:00Z", FIVE_HOURS_MS, now)).toEqual({
      nextReset: "2026-06-10T14:30:00.000Z",
      msLeft: 2.5 * 3600_000,
      rolledOver: true,
    });
  });

  test("after the reset, rolled over by several windows", () => {
    // 22 h ago: four 5 h windows bring it to 2 h ago, a fifth to 3 h from now.
    expect(resetCountdown("2026-06-09T14:00:00Z", FIVE_HOURS_MS, now)).toEqual({
      nextReset: "2026-06-10T15:00:00.000Z",
      msLeft: 3 * 3600_000,
      rolledOver: true,
    });
    // Weekly window recorded 15 days ago: two weeks on is 1 day ago, three is 6 days ahead.
    expect(resetCountdown("2026-05-26T12:00:00Z", SEVEN_DAYS_MS, now)).toEqual({
      nextReset: "2026-06-16T12:00:00.000Z",
      msLeft: 6 * 24 * 3600_000,
      rolledOver: true,
    });
  });

  test("a reset exactly now has passed and rolls to the next window", () => {
    expect(resetCountdown("2026-06-10T12:00:00Z", FIVE_HOURS_MS, now)).toEqual({
      nextReset: "2026-06-10T17:00:00.000Z",
      msLeft: FIVE_HOURS_MS,
      rolledOver: true,
    });
  });

  test("formatCountdown", () => {
    expect(formatCountdown((2 * 60 + 14) * 60_000)).toBe("2 h 14 min");
    expect(formatCountdown((3 * 24 + 4) * 3600_000 + 59 * 60_000)).toBe("3 d 4 h");
    expect(formatCountdown(3 * 3600_000)).toBe("3 h");
    expect(formatCountdown(6 * 24 * 3600_000)).toBe("6 d");
    expect(formatCountdown(45 * 60_000)).toBe("45 min");
    expect(formatCountdown(30_000)).toBe("1 min");
    expect(formatCountdown(0)).toBe("0 min");
    expect(formatCountdown(-5000)).toBe("0 min");
  });
});

describe("break-even", () => {
  const daily = [
    { day: "2026-06-01", usd: 40 },
    { day: "2026-06-02", usd: 70 },
    { day: "2026-06-03", usd: 50 },
    { day: "2026-06-04", usd: 30 },
  ];

  test("reached on a known date", () => {
    expect(breakEven(150, daily)).toEqual({
      cumulative: [
        { day: "2026-06-01", usd: 40 },
        { day: "2026-06-02", usd: 110 },
        { day: "2026-06-03", usd: 160 },
        { day: "2026-06-04", usd: 190 },
      ],
      percent: (190 / 150) * 100,
      reachedOn: "2026-06-03",
    });
  });

  test("reached exactly on the plan price", () => {
    const r = breakEven(110, daily);
    expect(r.reachedOn).toBe("2026-06-02");
    expect(breakEven(0.3, [{ day: "2026-06-01", usd: 0.1 }, { day: "2026-06-02", usd: 0.2 }]).reachedOn).toBe("2026-06-02");
  });

  test("not reached", () => {
    const r = breakEven(200, daily);
    expect(r.reachedOn).toBeNull();
    expect(r.percent).toBe(95);
  });

  test("no plan price", () => {
    const r = breakEven(null, daily);
    expect(r).toMatchObject({ percent: null, reachedOn: null });
    expect(r.cumulative.map((c) => c.usd)).toEqual([40, 110, 160, 190]);
  });

  test("no spend yet", () => {
    expect(breakEven(100, [])).toEqual({ cumulative: [], percent: 0, reachedOn: null });
  });
});
