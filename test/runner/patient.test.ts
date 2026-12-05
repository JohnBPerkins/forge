import { describe, expect, test } from "bun:test";
import { FakeRunner } from "../../src/runner/fake";
import { BUSY_DELAYS_MS, patientRunner } from "../../src/runner/patient";
import { RunnerBusyError, type SandboxSpec } from "../../src/runner/runner";
import { tempDir } from "../helpers";

/** A fake runner whose first `busy` starts fail as Docker Hub's pull limit does, or with `other`. */
class FlakyRunner extends FakeRunner {
  tries = 0;
  constructor(
    private busy: number,
    private readonly other?: Error,
  ) {
    super([]);
  }
  override async start(spec: SandboxSpec) {
    this.tries += 1;
    if (this.other !== undefined) throw this.other;
    if (this.busy > 0) {
      this.busy -= 1;
      throw new RunnerBusyError("toomanyrequests");
    }
    return super.start(spec);
  }
}

const spec = (): SandboxSpec => ({ name: "forge-run-1", mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {} });

describe("patientRunner", () => {
  test("waits and tries again while the runner is busy, saying so before each wait", async () => {
    const inner = new FlakyRunner(2);
    const waits: number[] = [];
    const box = await patientRunner(inner, { delaysMs: [5, 10, 20], onWait: (_s, ms) => waits.push(ms) }).start(spec());
    expect(box.name).toBe("forge-run-1");
    expect(inner.tries).toBe(3);
    expect(waits).toEqual([5, 10]);
  });

  test("gives up once the waits run out", async () => {
    const inner = new FlakyRunner(10);
    const p = patientRunner(inner, { delaysMs: [1, 1], onWait: () => {} }).start(spec());
    await expect(p).rejects.toThrow("still couldn't start a sandbox after waiting 0 minutes: toomanyrequests");
    expect(inner.tries).toBe(3);
  });

  test("any other error fails at once", async () => {
    const inner = new FlakyRunner(0, new Error("mount is gone"));
    await expect(patientRunner(inner, { delaysMs: [1], onWait: () => {} }).start(spec())).rejects.toThrow("mount is gone");
    expect(inner.tries).toBe(1);
  });

  test("an abort ends the wait at once and doesn't try again", async () => {
    const inner = new FlakyRunner(1);
    const ctl = new AbortController();
    const started = Date.now();
    const p = patientRunner(inner, { signal: ctl.signal, delaysMs: [60_000], onWait: () => ctl.abort() }).start(spec());
    await expect(p).rejects.toBeInstanceOf(RunnerBusyError);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(inner.tries).toBe(1);
  });

  test("the default waits add up to about an hour, Docker Hub's limit window", () => {
    expect(BUSY_DELAYS_MS.reduce((a, b) => a + b, 0)).toBe(60 * 60_000);
  });
});
