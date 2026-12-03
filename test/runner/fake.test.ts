import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeRunner } from "../../src/runner/fake";
import { tempDir } from "../helpers";
import { runnerContract } from "./contract";

runnerContract("FakeRunner", () => {
  const forbidden = join(tempDir(), ".forge");
  return { runner: new FakeRunner([forbidden]), forbidden };
});

describe("FakeRunner", () => {
  test("records each spec and command for security tests", async () => {
    const runner = new FakeRunner([]);
    const mount = tempDir();
    const box = await runner.start({ name: "forge-run-1", mount, egress: ["github.com"], cpus: 2, memoryGb: 4, env: { A: "1" } });
    await box.exec(["true"]).exited;
    expect(runner.started.map((s) => s.name)).toEqual(["forge-run-1"]);
    expect(runner.execs[0]).toMatchObject({ sandbox: "forge-run-1", argv: ["true"], cwd: mount });
    expect(runner.execs[0]?.env.A).toBe("1");
  });

  test("lists sandboxes left over from a crash until they're stopped", async () => {
    const runner = new FakeRunner([], ["forge-run-9"]);
    expect(await runner.list()).toEqual(["forge-run-9"]);
    await runner.stop("forge-run-9");
    expect(await runner.list()).toEqual([]);
  });

  test("names must carry the forge- prefix so recovery can find them", async () => {
    await expect(
      new FakeRunner([]).start({ name: "run-1", mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {} }),
    ).rejects.toThrow(`must start with "forge-"`);
  });
});
