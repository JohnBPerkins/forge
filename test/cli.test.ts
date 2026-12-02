import { describe, expect, test } from "bun:test";
import { main, type Io } from "../src/cli";
import pkg from "../package.json" with { type: "json" };

function capture(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (l) => stdout.push(l), err: (l) => stderr.push(l) };
}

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

  test("planned commands point at their task", async () => {
    const io = capture();
    expect(await main(["init"], io)).toBe(2);
    expect(io.stderr.join("")).toContain("task 1");
  });

  test("unknown commands fail", async () => {
    const io = capture();
    expect(await main(["deploy-everything"], io)).toBe(1);
  });
});
