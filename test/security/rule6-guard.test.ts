/**
 * AGENTS.md rule 6: security tests are not deleted or skipped to make a change
 * pass. This compares test/security/ with MANIFEST, the checked-in list of
 * files and how many tests each holds, so removing or skipping a security test
 * also means editing MANIFEST, in plain sight in the PR.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = import.meta.dir;

/** `test(` and `test.each(` calls in a file; a test.each counts once, and a regex's `.test(` doesn't count. */
export function countTests(source: string): number {
  return (source.match(/(?<![.\w])test(?:\.each)?\(/g) ?? []).length;
}

function manifest(): Map<string, number> {
  const entries = readFileSync(join(DIR, "MANIFEST"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => {
      const [file, count] = l.split(/\s+/);
      return [file as string, Number(count)] as const;
    });
  return new Map(entries);
}

const files = () => readdirSync(DIR).filter((f) => f.endsWith(".test.ts")).sort();

describe("rule 6: security tests aren't deleted or skipped", () => {
  test("the files in test/security match MANIFEST", () => {
    expect(files()).toEqual([...manifest().keys()].sort());
  });

  test("each file still has the number of tests MANIFEST records", () => {
    for (const [file, count] of manifest()) {
      expect({ file, tests: countTests(readFileSync(join(DIR, file), "utf8")) }).toEqual({ file, tests: count });
    }
  });

  test("nothing is skipped, marked todo or focused, except tests that need a real sandbox", () => {
    for (const file of files()) {
      const source = readFileSync(join(DIR, file), "utf8");
      for (const m of source.matchAll(/\.(skip|todo|only|skipIf|if|todoIf|failing)\b(\([^)]*\))?/g)) {
        expect({ file, found: m[0] }).toEqual({ file, found: ".skipIf(!INTEGRATION)" });
      }
    }
  });

  test("every rule in AGENTS.md has a test file", () => {
    for (const n of [1, 2, 3, 4, 5, 6]) expect(files().some((f) => f.startsWith(`rule${n}-`))).toBe(true);
  });

  test("the guard counts what it should", () => {
    expect(countTests('test("a", () => {});\ntest.each([1, 2])("b %p", () => {});\n/x/.test(y); // a test( in a comment counts too')).toBe(3);
  });
});
