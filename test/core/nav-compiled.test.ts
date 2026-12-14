import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";

describe("navigation in a compiled binary", () => {
  test("the embedded tree-sitter wasm loads with nothing beside the binary", () => {
    const dir = tempDir();
    const bin = join(dir, "parse-compiled");
    const build = Bun.spawnSync(["bun", "build", "--compile", join(import.meta.dir, "../fixtures/parse-compiled.ts"), "--outfile", bin]);
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    expect(readdirSync(dir)).toEqual(["parse-compiled"]);

    const run = Bun.spawnSync([bin], { cwd: dir });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(JSON.parse(run.stdout.toString().trim())).toEqual({ name: "greet", kind: "method", role: "def", line: 2, col: 3, endLine: 4, scope: "Greeter" });
  }, 60_000);
});
