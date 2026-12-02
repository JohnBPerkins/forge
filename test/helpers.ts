import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Io } from "../src/cli";

export function capture(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (l) => stdout.push(l), err: (l) => stderr.push(l) };
}

/** A fresh temp folder to hold a test's FORGE_HOME (at `<dir>/.forge`) and anything else. */
export function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "forge-test-")));
}
