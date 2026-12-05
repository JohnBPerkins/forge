/**
 * AGENTS.md rule 1: sandboxes never hold GitHub write credentials. Only the
 * Forge process pushes; no token goes into a sandbox's environment, files or
 * mounts.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClaudeCodeAdapter, MANAGED_SETTINGS_TEXT } from "../../src/agents/claude-code";
import { tempDir } from "../helpers";
import { COMMIT_HELLO, containsToken, filesWithToken, runWith, SUCCESS } from "./harness";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "stream-json-subscription.jsonl");

/**
 * An agent script step that saves its environment into its run folder. The
 * harness copies the run folder when Forge stops the sandbox, so the test sees
 * both, on fake and real sandboxes alike.
 */
const OBSERVE = "env > .observed-env.txt";

describe("rule 1: no GitHub credentials in a sandbox", () => {
  test("the token is in no sandbox's environment, command line or files", async () => {
    const r = await runWith({ script: `${COMMIT_HELLO} && cd .. && ${OBSERVE}`, result: SUCCESS });
    expect(r.outcome.state).toBe("done");
    const seen = r.runner.snapshots.get(r.runner.started[0]?.name ?? "") as string;

    expect(r.runner.started.length).toBe(2); // the agent sandbox and the check sandbox
    for (const spec of r.runner.started) expect(containsToken(JSON.stringify(spec))).toBe(false);
    for (const e of r.runner.execs) expect(containsToken(JSON.stringify({ argv: e.argv, env: e.env }))).toBe(false);
    expect(readFileSync(join(seen, ".observed-env.txt"), "utf8")).toContain("PATH=");
    expect(containsToken(readFileSync(join(seen, ".observed-env.txt"), "utf8"))).toBe(false);
    expect(filesWithToken(seen)).toEqual([]);
  });

  test("the working copy's git remote has no credentials and no auth header", async () => {
    const r = await runWith({ script: COMMIT_HELLO, result: SUCCESS });
    expect(r.outcome.state).toBe("done");
    const seen = r.runner.snapshots.get(r.runner.started[0]?.name ?? "") as string;
    const config = readFileSync(join(seen, "site", ".git", "config"), "utf8");
    const urls = config.split("\n").filter((l) => /^\s*url\s*=/.test(l)).map((l) => l.split("=")[1]?.trim());
    expect(urls).toEqual([`file://${r.forge.origin}`]); // no user:token@ in it
    expect(config).not.toMatch(/extraheader|credential|insteadof/i);
  });

  test("a run folder kept for a run that needs you holds no token", async () => {
    const r = await runWith({ script: COMMIT_HELLO, result: { ...SUCCESS, outcome: "needs_input", notes: "?" } });
    expect(r.outcome.state).toBe("needs_you");
    expect(filesWithToken(r.forge.config.runs_dir)).toEqual([]);
  });

  test("the Claude Code adapter's commands carry no credential", async () => {
    const root = tempDir();
    const claude = join(root, "claude");
    const result = JSON.stringify(SUCCESS);
    writeFileSync(
      claude,
      `#!/bin/sh\n(${COMMIT_HELLO}) >/dev/null && mkdir -p .forge && printf '%s' '${result}' > .forge/result.json\ncat '${FIXTURE}'\n`,
      { mode: 0o755 },
    );
    mkdirSync(join(root, "etc"));
    // As Forge's agent template provides it.
    writeFileSync(join(root, "etc", "managed-settings.json"), MANAGED_SETTINGS_TEXT);
    const agent = new ClaudeCodeAdapter({ claude, settingsPath: join(root, "etc", "managed-settings.json") });
    // The fake claude is a host file, so this stays on the fake runner: it checks the adapter's commands, not the sandbox.
    const r = await runWith({}, { agent, fake: true });
    expect(r.outcome.state).toBe("done");
    expect(r.runner.execs.some((e) => e.argv.includes(claude))).toBe(true);
    for (const e of r.runner.execs) expect(containsToken(JSON.stringify({ argv: e.argv, env: e.env }))).toBe(false);
  });
});
