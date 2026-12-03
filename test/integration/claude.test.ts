/**
 * The full flow with real Claude Code in real Docker Sandboxes, on a toy repo
 * with a local origin and fake GitHub. Costs a few cents of model use, so it
 * runs only with FORGE_INTEGRATION=1 and FORGE_CLAUDE=1, on validator set up
 * as in docs/sbx-notes.md (including `sbx secret set anthropic` and gitleaks).
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ClaudeCodeAdapter, MANAGED_SETTINGS_PATH } from "../../src/agents/claude-code";
import { ticketEvents } from "../../src/core/events";
import { runTicket } from "../../src/core/flow";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import type { ExecHandle } from "../../src/runner/runner";
import { SbxRunner } from "../../src/runner/sbx";
import { makeToyForge } from "../fixtures";
import { tempDir } from "../helpers";

const ON = process.env.FORGE_INTEGRATION === "1" && process.env.FORGE_CLAUDE === "1";

async function run(h: ExecHandle): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  for await (const l of h.lines) lines.push(l.line);
  return { code: await h.exited, out: lines.join("\n") };
}

describe.skipIf(!ON)("Claude Code in Docker Sandboxes", () => {
  test("the claude kit: root setup works, and what the agent can do", async () => {
    const forbidden = join(tempDir(), ".forge");
    const runner = new SbxRunner([forbidden]);
    await runner.preflight();
    const mount = join(tempDir(), "run");
    mkdirSync(mount);
    const name = `forge-itest-claude-${process.pid}`;
    try {
      const box = await runner.start({ name, mount, egress: [], cpus: 1, memoryGb: 2, env: {}, kind: "agent" });
      const root = await run(box.exec(["id", "-u"], { root: true }));
      console.log(`root exec: exit ${root.code}, uid ${root.out}`);
      expect(root).toEqual({ code: 0, out: "0" });

      const probe = await run(
        box.exec([
          "sh",
          "-c",
          `echo "user: $(id)"; echo "claude: $(command -v claude) $(claude --version 2>&1)"; ` +
            `if sudo -n true 2>/dev/null; then echo "agent can sudo: yes"; else echo "agent can sudo: no"; fi; ` +
            `echo "settings dir: $(ls -ld ${MANAGED_SETTINGS_PATH.replace("/managed-settings.json", "")} 2>&1)"`,
        ]),
      );
      console.log(probe.out);
      expect(probe.code).toBe(0);
    } finally {
      await runner.stop(name);
    }
  }, 300_000);

  test("a toy ticket goes from claimed to a pushed branch and a PR", async () => {
    const forge = await makeToyForge({ minutes: 10, egress: ["api.anthropic.com"] });
    const runner = new SbxRunner([forge.home]);
    await runner.preflight();
    const github = new FakeGitHubClient();

    const outcome = await runTicket(
      { db: forge.db, home: forge.home, config: forge.config, runner, agent: new ClaudeCodeAdapter(), github, token: undefined },
      forge.ticketId,
    );

    for (const e of ticketEvents(forge.db, forge.ticketId)) console.log(e.kind, JSON.stringify(e.data));
    expect(outcome).toMatchObject({ state: "done", reason: null });
    expect((await git(forge.origin, ["show", `agent/${forge.ticketId}:hello.txt`])).trim()).toBe("hello");
    expect(github.requests).toHaveLength(1);
    console.log(github.requests[0]?.body);
  }, 15 * 60_000);
});
