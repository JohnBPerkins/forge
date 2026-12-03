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
      // sbx's proxy answers a blocked host with HTTP 403; curl prints 000 if it can't connect at all.
      const status = async (url: string) => (await run(box.exec(["sh", "-c", `curl -s -m 10 -o /dev/null -w '%{http_code}' ${url}`]))).out.trim();
      expect(Number(await status("https://github.com"))).toBeWithin(200, 400);
      expect(["403", "000"]).toContain(await status("https://example.com"));
      expect(["403", "000"]).toContain(await status("https://api.anthropic.com"));
      // The sandbox's own allow rule mustn't make Forge's machine-wide check fail.
      console.log(Bun.spawnSync(["sbx", "policy", "ls"]).stdout.toString());
      await runner.preflight();
      const login = await run(box.exec(["sh", "-c", "test -e ~/.claude/.credentials.json && echo yes || echo no"]));
      console.log(`Claude login file in a shell (check) sandbox: ${login.out.trim()}`);
    } finally {
      await runner.stop(`${name}-net`);
    }
  }, SLOW);

  test("stop destroys the sandbox", async () => {
    await runner.stop(name);
    expect(await runner.list()).not.toContain(name);
  }, SLOW);
});
