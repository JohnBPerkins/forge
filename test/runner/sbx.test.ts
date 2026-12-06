import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RunnerBusyError } from "../../src/runner/runner";
import { defaultPolicyProblem, hasGlobalApiKey, SbxError, SbxRunner } from "../../src/runner/sbx";
import { TEMPLATES, templateFile } from "../../src/runner/templates";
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
  test("create passes the name, caps, Forge's template on its pinned kit, and the one mount, then the egress allowlist", async () => {
    const { bin, calls } = fakeSbx();
    const runner = new SbxRunner([], bin);
    const mount = tempDir();
    await runner.start({ name: "forge-run-3", mount, egress: ["api.anthropic.com", "registry.npmjs.org"], cpus: 2, memoryGb: 4, env: {}, kind: "agent" });
    expect(calls()).toEqual([
      ["create", "--name", "forge-run-3", "--cpus", "2", "--memory", "4096m", "--no-progress", "--pull", "never", "-t", TEMPLATES.agent.ref, TEMPLATES.agent.base, mount],
      ["policy", "allow", "network", "--sandbox", "forge-run-3", "api.anthropic.com,registry.npmjs.org"],
    ]);
  });

  test("a plain sandbox uses the check template, and no egress means no allow rule", async () => {
    const { bin, calls } = fakeSbx();
    await new SbxRunner([], bin).start({ name: "forge-check-3", mount: tempDir(), egress: [], cpus: 1, memoryGb: 0.5, env: {} });
    expect(calls()).toEqual([
      ["create", "--name", "forge-check-3", "--cpus", "1", "--memory", "512m", "--no-progress", "--pull", "never", "-t", TEMPLATES.plain.ref, TEMPLATES.plain.base, expect.any(String)],
    ]);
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

  test("an API key goes to sbx's secret store for that sandbox alone, on stdin, never on a command line or in its env (task 12)", async () => {
    const { bin, calls } = fakeSbx();
    const runner = new SbxRunner([], bin);
    const key = ["sk-ant-api03", "TESTKEY", "0000"].join("-");
    const box = await runner.start({ name: "forge-run-11", mount: tempDir(), egress: ["api.anthropic.com"], cpus: 1, memoryGb: 1, env: {}, kind: "agent", modelKey: key });
    expect(calls().at(-1)).toEqual(["secret", "set", "anthropic", "--sandbox", "forge-run-11", "--force"]);
    const state = bin.slice(0, -"/sbx".length);
    expect(JSON.parse(readFileSync(join(state, "secrets.json"), "utf8"))).toEqual({ "forge-run-11": key });
    await box.exec(["true"]).exited;
    expect(JSON.stringify(calls())).not.toContain(key);
    // Stopping it takes the key away first.
    await runner.stop("forge-run-11");
    expect(calls().slice(-2)).toEqual([
      ["secret", "rm", "anthropic", "--sandbox", "forge-run-11", "--force"],
      ["rm", "--force", "forge-run-11"],
    ]);
    expect(JSON.parse(readFileSync(join(state, "secrets.json"), "utf8"))).toEqual({});
  });

  test("a sandbox on the subscription gets no key", async () => {
    const { bin, calls } = fakeSbx();
    await new SbxRunner([], bin).start({ name: "forge-run-12", mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {}, kind: "agent" });
    expect(calls().some((c) => c[0] === "secret")).toBe(false);
  });

  test("preflight refuses a machine-wide Anthropic API key, which would move every subscription project onto the API", async () => {
    await expect(new SbxRunner([], fakeSbx("FAKE_SBX_TEMPLATES=all FAKE_SBX_GLOBAL_ANTHROPIC=key").bin).preflight()).rejects.toThrow("machine-wide Anthropic API key");
  });

  test("preflight accepts the subscription login, which sbx keeps as a machine-wide anthropic secret", async () => {
    // The fake prints validator's real `sbx secret ls --json` by default: the login, "(oauth configured)".
    await new SbxRunner([], fakeSbx("FAKE_SBX_TEMPLATES=all").bin).preflight();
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

  test("the main Forge and a staging one each list only their own sandboxes", async () => {
    const { bin } = fakeSbx();
    const main = new SbxRunner([], bin);
    const staging = new SbxRunner([], bin, undefined, "staging");
    await main.start({ name: "forge-run-6", mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {} });
    await staging.start({ name: "forge-staging-run-6", mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {} });
    expect(await main.list()).toEqual(["forge-run-6"]);
    expect(await staging.list()).toEqual(["forge-staging-run-6"]);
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

  test("Docker Hub's pull limit on create is a RunnerBusyError, not an SbxError", async () => {
    const { bin } = fakeSbx("FAKE_SBX_PULL_LIMIT=1");
    const p = new SbxRunner([], bin).start({ name: "forge-run-9", mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {} });
    await expect(p).rejects.toBeInstanceOf(RunnerBusyError);
    await expect(p).rejects.toThrow("pull limit");
  });

  test("preflight explains a missing login", async () => {
    const { bin } = fakeSbx("FAKE_SBX_LOGGED_OUT=1");
    await expect(new SbxRunner([], bin).preflight()).rejects.toThrow('run "sbx login" and "sbx policy init deny-all"');
  });

  test("preflight passes on a deny-all machine with the templates loaded", async () => {
    await new SbxRunner([], fakeSbx("FAKE_SBX_TEMPLATES=all").bin).preflight();
  });

  test("preflight loads a missing template from its tar, fetching the tar if it isn't there", async () => {
    const { bin, calls } = fakeSbx();
    const dir = tempDir();
    writeFileSync(join(dir, templateFile(TEMPLATES.agent)), "tar");
    const fetched: string[] = [];
    const fetch = async (file: string, dest: string) => {
      fetched.push(file);
      writeFileSync(dest, "tar");
    };
    await new SbxRunner([], bin, { dir, fetch }).preflight();
    expect(fetched).toEqual([templateFile(TEMPLATES.plain)]);
    expect(calls().filter((c) => c[1] === "load")).toEqual([
      ["template", "load", join(dir, templateFile(TEMPLATES.agent))],
      ["template", "load", join(dir, templateFile(TEMPLATES.plain))],
    ]);
    // Loaded now, so the next preflight loads nothing.
    await new SbxRunner([], bin, { dir, fetch }).preflight();
    expect(calls().filter((c) => c[1] === "load")).toHaveLength(2);
  });

  test("preflight says how to get a template it can't find", async () => {
    await expect(new SbxRunner([], fakeSbx().bin).preflight()).rejects.toThrow('run "bun run templates --load"');
    await expect(new SbxRunner([], fakeSbx().bin, { dir: tempDir() }).preflight()).rejects.toThrow("doesn't exist");
  });

  test("preflight refuses a machine whose default policy lets sandboxes out", async () => {
    const open = "\n  POLICY  SOURCE  APPLIES TO  SUMMARY\n  default-balanced   local    all          network: 40 allow; deny when no rule decides\n";
    await expect(new SbxRunner([], fakeSbx(`FAKE_SBX_POLICY_TABLE='${open}'`).bin).preflight()).rejects.toThrow(
      'sbx policy "default-balanced" allows network hosts for every sandbox',
    );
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

describe("hasGlobalApiKey", () => {
  /** `sudo -u forge sbx secret ls --json` on validator, 2026-12-06: the subscription login only. */
  const VALIDATOR = `{
  "secrets": [
    {
      "scope": "global",
      "type": "service",
      "name": "anthropic",
      "secret": "(oauth configured)"
    }
  ],
  "custom_secrets": [],
  "shadowed_services": [],
  "env_only_count": 0
}`;
  const withSecret = (secret: string, scope = "global") => JSON.stringify({ secrets: [{ scope, type: "service", name: "anthropic", secret }], custom_secrets: [] });

  test("the subscription login alone is fine, as is nothing at all", () => {
    expect(hasGlobalApiKey(VALIDATOR)).toBe(false);
    expect(hasGlobalApiKey(JSON.stringify({ secrets: [], custom_secrets: [] }))).toBe(false);
  });

  test("a machine-wide key counts, whatever sbx shows for it; a sandbox's own key doesn't", () => {
    expect(hasGlobalApiKey(withSecret("sk-ant-a...WXYZ"))).toBe(true);
    expect(hasGlobalApiKey(withSecret("(api key configured)"))).toBe(true);
    expect(hasGlobalApiKey(withSecret("sk-ant-a...WXYZ", "sandbox:forge-run-1"))).toBe(false);
  });

  test("output it can't read counts, so the check fails safe", () => {
    expect(hasGlobalApiKey("not json")).toBe(true);
    expect(hasGlobalApiKey(JSON.stringify({ secrets: "?" }))).toBe(true);
  });
});

describe("defaultPolicyProblem", () => {
  const head = "  POLICY             SOURCE   APPLIES TO   SUMMARY\n";
  const denyAll = "  default-deny-all   local    all          network: deny when no rule decides\n";
  const files = "  local-policy       local    all          filesystem read: 1 allow; filesystem write: 1 allow\n";

  test("deny-all with no machine-wide network rules is fine", () => {
    expect(defaultPolicyProblem(head + denyAll + files)).toBeNull();
  });

  test("a rule for one sandbox doesn't count", () => {
    expect(defaultPolicyProblem(`${head}${denyAll}  local   local   forge-run-3   network: 1 allow\n`)).toBeNull();
  });

  test("no deny-all default", () => {
    expect(defaultPolicyProblem(head + files)).toBe("the machine's default network policy isn't deny-all");
  });

  test("a machine-wide allow on top of deny-all", () => {
    expect(defaultPolicyProblem(`${head}${denyAll}  extra   local   all   network: 2 allow\n`)).toBe('sbx policy "extra" allows network hosts for every sandbox');
  });

  test("output it can't read counts as a problem", () => {
    expect(defaultPolicyProblem("")).not.toBeNull();
    expect(defaultPolicyProblem("something else entirely")).not.toBeNull();
  });
});
