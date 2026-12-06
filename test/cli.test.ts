import { describe, expect, test } from "bun:test";
import { main } from "../src/cli";
import pkg from "../package.json" with { type: "json" };
import { capture } from "./helpers";

describe("cli", () => {
  test("help is the default", async () => {
    const io = capture();
    expect(await main([], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("Usage: forge");
  });

  test("version prints the package version", async () => {
    const io = capture();
    expect(await main(["version"], io)).toBe(0);
    expect(io.stdout).toEqual([pkg.version]);
  });

  test("unknown commands fail", async () => {
    const io = capture();
    expect(await main(["deploy-everything"], io)).toBe(1);
  });

  test("usage is no longer a command", async () => {
    const io = capture();
    expect(await main(["usage"], io)).toBe(1);
    expect(io.stderr).toEqual(['forge: unknown command "usage". Run "forge help".']);
    const help = capture();
    await main(["help"], help);
    expect(help.stdout.join("\n")).not.toMatch(/^\s+usage\b/m);
  });
});
