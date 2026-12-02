import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SbxError, SbxRunner } from "../../src/runner/sbx";
import { tempDir } from "../helpers";
import { runnerContract } from "./contract";

const FAKE = join(import.meta.dir, "fake-sbx.ts");

/** A fake `sbx` with its own state folder, and a way to read back the calls it got. */
function fakeSbx(extraEnv = "") {
  const state = tempDir();
  const bin = join(state, "sbx");
  writeFileSync(bin, `#!/bin/sh\nFAKE_SBX_STATE='${state}' ${extraEnv} exec bun '${FAKE}' "$@"\n`, { mode: 0o755 });
  const calls = (): string[][] =>
    readFileSync(join(state, "calls.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as string[]);
  return { bin, calls };
}

runnerContract("SbxRunner (fake sbx)", () => {
  const forbidden = join(tempDir(), ".forge");
  return { runner: new SbxRunner([forbidden], fakeSbx().bin), forbidden };
});

describe("SbxRunner commands", () => {
  test("create passes the name, caps, kit and the one mount, then the egress allowlist", async () => {
    const { bin, calls } = fakeSbx();
    const runner = new SbxRunner([], bin);
    const mount = tempDir();
    await runner.start({ name: "forge-run-3", mount, egress: ["api.anthropic.com", "registry.npmjs.org"], cpus: 2, memoryGb: 4, env: {}, kind: "agent" });
    expect(calls()).toEqual([
      ["create", "--name", "forge-run-3", "--cpus", "2", "--memory", "4096m", "--no-progress", "claude", mount],
      ["policy", "allow", "network", "--sandbox", "forge-run-3", "api.anthropic.com,registry.npmjs.org"],
    ]);
  });

  test("a plain sandbox uses the shell kit, and no egress means no allow rule", async () => {
    const { bin, calls } = fakeSbx();
    await new SbxRunner([], bin).start({ name: "forge-check-3", mount: tempDir(), egress: [], cpus: 1, memoryGb: 0.5, env: {} });
    expect(calls()).toEqual([["create", "--name", "forge-check-3", "--cpus", "1", "--memory", "512m", "--no-progress", "shell", expect.any(String)]]);
  });

  test("exec runs in the mount's absolute path with the sandbox env", async () => {
    const { bin, calls } = fakeSbx();
    const mount = tempDir();
    const box = await new SbxRunner([], bin).start({ name: "forge-run-4", mount, egress: [], cpus: 1, memoryGb: 1, env: { STAGE: "implement" } });
    await box.exec(["true"], { cwd: "repo", env: { X: "1" } }).exited.catch(() => {});
    expect(calls().at(-1)).toEqual(["exec", "-w", join(mount, "repo"), "-e", "STAGE=implement", "-e", "X=1", "forge-run-4", "--", "true"]);
    await box.exec(["id"], { root: true }).exited.catch(() => {});
    expect(calls().at(-1)).toEqual(["exec", "-w", mount, "-u", "root", "-e", "STAGE=implement", "forge-run-4", "--", "id"]);
  });

  test("stop removes with --force, and stopping a missing sandbox is fine", async () => {
    const { bin, calls } = fakeSbx();
    const runner = new SbxRunner([], bin);
    await runner.start({ name: "forge-run-5", mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {} });
    await runner.stop("forge-run-5");
    expect(calls().at(-1)).toEqual(["rm", "--force", "forge-run-5"]);
    await runner.stop("forge-run-5");
    expect(calls().at(-1)).toEqual(["ls", "--json"]);
  });

  test("list only reports Forge's sandboxes", async () => {
    const { bin } = fakeSbx();
    const runner = new SbxRunner([], bin);
    const other = new SbxRunner([], bin);
    await runner.start({ name: "forge-run-6", mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {} });
    // A sandbox someone made by hand, not through Forge.
    Bun.spawnSync([bin, "create", "--name", "claude-myproject", "claude", tempDir()]);
    expect(await other.list()).toEqual(["forge-run-6"]);
  });

  test("a sandbox whose allowlist can't be set is removed again", async () => {
    const { bin, calls } = fakeSbx("FAKE_SBX_FAIL_POLICY=1");
    const runner = new SbxRunner([], bin);
    await expect(
      runner.start({ name: "forge-run-7", mount: tempDir(), egress: ["github.com"], cpus: 1, memoryGb: 1, env: {} }),
    ).rejects.toThrow("policy: invalid host");
    expect(calls().at(-1)).toEqual(["rm", "--force", "forge-run-7"]);
    expect(await runner.list()).toEqual([]);
  });

  test("preflight explains a missing login", async () => {
    const { bin } = fakeSbx("FAKE_SBX_LOGGED_OUT=1");
    await expect(new SbxRunner([], bin).preflight()).rejects.toThrow('run "sbx login" and "sbx policy init deny-all"');
  });

  test("preflight explains a missing sbx", async () => {
    await expect(new SbxRunner([], "/nonexistent/sbx").preflight()).rejects.toBeInstanceOf(SbxError);
  });

  test("refuses a mount that doesn't exist, before calling sbx", async () => {
    const { bin } = fakeSbx();
    await expect(
      new SbxRunner([], bin).start({ name: "forge-run-8", mount: join(tempDir(), "nope"), egress: [], cpus: 1, memoryGb: 1, env: {} }),
    ).rejects.toThrow("doesn't exist");
  });
});
