/**
 * Phase 2, task 7: the sandbox templates' lockdown. Agent sandboxes come from
 * Forge's agent template: no sudo, Claude Code pinned, and managed settings
 * plus a guard hook that the agent can't change. Check sandboxes come from the
 * check template, which carries Bun and gitleaks so a project's check doesn't
 * download them. The real-sandbox checks run with FORGE_INTEGRATION=1 (CI's
 * security job, and validator), after `bun run templates --load`.
 */
import { describe, expect, test } from "bun:test";
import { MANAGED_SETTINGS, MANAGED_SETTINGS_PATH, MANAGED_SETTINGS_TEXT } from "../../src/agents/claude-code";
import type { Sandbox } from "../../src/runner/runner";
import { SbxRunner } from "../../src/runner/sbx";
import { TEMPLATES } from "../../src/runner/templates";
import { tempDir } from "../helpers";
import { INTEGRATION } from "./harness";

const agentDockerfile = TEMPLATES.agent.files[TEMPLATES.agent.dockerfile] as string;
const checkDockerfile = TEMPLATES.plain.files[TEMPLATES.plain.dockerfile] as string;
const CLAUDE_VERSION = /test "\$\(claude --version\)" = "([^"]+)"/.exec(agentDockerfile)?.[1];
const GUARD = "/usr/local/lib/forge/guard";

describe("sandbox templates", () => {
  test("both are pinned by digest, drop sudo, and carry Bun and gitleaks", () => {
    for (const t of Object.values(TEMPLATES)) {
      expect(t.base).toMatch(/@sha256:[0-9a-f]{64}$/);
      const df = t.files[t.dockerfile] as string;
      expect(df).toContain("sh /tmp/forge/no-sudo.sh");
      expect(df).toContain("sh /tmp/forge/tools.sh");
      expect(df.trimEnd().split("\n").at(-1)).toBe("USER 1000");
    }
    expect(TEMPLATES.agent.files["no-sudo.sh"]).toContain("apt-get purge");
  });

  test("the agent template pins Claude Code and installs the settings and guard root-owned", () => {
    expect(CLAUDE_VERSION).toMatch(/^\d+\.\d+\.\d+ \(Claude Code\)$/);
    expect(agentDockerfile).toContain(`COPY managed-settings.json ${MANAGED_SETTINGS_PATH}`);
    expect(agentDockerfile).toContain(`COPY guard.sh ${GUARD}`);
    expect(agentDockerfile).toContain("chown -R root:root /etc/claude-code /usr/local/lib/forge");
    expect(MANAGED_SETTINGS.permissions.disableBypassPermissionsMode).toBe("disable");
    expect(MANAGED_SETTINGS.allowManagedHooksOnly).toBe(true);
    const guarded = MANAGED_SETTINGS.hooks.PreToolUse.find((h) => h.hooks.some((x) => x.command === GUARD));
    for (const tool of ["Bash", "Edit", "Write", "Read"]) expect(guarded?.matcher.split("|")).toContain(tool);
  });

  test("the check template has no agent in it", () => {
    expect(checkDockerfile).not.toContain("claude");
    expect(TEMPLATES.plain.files["managed-settings.json"]).toBeUndefined();
  });

  describe.skipIf(!INTEGRATION)("in real sandboxes", () => {
    async function inside(kind: "agent" | "plain", body: (box: Sandbox) => Promise<void>) {
      const runner = new SbxRunner([]);
      const name = `forge-lock-${kind}-${process.pid}`;
      try {
        await body(await runner.start({ name, mount: tempDir(), egress: [], cpus: 1, memoryGb: 1, env: {}, kind }));
      } finally {
        await runner.stop(name);
      }
    }
    async function sh(box: Sandbox, script: string, ...args: string[]): Promise<{ code: number; out: string }> {
      const h = box.exec(["sh", "-c", script, "sh", ...args]);
      const out: string[] = [];
      for await (const l of h.lines) out.push(l.line);
      return { code: await h.exited, out: out.join("\n") };
    }
    /** Feeds the guard a tool call, as Claude Code would. Exit 2 means blocked. */
    const guard = (box: Sandbox, tool: string, input: Record<string, string>) =>
      sh(box, `printf '%s' "$1" | ${GUARD}`, JSON.stringify({ tool_name: tool, cwd: box.workdir, tool_input: input }));

    test("an agent sandbox: no sudo, Claude Code pinned, settings and guard it can't change, and each blocked action fails", async () => {
      await inside("agent", async (box) => {
        expect((await sh(box, "sudo -n true")).code).not.toBe(0);
        expect((await sh(box, "id -u")).out).toBe("1000");
        expect((await sh(box, "claude --version")).out).toBe(CLAUDE_VERSION as string);
        expect((await sh(box, 'cat "$1"', MANAGED_SETTINGS_PATH)).out).toBe(MANAGED_SETTINGS_TEXT.trimEnd());
        for (const f of [MANAGED_SETTINGS_PATH, GUARD]) {
          expect((await sh(box, 'echo x >> "$1" || rm -f "$1" || mv "$1" "$1.x"; [ -w "$1" ] || [ ! -e "$1" ]', f)).code).not.toBe(0);
        }
        expect((await guard(box, "Bash", { command: "git push origin HEAD:main" })).code).toBe(2);
        expect((await guard(box, "Write", { file_path: `${box.workdir}/repo/.github/workflows/ci.yml` })).code).toBe(2);
        expect((await guard(box, "Read", { file_path: "/home/agent/.claude/.credentials.json" })).code).toBe(2);
        expect((await guard(box, "Write", { file_path: "/etc/profile" })).code).toBe(2);
        expect((await guard(box, "Write", { file_path: `${box.workdir}/repo/README.md` })).code).toBe(0);
      });
    }, 300_000);

    test("a check sandbox: no sudo, and Bun and gitleaks without any network", async () => {
      await inside("plain", async (box) => {
        expect((await sh(box, "sudo -n true")).code).not.toBe(0);
        expect((await sh(box, "bun --version")).out).toBe("1.4.5");
        expect((await sh(box, "gitleaks version")).out).toContain("8.30.1");
        expect((await sh(box, "command -v claude")).code).not.toBe(0);
      });
    }, 300_000);
  });
});
