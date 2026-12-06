/**
 * The app's property tests (Phase 4 task 13). A short run on every PR that
 * touches the app; the nightly workflow raises FORGE_PROPERTY_RUNS and
 * FORGE_PROPERTY_STEPS for a long one. A failure prints the shortest sequence
 * of steps that still fails, and the seed to replay it with
 * FORGE_PROPERTY_SEED.
 */
import { afterAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import { BROWSER, closeBrowser } from "./harness";
import { appProperty, checkApp } from "./model";

const RUNS = Number(process.env.FORGE_PROPERTY_RUNS ?? 6);
const STEPS = Number(process.env.FORGE_PROPERTY_STEPS ?? 10);
const SEED = process.env.FORGE_PROPERTY_SEED === undefined ? undefined : Number(process.env.FORGE_PROPERTY_SEED);

describe.skipIf(!BROWSER)("the app, under random sequences of real actions", () => {
  afterAll(closeBrowser);

  test(
    "every step leaves the page error-free, in step with the server, keyboard-reachable, unclipped and accessible",
    async () => {
      await fc.assert(appProperty({ runs: RUNS, maxSteps: STEPS }), { numRuns: RUNS, ...(SEED !== undefined && { seed: SEED }), verbose: 1 });
    },
    RUNS * STEPS * 4_000 + 60_000,
  );

  test(
    "a planted bug is found, and shrunk to a short repro",
    async () => {
      // The bug: a broken Park button, which throws in the page when pressed.
      const plant = `addEventListener("click", (e) => {
        const b = e.target instanceof Element ? e.target.closest("button") : null;
        if (b && b.textContent.trim() === "Park") setTimeout(() => { throw new Error("planted: Park broke"); });
      }, true);`;
      const out = await checkApp({ runs: 60, maxSteps: 14, seed: 4242, init: plant });
      expect(out.failed).toBe(true);
      // fast-check prints the steps it ran, and a replay path after them.
      const steps = String(out.counterexample?.[0]).replace(/\/\*.*\*\//, "").split(",").map((s) => s.trim()).filter((s) => s !== "");
      console.log(`found after ${out.numRuns} runs, shrunk to ${steps.length} steps: ${steps.join(" → ")}`);
      expect(String(out.errorInstance)).toContain("planted: Park broke");
      // The shortest repro: reach an item with a Park button, then press it.
      expect(steps.at(-1)).toStartWith("press Park");
      expect(steps.length).toBeLessThanOrEqual(3);
    },
    600_000,
  );
});
