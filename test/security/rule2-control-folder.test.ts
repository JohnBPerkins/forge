/**
 * AGENTS.md rule 2: the control folder is never visible to a sandbox. Nothing
 * under ~/.forge is mounted, copied or passed into a sandbox. The real-sandbox
 * check runs with FORGE_INTEGRATION=1 on validator.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigError, parseConfig } from "../../src/core/config";
import { isInside, paths } from "../../src/core/paths";
import { FakeRunner } from "../../src/runner/fake";
import { SandboxSpecError } from "../../src/runner/runner";
import { SbxRunner } from "../../src/runner/sbx";
import { tempDir } from "../helpers";
import { COMMIT_HELLO, runWith, SUCCESS } from "./harness";

const INTEGRATION = process.env.FORGE_INTEGRATION === "1";

describe("rule 2: the control folder is never visible to a sandbox", () => {
  test("no sandbox in a full run mounts anything inside or around the control folder", async () => {
    const r = await runWith({ script: COMMIT_HELLO, result: SUCCESS });
    expect(r.outcome.state).toBe("done");
    for (const spec of r.runner.started) {
      expect(isInside(spec.mount, r.forge.home)).toBe(false);
      expect(isInside(r.forge.home, spec.mount)).toBe(false);
    }
    // Forge's trusted repo copies live under the control folder, so they're never mounted either.
    for (const spec of r.runner.started) expect(isInside(spec.mount, paths(r.forge.home).repos)).toBe(false);
  });

  test("the runners refuse to mount the control folder, a folder in it, or one containing it", async () => {
    const home = join(tempDir(), ".forge");
    mkdirSync(join(home, "secrets"), { recursive: true });
    for (const runner of [new FakeRunner([home]), new SbxRunner([home], "/nonexistent/sbx")]) {
      for (const mount of [home, join(home, "secrets"), join(home, "..")]) {
        await expect(runner.start({ name: "forge-run-1", mount, egress: [], cpus: 1, memoryGb: 1, env: {} })).rejects.toBeInstanceOf(SandboxSpecError);
      }
    }
  });

  test("run folders can't be configured inside the control folder", () => {
    const home = join(tempDir(), ".forge");
    expect(() => parseConfig(`control: local\ntoken_source: file\nruns_dir: ${home}/runs\n`, "config.yaml", home)).toThrow(ConfigError);
    expect(() => parseConfig(`control: local\ntoken_source: file\nruns_dir: ${home}\n`, "config.yaml", home)).toThrow(ConfigError);
  });

  describe.skipIf(!INTEGRATION)("in a real sandbox", () => {
    // Stands in for ~/.forge, which may not exist yet on the machine running this.
    const probe = join(homedir(), `.forge-security-probe-${process.pid}`);
    afterAll(() => rmSync(probe, { recursive: true, force: true }));

    test("a folder in the host user's home that wasn't mounted can't be seen", async () => {
      mkdirSync(probe);
      writeFileSync(join(probe, "token"), "not for the sandbox");
      const runner = new SbxRunner([probe]);
      const name = `forge-sec-${process.pid}`;
      try {
        const box = await runner.start({ name, mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {} });
        const h = box.exec(["sh", "-c", `test -e '${probe}' || test -e '${join(probe, "token")}'`]);
        for await (const _ of h.lines) void _;
        expect(await h.exited).not.toBe(0);
      } finally {
        await runner.stop(name);
      }
    }, 180_000);
  });
});
