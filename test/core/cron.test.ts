import { expect, test } from "bun:test";
import { CronError, fires, lastFiring, parseCron, validTimeZone } from "../../src/core/cron";

const at = (iso: string) => new Date(iso);

test("fields: numbers, ranges, lists and steps", () => {
  const c = parseCron("*/15 9-17 * * 1-5");
  expect([...c.minute]).toEqual([0, 15, 30, 45]);
  expect([...c.hour]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
  expect([...parseCron("0 0 * * 7").dow]).toEqual([0]);
  for (const bad of ["* * * *", "60 * * * *", "a * * * *", "5-1 * * * *", "*/0 * * * *"]) expect(() => parseCron(bad)).toThrow(CronError);
});

test("fires in the schedule's time zone", () => {
  const c = parseCron("0 6 * * 1"); // Mondays at 6:00
  // Monday 2026-12-07 06:00 in London is 06:00 UTC; in New York it's 11:00 UTC.
  expect(fires(c, at("2026-12-07T06:00:30Z"), "Europe/London")).toBe(true);
  expect(fires(c, at("2026-12-07T06:00:00Z"), "America/New_York")).toBe(false);
  expect(fires(c, at("2026-12-07T11:00:00Z"), "America/New_York")).toBe(true);
  expect(fires(c, at("2026-12-08T06:00:00Z"), "Europe/London")).toBe(false); // Tuesday
});

test("both day fields restricted: either matches, as in cron", () => {
  const c = parseCron("0 0 1 * 1"); // the 1st, and Mondays
  expect(fires(c, at("2027-01-01T00:00:00Z"), "UTC")).toBe(true); // a Friday, the 1st
  expect(fires(c, at("2027-01-04T00:00:00Z"), "UTC")).toBe(true); // a Monday
  expect(fires(c, at("2027-01-05T00:00:00Z"), "UTC")).toBe(false);
});

test("the latest firing in a window, within a limit", () => {
  const c = parseCron("0 3 * * *");
  expect(lastFiring(c, "UTC", at("2026-12-05T00:00:00Z"), at("2026-12-07T12:00:00Z"))).toEqual(at("2026-12-07T03:00:00Z"));
  expect(lastFiring(c, "UTC", at("2026-12-07T03:00:00Z"), at("2026-12-07T12:00:00Z"))).toBeNull(); // the 3:00 firing is the start, not after it
  expect(lastFiring(c, "UTC", at("2026-01-01T00:00:00Z"), at("2026-12-07T02:00:00Z"), 1)).toEqual(at("2026-12-06T03:00:00Z"));
});

test("time zone names", () => {
  expect(validTimeZone("Europe/London")).toBe(true);
  expect(validTimeZone("Mars/Olympus")).toBe(false);
});
