import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { update, type UpdateDeps } from "../../src/commands/update";
import { openState } from "../../src/core/db";
import type { Health } from "../../src/core/health";
import { CONFIG_YAML } from "../../src/core/templates";
import { addTicket } from "../../src/core/tickets";
import { capture, tempDir } from "../helpers";

const script = (version: string) => `#!/bin/sh\necho ${version}\n`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const HEALTHY: Health = { version: "0.1.0", ready: true, ok: true, checks: ["app", "sandbox", "github", "model"].map((name) => ({ name: name as Health["checks"][number]["name"], ok: true, detail: "" })) };

/** An installed forge 0.0.1, Forge's home with a state.db, and a release v0.1.0 to update to. */
function setup(over: Partial<UpdateDeps> & { sums?: string; startFails?: boolean } = {}) {
  const root = tempDir();
  const binary = join(root, "bin", "forge");
  mkdirSync(join(root, "bin"));
  writeFileSync(binary, script("0.0.1"), { mode: 0o755 });
  const home = join(root, "home");
  mkdirSync(join(home, ".forge"), { recursive: true });
  writeFileSync(join(home, ".forge", "config.yaml"), CONFIG_YAML);
  const db = openState(join(home, ".forge"));
  addTicket(db, { project: "toy", title: "kept across the update" });
  db.close();
  const calls: string[] = [];
  const release = script("0.1.0");
  const deps: UpdateDeps = {
    isRoot: () => true,
    lookup: (user) => ({ user, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, group: user, home }),
    systemctl: (args) => {
      calls.push(args.join(" "));
      return { code: over.startFails === true && args[0] === "start" ? 1 : 0, out: "" };
    },
    binary,
    asset: "forge-linux-x64",
    download: async () => ({ binary: new TextEncoder().encode(release), sums: over.sums ?? `${sha(release)}  forge-linux-x64\n${sha("x")}  forge-darwin-arm64\n`, prerelease: false }),
    versionOf: (file) => {
      const p = Bun.spawnSync([file, "version"], { stdout: "pipe" });
      return p.exitCode === 0 ? p.stdout.toString().trim() : null;
    },
    health: async () => HEALTHY,
    sleep: async () => {},
    healthWaitMs: 15_000,
    ...over,
  };
  return { root, binary, home, calls, deps };
}

describe("forge update", () => {
  test("checks, drains, backs up, installs beside the old binary and restarts", async () => {
    const s = setup();
    const io = capture();
    expect(await update(["v0.1.0"], io, s.deps)).toBe(0);
    expect(s.calls).toEqual(["is-enabled forge.service", "stop forge.service", "start forge.service"]);
    expect(io.stdout).toContain("health check passed: app, sandbox, github, model");
    expect(readFileSync(s.binary, "utf8")).toBe(script("0.1.0"));
    expect(readFileSync(`${s.binary}.0.0.1`, "utf8")).toBe(script("0.0.1"));
    const backup = join(s.home, ".forge", "state.db.before-v0.1.0");
    expect(existsSync(backup)).toBe(true);
    const { Database } = await import("bun:sqlite");
    const b = new Database(backup, { readonly: true });
    expect(b.query("SELECT title FROM tickets").all()).toEqual([{ title: "kept across the update" }]);
    b.close();
    expect(io.stdout.at(-1)).toBe(`to put the old one back: sudo mv ${s.binary}.0.0.1 ${s.binary} && sudo systemctl restart forge.service`);
  });

  test("a checksum mismatch changes nothing", async () => {
    const s = setup({ sums: `${sha("something else")}  forge-linux-x64\n` });
    const io = capture();
    expect(await update(["v0.1.0"], io, s.deps)).toBe(1);
    expect(io.stderr.join("")).toContain("nothing was changed");
    expect(s.calls).toEqual([]);
    expect(readFileSync(s.binary, "utf8")).toBe(script("0.0.1"));
  });

  test("a binary that reports another version changes nothing", async () => {
    const s = setup({ versionOf: () => "0.0.9" });
    const io = capture();
    expect(await update(["v0.1.0"], io, s.deps)).toBe(1);
    expect(io.stderr.join("")).toContain("says it's 0.0.9, not 0.1.0");
    expect(s.calls).toEqual([]);
  });

  test("if the service won't start, the old binary goes back", async () => {
    const s = setup({ startFails: true });
    const io = capture();
    expect(await update(["v0.1.0"], io, s.deps)).toBe(1);
    expect(io.stderr.join("\n")).toContain("systemctl start failed");
    expect(readFileSync(s.binary, "utf8")).toBe(script("0.0.1"));
  });

  test("a failing health check rolls back by itself: the old binary and state.db as they were before", async () => {
    const state = (s: { home: string }) => join(s.home, ".forge", "state.db");
    const s = setup({
      health: async () => {
        // The new release has already changed state.db, as a migration would.
        const db = openState(join(s.home, ".forge"));
        addTicket(db, { project: "toy", title: "written by the new release" });
        db.close();
        return { ...HEALTHY, ok: false, checks: [...HEALTHY.checks.slice(0, 1), { name: "sandbox", ok: false, detail: "a check sandbox didn't start: no images" }] };
      },
    });
    const io = capture();
    expect(await update(["v0.1.0"], io, s.deps)).toBe(1);
    expect(io.stderr.join("\n")).toContain("its health check failed: sandbox: a check sandbox didn't start: no images; rolling back to forge 0.0.1");
    expect(s.calls).toEqual(["is-enabled forge.service", "stop forge.service", "start forge.service", "stop forge.service", "start forge.service"]);
    expect(readFileSync(s.binary, "utf8")).toBe(script("0.0.1"));
    const { Database } = await import("bun:sqlite");
    const db = new Database(state(s), { readonly: true });
    expect(db.query("SELECT title FROM tickets").all()).toEqual([{ title: "kept across the update" }]);
    db.close();
  });

  test("a health check that never passes in time rolls back too", async () => {
    let asked = 0;
    const s = setup({ health: async () => (++asked, null), healthWaitMs: 10_000 });
    const io = capture();
    expect(await update(["v0.1.0"], io, s.deps)).toBe(1);
    expect(io.stderr.join("\n")).toContain("no passing health check within 0 minutes (it didn't answer)");
    expect(asked).toBe(3);
    expect(readFileSync(s.binary, "utf8")).toBe(script("0.0.1"));
  });

  test("a pre-release isn't installed: it's for trying out first", async () => {
    const s = setup();
    const io = capture();
    const pre = { ...s.deps, download: async (t: string, a: string, k: string | undefined) => ({ ...(await s.deps.download(t, a, k)), prerelease: true }) };
    expect(await update(["v0.1.0"], io, pre)).toBe(1);
    expect(io.stderr.join("")).toContain("is a pre-release");
    expect(s.calls).toEqual([]);
    expect(readFileSync(s.binary, "utf8")).toBe(script("0.0.1"));
  });

  test("needs root, a release tag, and an installed binary", async () => {
    const s = setup();
    expect(await update(["v0.1.0"], capture(), { ...s.deps, isRoot: () => false })).toBe(1);
    expect(await update(["latest"], capture(), s.deps)).toBe(1);
    expect(await update(["v0.1.0"], capture(), { ...s.deps, binary: null })).toBe(1);
    expect(readFileSync(s.binary, "utf8")).toBe(script("0.0.1"));
  });
});
