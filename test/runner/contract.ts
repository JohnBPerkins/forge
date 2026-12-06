/**
 * Behaviour every Runner must have. Run against FakeRunner in `bun test` and
 * against SbxRunner in test/integration (FORGE_INTEGRATION=1).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecHandle, OutputLine, Runner, SandboxSpec } from "../../src/runner/runner";
import { tempDir } from "../helpers";

export interface ContractSetup {
  runner: Runner;
  /** A folder that must never be mountable (stands in for ~/.forge). */
  forbidden: string;
}

async function collect(h: ExecHandle): Promise<{ lines: OutputLine[]; code: number }> {
  const lines: OutputLine[] = [];
  for await (const l of h.lines) lines.push(l);
  return { lines, code: await h.exited };
}

export function runnerContract(label: string, make: () => ContractSetup, timeoutMs = 5000, skip = false): void {
  describe.skipIf(skip)(`${label} runner contract`, () => {
    const cleanup: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const c of cleanup.splice(0)) await c();
    });

    let n = 0;
    function spec(setup: ContractSetup, over: Partial<SandboxSpec> = {}): SandboxSpec {
      const mount = join(tempDir(), "run");
      mkdirSync(mount);
      // A name Forge's runners own (forge-run-<digits>), large enough not to meet a real run's id.
      const name = `forge-run-${process.pid}${String(n++).padStart(4, "0")}`;
      cleanup.push(() => setup.runner.stop(name));
      return { name, mount, egress: [], cpus: 1, memoryGb: 1, env: {}, ...over };
    }

    test("runs a command, streaming stdout and stderr separately, with its exit code", async () => {
      const s = make();
      const box = await s.runner.start(spec(s));
      const r = await collect(box.exec(["sh", "-c", "echo out; echo err >&2; exit 3"]));
      expect(r.code).toBe(3);
      expect(r.lines.filter((l) => l.stream === "stdout").map((l) => l.line)).toEqual(["out"]);
      expect(r.lines.filter((l) => l.stream === "stderr").map((l) => l.line)).toEqual(["err"]);
    }, timeoutMs);

    test("streams lines before the command exits", async () => {
      const s = make();
      const box = await s.runner.start(spec(s));
      const h = box.exec(["sh", "-c", "echo first; sleep 1; echo second"]);
      let exited = false;
      void h.exited.then(() => (exited = true));
      const it = h.lines[Symbol.asyncIterator]();
      expect((await it.next()).value).toEqual({ stream: "stdout", line: "first" });
      expect(exited).toBe(false);
      await h.exited;
    }, timeoutMs);

    test("the mount is shared both ways, and cwd is relative to it", async () => {
      const s = make();
      const sp = spec(s);
      mkdirSync(join(sp.mount, "repo"));
      writeFileSync(join(sp.mount, "repo", "in.txt"), "from host\n");
      const box = await s.runner.start(sp);
      const r = await collect(box.exec(["sh", "-c", "cat in.txt && echo from sandbox > out.txt"], { cwd: "repo" }));
      expect(r.code).toBe(0);
      expect(r.lines.map((l) => l.line)).toEqual(["from host"]);
      expect(readFileSync(join(sp.mount, "repo", "out.txt"), "utf8")).toBe("from sandbox\n");
    }, timeoutMs);

    test("commands see the sandbox env, and none of Forge's own", async () => {
      const s = make();
      process.env.FORGE_CONTRACT_SENTINEL = "host-only";
      try {
        const box = await s.runner.start(spec(s, { env: { STAGE: "implement" } }));
        const r = await collect(box.exec(["sh", "-c", 'echo "$STAGE:$EXTRA:${FORGE_CONTRACT_SENTINEL:-unset}"'], { env: { EXTRA: "x" } }));
        expect(r.lines.map((l) => l.line)).toEqual(["implement:x:unset"]);
      } finally {
        delete process.env.FORGE_CONTRACT_SENTINEL;
      }
    }, timeoutMs);

    test("stop kills running commands and removes the sandbox", async () => {
      const s = make();
      const sp = spec(s);
      const box = await s.runner.start(sp);
      expect(await s.runner.list()).toContain(sp.name);
      const h = box.exec(["sh", "-c", "sleep 60; echo never"]); // a child of the shell holds the pipes too
      const started = Date.now();
      await s.runner.stop(sp.name);
      expect(await h.exited).not.toBe(0);
      expect(Date.now() - started).toBeLessThan(timeoutMs);
      expect(await s.runner.list()).not.toContain(sp.name);
      await s.runner.stop(sp.name); // stopping twice is fine
    }, timeoutMs);

    test("refuses to mount the control folder or anything inside it", async () => {
      const s = make();
      for (const mount of [s.forbidden, join(s.forbidden, "runs")]) {
        await expect(s.runner.start(spec(s, { mount }))).rejects.toThrow("refusing to mount");
      }
      expect(existsSync(join(s.forbidden, "runs"))).toBe(false);
    }, timeoutMs);

    test("refuses a sandbox without CPU and memory caps", async () => {
      const s = make();
      await expect(s.runner.start(spec(s, { cpus: 0 }))).rejects.toThrow("CPU and memory cap");
    }, timeoutMs);
  });
}
