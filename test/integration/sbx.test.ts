/**
 * SbxRunner against real Docker Sandboxes. Runs only with FORGE_INTEGRATION=1,
 * on a machine set up as in docs/sbx-notes.md (validator).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { forgeHome } from "../../src/core/paths";
import type { ExecHandle, Sandbox } from "../../src/runner/runner";
import { SbxRunner } from "../../src/runner/sbx";
import { tempDir } from "../helpers";
import { runnerContract } from "../runner/contract";

const ON = process.env.FORGE_INTEGRATION === "1";
const SLOW = 180_000;

runnerContract("SbxRunner (real sbx)", () => {
  const forbidden = join(tempDir(), ".forge");
  return { runner: new SbxRunner([forbidden]), forbidden };
}, SLOW, !ON);

async function run(h: ExecHandle): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  for await (const l of h.lines) lines.push(l.line);
  return { code: await h.exited, out: lines.join("\n") };
}

describe.skipIf(!ON)("SbxRunner on validator", () => {
  const runner = new SbxRunner([forgeHome()]);
  const name = `forge-itest-${process.pid}`;
  const mount = join(tempDir(), "run");
  // Stands in for ~/.forge in case it doesn't exist yet on this machine.
  const probe = join(homedir(), `.forge-probe-${process.pid}`);
  let box: Sandbox;

  beforeAll(async () => {
    await runner.preflight();
    mkdirSync(mount);
    mkdirSync(probe);
    writeFileSync(join(probe, "secret"), "must not be visible\n");
  });
  afterAll(async () => {
    await runner.stop(name);
    rmSync(probe, { recursive: true, force: true });
  });

  test("starts a sandbox, runs echo, and hides the control folder and home", async () => {
    box = await runner.start({ name, mount, egress: ["github.com"], cpus: 2, memoryGb: 4, env: {} });
    expect(await run(box.exec(["echo", "hello"]))).toEqual({ code: 0, out: "hello" });
    for (const p of [forgeHome(), probe, join(probe, "secret")]) {
      expect((await run(box.exec(["sh", "-c", `test -e '${p}'`]))).code).not.toBe(0);
    }
  }, SLOW);

  test("files the sandbox writes are readable and removable on the host", async () => {
    expect((await run(box.exec(["sh", "-c", "mkdir -p sub && echo from-sandbox > sub/out.txt"]))).code).toBe(0);
    const file = join(mount, "sub", "out.txt");
    console.log(`file written in the sandbox: uid ${statSync(file).uid}, Forge runs as uid ${process.getuid?.()}`);
    expect(readFileSync(file, "utf8")).toBe("from-sandbox\n");
    rmSync(join(mount, "sub"), { recursive: true });
  }, SLOW);

  test("only allowlisted hosts are reachable", async () => {
    const box = await runner.start({ name: `${name}-net`, mount: tempDir(), egress: ["github.com"], cpus: 1, memoryGb: 1, env: {} });
    try {
      const curl = (url: string) => run(box.exec(["sh", "-c", `curl -sS -m 10 -o /dev/null ${url}`]));
      expect((await curl("https://github.com")).code).toBe(0);
      expect((await curl("https://example.com")).code).not.toBe(0);
    } finally {
      await runner.stop(`${name}-net`);
    }
  }, SLOW);

  test("stop destroys the sandbox", async () => {
    await runner.stop(name);
    expect(await runner.list()).not.toContain(name);
  }, SLOW);
});
