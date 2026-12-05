import { describe, expect, test } from "bun:test";
import { openState } from "../../src/core/db";
import { deleteSetting, getSetting, PLAN_PRICE_USD, planPriceUsd, SettingsError, setPlanPriceUsd, setSetting } from "../../src/core/settings";
import { tempDir } from "../helpers";

describe("settings", () => {
  test("a missing key reads as null", () => {
    const db = openState(tempDir());
    expect(getSetting(db, "nope")).toBeNull();
    expect(planPriceUsd(db)).toBeNull();
    db.close();
  });

  test("set, read back, overwrite and delete a generic key", () => {
    const db = openState(tempDir());
    setSetting(db, "a.b", "one", new Date("2026-01-01T00:00:00Z"));
    expect(getSetting(db, "a.b")).toBe("one");
    setSetting(db, "a.b", "two", new Date("2026-01-02T00:00:00Z"));
    expect(getSetting(db, "a.b")).toBe("two");
    const rows = db.query<{ key: string; value: string; updated_at: string }, []>("SELECT * FROM settings").all();
    expect(rows).toEqual([{ key: "a.b", value: "two", updated_at: "2026-01-02T00:00:00.000Z" }]);
    deleteSetting(db, "a.b");
    expect(getSetting(db, "a.b")).toBeNull();
    deleteSetting(db, "a.b");
    db.close();
  });

  test("plan price: set, read back, overwrite, clear", () => {
    const db = openState(tempDir());
    setPlanPriceUsd(db, 100);
    expect(planPriceUsd(db)).toBe(100);
    expect(getSetting(db, PLAN_PRICE_USD)).toBe("100");
    setPlanPriceUsd(db, 19.99);
    expect(planPriceUsd(db)).toBe(19.99);
    setPlanPriceUsd(db, 0);
    expect(planPriceUsd(db)).toBe(0);
    setPlanPriceUsd(db, null);
    expect(planPriceUsd(db)).toBeNull();
    expect(getSetting(db, PLAN_PRICE_USD)).toBeNull();
    db.close();
  });

  test("invalid plan prices are refused and leave the value alone", () => {
    const db = openState(tempDir());
    setPlanPriceUsd(db, 20);
    for (const bad of [NaN, Infinity, -Infinity, -1, -0.01]) {
      expect(() => setPlanPriceUsd(db, bad)).toThrow(SettingsError);
    }
    expect(planPriceUsd(db)).toBe(20);
    db.close();
  });

  test("the plan price is still there after closing and reopening state.db", () => {
    const home = tempDir();
    const db1 = openState(home);
    setPlanPriceUsd(db1, 200);
    db1.close();
    const db2 = openState(home);
    expect(planPriceUsd(db2)).toBe(200);
    db2.close();
  });
});
