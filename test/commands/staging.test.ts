import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { install, uninstall, type ServiceDeps } from "../../src/commands/service";
import { update, type UpdateDeps } from "../../src/commands/update";
import { parseConfig } from "../../src/core/config";
import { openState } from "../../src/core/db";
import { runTicket } from "../../src/core/flow";
import { CONFIG_YAML } from "../../src/core/templates";
import { FakeAgent } from "../../src/agents/fake";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { ownsSandbox, sandboxName } from "../../src/runner/runner";
import { makeToyForge } from "../fixtures";
import { capture, tempDir } from "../helpers";

const STAGING_CONFIG = CONFIG_YAML.replace("admin_port: 7420", "admin_port: 7421") + "instance: staging\n";

describe("two Forges on one machine", () => {
  test("their sandboxes are named apart, and each owns only its own", () => {
    expect(sandboxName("production", "run", 3)).toBe("forge-run-3");
    expect(sandboxName("staging", "check", 3)).toBe("forge-staging-check-3");
    expect(sandboxName("staging", "health")).toBe("forge-staging-health");
    expect(["forge-run-3", "forge-check-4", "forge-health"].every((n) => ownsSandbox("production", n) && !ownsSandbox("staging", n))).toBe(true);
    expect(["forge-staging-run-3", "forge-staging-health"].every((n) => ownsSandbox("staging", n) && !ownsSandbox("production", n))).toBe(true);
    expect(ownsSandbox("production", "forge-run-3x")).toBe(false);
  });

  test("config.yaml says which one it is", () => {
    const home = tempDir();
    expect(parseConfig(CONFIG_YAML, "config.yaml", home).instance).toBe("production");
    expect(parseConfig(STAGING_CONFIG, "config.yaml", home).instance).toBe("staging");
    expect(() => parseConfig(`${CONFIG_YAML}instance: dev\n`, "config.yaml", home)).toThrow('"instance": must be "production" or "staging"');
  });

  test("a staging Forge's runs use its own sandbox names", async () => {
    const s = await makeToyForge({ accept: "true" });
    const runner = new FakeRunner([s.home]);
    const done = { version: 2, stage: "implement", outcome: "success", summary: "Done." };
    const agent = new FakeAgent({ script: "cd site && echo x > x.txt && git add x.txt && git commit -qm x", result: done });
    await runTicket({ db: s.db, home: s.home, config: { ...s.config, instance: "staging" }, runner, agent, github: new FakeGitHubClient() }, s.ticketId);
    expect(runner.started.map((sp) => sp.name.replace(/\d+$/, "N"))).toEqual(["forge-staging-run-N", "forge-staging-check-N"]);
  });
});

describe("forge install --staging", () => {
  function deps(staging = STAGING_CONFIG) {
    const unitDir = tempDir();
    const home = tempDir();
    const bin = join(tempDir(), "forge");
    writeFileSync(bin, "#!/bin/sh\necho 0.1.0\n", { mode: 0o755 });
    for (const [dir, text] of [[".forge", CONFIG_YAML], [".forge-staging", staging]] as const) {
      mkdirSync(join(home, dir));
      writeFileSync(join(home, dir, "config.yaml"), text);
    }
    const calls: string[][] = [];
    const d: ServiceDeps = {
      unitDir,
      systemctl: (args) => (calls.push(args), { code: 0, out: "" }),
      lookup: (user) => ({ user, uid: 1001, gid: 1001, group: user, home }),
      isRoot: () => true,
      command: [bin],
    };
    return { d, calls, unitDir, home, bin };
  }

  test("installs a second unit with its own data folder and its own copy of the binary", async () => {
    const t = deps();
    const io = capture();
    expect(await install(["--staging"], io, t.d)).toBe(0);
    const unit = readFileSync(join(t.unitDir, "forge-staging.service"), "utf8");
    expect(unit).toContain(`Environment=FORGE_HOME=${join(t.home, ".forge-staging")}`);
    expect(unit).toContain(`ExecStart=${t.bin}-staging up`);
    expect(unit).toContain("Description=Forge (staging)");
    expect(readFileSync(`${t.bin}-staging`, "utf8")).toBe(readFileSync(t.bin, "utf8"));
    expect(t.calls).toEqual([["daemon-reload"], ["enable", "--now", "forge-staging.service"]]);
    expect(existsSync(join(t.unitDir, "forge.service"))).toBe(false);
  });

  test("refuses a staging config that doesn't say so, or shares the main Forge's port", async () => {
    const notStaging = deps(CONFIG_YAML.replace("admin_port: 7420", "admin_port: 7421"));
    const io = capture();
    expect(await install(["--staging"], io, notStaging.d)).toBe(1);
    expect(io.stderr.join("")).toContain('must say "instance: staging"');
    const samePort = deps(`${CONFIG_YAML}instance: staging\n`);
    const io2 = capture();
    expect(await install(["--staging"], io2, samePort.d)).toBe(1);
    expect(io2.stderr.join("")).toContain("the same as the main Forge's");
  });

  test("uninstall --staging removes only the staging unit", async () => {
    const t = deps();
    await install(["--staging"], capture(), t.d);
    writeFileSync(join(t.unitDir, "forge.service"), "main");
    expect(await uninstall(["--staging"], capture(), t.d)).toBe(0);
    expect(existsSync(join(t.unitDir, "forge-staging.service"))).toBe(false);
    expect(existsSync(join(t.unitDir, "forge.service"))).toBe(true);
  });
});

