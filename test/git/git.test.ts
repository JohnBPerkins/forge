import { expect, test } from "bun:test";
import { gitBounded } from "../../src/git/git";
import { tempDir } from "../helpers";

test("gitBounded kills git after its time limit", async () => {
  const started = Date.now();
  const r = await gitBounded(tempDir(), ["-c", "alias.wait=!sleep 5", "wait"], { timeoutMs: 200 });
  expect(r.timedOut).toBe(true);
  expect(r.code).toBeNull();
  expect(Date.now() - started).toBeLessThan(4000);
});

test("gitBounded keeps only the first maxBytes of output", async () => {
  const r = await gitBounded(tempDir(), ["-c", "alias.spam=!yes forge", "spam"], { maxBytes: 1000, timeoutMs: 5000 });
  expect(r.cut).toBe(true);
  expect(r.timedOut).toBe(false);
  expect(r.stdout.length).toBe(1000);
  expect(new TextDecoder().decode(r.stdout).startsWith("forge\nforge\n")).toBe(true);
});

test("gitBounded reports a normal exit", async () => {
  const r = await gitBounded(tempDir(), ["version"]);
  expect(r).toMatchObject({ code: 0, timedOut: false, cut: false });
  expect(new TextDecoder().decode(r.stdout)).toStartWith("git version");
});
