import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256, sumsFile, TARGETS } from "../../scripts/release";
import { tempDir } from "../helpers";

test("SHA256SUMS lines are in the format sha256sum -c reads", () => {
  const f = join(tempDir(), "forge-linux-x64");
  writeFileSync(f, "binary");
  const sum = sha256(f);
  expect(sum).toMatch(/^[0-9a-f]{64}$/);
  expect(sumsFile([{ name: "forge-linux-x64", sha: sum }])).toBe(`${sum}  forge-linux-x64\n`);
});

test("validator's platform is among the release targets", () => {
  expect(TARGETS.map((t) => t.name)).toContain("forge-linux-x64");
});
