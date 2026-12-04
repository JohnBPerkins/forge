import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { update, type UpdateDeps } from "../../src/commands/update";
import { openState } from "../../src/core/db";
import { addTicket } from "../../src/core/tickets";
import { capture, tempDir } from "../helpers";

const script = (version: string) => `#!/bin/sh\necho ${version}\n`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** An installed forge 0.0.1, Forge's home with a state.db, and a release v0.1.0 to update to. */
function setup(over: Partial<UpdateDeps> & { sums?: string; startFails?: boolean } = {}) {
  const root = tempDir();
  const binary = join(root, "bin", "forge");
  mkdirSync(join(root, "bin"));
  writeFileSync(binary, script("0.0.1"), { mode: 0o755 });
  const home = join(root, "home");
  mkdirSync(join(home, ".forge"), { recursive: true });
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
    download: async () => ({ binary: new TextEncoder().encode(release), sums: over.sums ?? `${sha(release)}  forge-linux-x64\n${sha("x")}  forge-darwin-arm64\n` }),
    versionOf: (file) => {
      const p = Bun.spawnSync([file, "version"], { stdout: "pipe" });
      return p.exitCode === 0 ? p.stdout.toString().trim() : null;
    },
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

  test("if the service won't start, it says how to put the old binary back", async () => {
    const s = setup({ startFails: true });
    const io = capture();
    expect(await update(["v0.1.0"], io, s.deps)).toBe(1);
    expect(io.stderr.at(-1)).toBe(`to put the old one back: sudo mv ${s.binary}.0.0.1 ${s.binary} && sudo systemctl start forge.service`);
  });

  test("needs root, a release tag, and an installed binary", async () => {
    const s = setup();
    expect(await update(["v0.1.0"], capture(), { ...s.deps, isRoot: () => false })).toBe(1);
    expect(await update(["latest"], capture(), s.deps)).toBe(1);
    expect(await update(["v0.1.0"], capture(), { ...s.deps, binary: null })).toBe(1);
    expect(readFileSync(s.binary, "utf8")).toBe(script("0.0.1"));
  });
});
