import { expect, test } from "bun:test";
import { duration } from "../../src/core/format";

test("durations read as people say them", () => {
  expect([400, 12_400, 185_000, 3_720_000].map(duration)).toEqual(["0.4 s", "12 s", "3 min 5 s", "1 h 2 min"]);
});