describe("forge update --staging", () => {
  const script = (v: string) => `#!/bin/sh\necho ${v}\n`;
  function setup(over: Partial<UpdateDeps> = {}) {
    const root = tempDir();
    const binary = join(root, "forge");
    writeFileSync(binary, script("0.0.1"), { mode: 0o755 });
    writeFileSync(`${binary}-staging`, script("0.0.1"), { mode: 0o755 });
    const home = join(root, "home");
    for (const [dir, text] of [[".forge", CONFIG_YAML], [".forge-staging", STAGING_CONFIG]] as const) {
      mkdirSync(join(home, dir), { recursive: true });
      writeFileSync(join(home, dir, "config.yaml"), text);
    }
    openState(join(home, ".forge-staging")).close();
    const release = script("0.1.0");
    const calls: string[] = [];
    const ports: number[] = [];
    const deps: UpdateDeps = {
      isRoot: () => true,
      lookup: (user) => ({ user, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, group: user, home }),
      systemctl: (args) => (calls.push(args.join(" ")), { code: 0, out: "" }),
      binary,
      asset: "forge-linux-x64",
      download: async () => ({ binary: new TextEncoder().encode(release), sums: `${createHash("sha256").update(release).digest("hex")}  forge-linux-x64\n`, prerelease: true }),
      versionOf: (file) => Bun.spawnSync([file]).stdout.toString().trim(),
      health: async (port) => (ports.push(port), { version: "0.1.0", ready: true, ok: true, checks: [] }),
      sleep: async () => {},
      healthWaitMs: 0,
      ...over,
    };
    return { binary, home, calls, ports, deps };
  }

  test("updates the staging binary and unit, takes a pre-release, checks staging's port, and leaves the main Forge alone", async () => {
    const s = setup();
    expect(await update(["v0.1.0", "--staging"], capture(), s.deps)).toBe(0);
    expect(readFileSync(`${s.binary}-staging`, "utf8")).toBe(script("0.1.0"));
    expect(readFileSync(s.binary, "utf8")).toBe(script("0.0.1"));
    expect(s.calls).toEqual(["is-enabled forge-staging.service", "stop forge-staging.service", "start forge-staging.service"]);
    expect(s.ports).toEqual([7421]);
    expect(existsSync(join(s.home, ".forge-staging", "state.db.before-v0.1.0"))).toBe(true);
  });

  test("needs staging installed first", async () => {
    const s = setup();
    const { rmSync } = await import("node:fs");
    rmSync(`${s.binary}-staging`);
    const io = capture();
    expect(await update(["v0.1.0", "--staging"], io, s.deps)).toBe(1);
    expect(io.stderr.join("")).toContain("forge install --staging");
  });
});
