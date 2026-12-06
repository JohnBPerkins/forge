/**
 * Phase 4 task 12: an Anthropic API key never reaches a sandbox's
 * environment, command lines or files. Forge hands it to sbx's secret store,
 * scoped to the one agent sandbox, on stdin; sbx's proxy adds it to requests
 * to Anthropic. Check sandboxes never get it.
 *
 * On fake sandboxes: sbx checks a key with Anthropic when it's set, so a
 * dummy key can't go through a real one. Validator's run of
 * test/integration/claude.test.ts on an API-key project covers the real
 * proxy (docs/sbx-notes.md, Model credential).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ticketEvents } from "../../src/core/events";
import { SbxRunner } from "../../src/runner/sbx";
import { tempDir } from "../helpers";
import { COMMIT_HELLO, runWith, SUCCESS } from "./harness";

const KEY = ["sk-ant-api03", "SecuritySuiteModelKey", "0123456789"].join("-");

/** Files under `dir` holding the key. */
function filesWithKey(dir: string): string[] {
  const out = Bun.spawnSync(["grep", "-rl", "--", KEY, dir], { stderr: "ignore" });
  return out.stdout.toString().split("\n").filter((l) => l !== "");
}

describe("an API key never reaches a sandbox (task 12)", () => {
  test("not in any sandbox's environment, commands or files, nor the run folder or Forge's log; only the agent sandbox's spec carries it", async () => {
    const r = await runWith({ script: `${COMMIT_HELLO} && cd .. && env > .observed-env.txt`, result: SUCCESS }, { modelKey: KEY, fake: true });
    expect(r.outcome.state).toBe("done");
    const [agent, check] = r.runner.started;
    expect(agent!.modelKey).toBe(KEY);
    expect(check!.modelKey).toBeUndefined();
    for (const spec of r.runner.started) expect(JSON.stringify({ ...spec, modelKey: undefined })).not.toContain(KEY);
    for (const e of r.runner.execs) expect(JSON.stringify({ argv: e.argv, env: e.env })).not.toContain(KEY);
    const seen = r.runner.snapshots.get(agent!.name) as string;
    expect(readFileSync(join(seen, ".observed-env.txt"), "utf8")).toContain("PATH=");
    expect(filesWithKey(seen)).toEqual([]);
    expect(filesWithKey(r.forge.config.runs_dir)).toEqual([]);
    expect(JSON.stringify(ticketEvents(r.forge.db, r.forge.ticketId))).not.toContain(KEY);
  });

  test("the sbx runner passes it to sbx on stdin, scoped to the sandbox, and never on a command line", async () => {
    const state = tempDir();
    const bin = join(state, "sbx");
    writeFileSync(bin, `#!/bin/sh\nFAKE_SBX_STATE='${state}' exec bun '${join(import.meta.dir, "..", "runner", "fake-sbx.ts")}' "$@"\n`, { mode: 0o755 });
    const runner = new SbxRunner([], bin);
    await runner.start({ name: "forge-run-1", mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {}, kind: "agent", modelKey: KEY });
    await runner.stop("forge-run-1");
    const calls = readFileSync(join(state, "calls.jsonl"), "utf8");
    expect(calls).not.toContain(KEY);
    expect(calls).toContain(JSON.stringify(["secret", "set", "anthropic", "--sandbox", "forge-run-1", "--force"]));
    // Scoped to the sandbox, and gone with it.
    expect(JSON.parse(readFileSync(join(state, "secrets.json"), "utf8"))).toEqual({});
  });
});
