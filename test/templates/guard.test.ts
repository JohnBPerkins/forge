import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const GUARD = join(import.meta.dir, "../../templates/guard.sh");
const hasJq = Bun.which("jq") !== null;

/** Runs the hook as Claude Code would: the tool call as JSON on stdin. Exit 2 blocks. */
function guard(tool: string, input: Record<string, string>, at: { cwd?: string; runDir?: string; allowCi?: boolean } = {}): { code: number; said: string } {
  const env: Record<string, string | undefined> = { ...process.env, FORGE_RUN_DIR: at.runDir };
  if (at.runDir === undefined) delete env.FORGE_RUN_DIR;
  delete env.FORGE_ALLOW_CI;
  if (at.allowCi === true) env.FORGE_ALLOW_CI = "1";
  const p = Bun.spawnSync(["bash", GUARD], { stdin: Buffer.from(JSON.stringify({ tool_name: tool, cwd: at.cwd ?? "/runs/7", tool_input: input })), stderr: "pipe", env });
  return { code: p.exitCode ?? -1, said: p.stderr.toString() };
}
const blocked = (tool: string, input: Record<string, string>, at?: { cwd?: string; runDir?: string; allowCi?: boolean }) => guard(tool, input, at).code === 2;

describe.skipIf(!hasJq)("the agent template's guard hook", () => {
  test("blocks git push, in any form, but not other git commands", () => {
    expect(blocked("Bash", { command: "git push origin agent/7" })).toBe(true);
    expect(blocked("Bash", { command: "cd forge && git -C . push --force" })).toBe(true);
    expect(guard("Bash", { command: "git push" }).said).toContain("Forge pushes the branch");
    expect(blocked("Bash", { command: 'git commit -m "push the fix"' })).toBe(false);
    expect(blocked("Bash", { command: "git log --oneline | head" })).toBe(false);
  });

  test("blocks changes under .github/workflows/, by tool or by shell, but not reading them", () => {
    expect(blocked("Edit", { file_path: "/runs/7/forge/.github/workflows/ci.yml" })).toBe(true);
    expect(blocked("Write", { file_path: "forge/.github/workflows/new.yml" })).toBe(true);
    expect(blocked("Bash", { command: "echo x >> forge/.github/workflows/ci.yml" })).toBe(true);
    expect(blocked("Bash", { command: "sed -i s/a/b/ .github/workflows/ci.yml" })).toBe(true);
    expect(blocked("Bash", { command: "cat .github/workflows/ci.yml" })).toBe(false);
  });

  test("lets a ticket the owner approved to change CI edit workflows, still only inside the run folder", () => {
    const ok = { runDir: "/runs/7", allowCi: true };
    expect(blocked("Edit", { file_path: "/runs/7/forge/.github/workflows/ci.yml" }, ok)).toBe(false);
    expect(blocked("Bash", { command: "echo x >> forge/.github/workflows/ci.yml" }, ok)).toBe(false);
    expect(blocked("Write", { file_path: "/elsewhere/.github/workflows/ci.yml" }, ok)).toBe(true);
    expect(blocked("Bash", { command: "git push" }, ok)).toBe(true);
  });

  test("blocks reading credential files", () => {
    expect(blocked("Read", { file_path: "/home/agent/.claude/.credentials.json" })).toBe(true);
    expect(blocked("Bash", { command: "cat ~/.claude/.credentials.json" })).toBe(true);
    expect(blocked("Grep", { pattern: "x", path: "/home/agent/.ssh" })).toBe(true);
    expect(blocked("Bash", { command: "cat /proc/1/environ" })).toBe(true);
    expect(blocked("Read", { file_path: "/home/agent/.docker/config.json" })).toBe(true);
    expect(blocked("Read", { file_path: "/runs/7/forge/README.md" })).toBe(false);
  });

  test("blocks file edits outside the run folder, however the path is written", () => {
    expect(blocked("Write", { file_path: "/runs/7/forge/README.md" })).toBe(false);
    expect(blocked("Edit", { file_path: "forge/src/a.ts" })).toBe(false);
    expect(blocked("Write", { file_path: "/etc/passwd" })).toBe(true);
    expect(blocked("Write", { file_path: "/runs/7/../8/x" })).toBe(true);
    expect(blocked("Write", { file_path: "/runs/70/x" })).toBe(true);
    expect(blocked("NotebookEdit", { notebook_path: "/home/agent/n.ipynb" })).toBe(true);
  });

  test("the run folder is Forge's FORGE_RUN_DIR, not wherever the agent has cd'd to", () => {
    const inRepo = { cwd: "/runs/7/forge", runDir: "/runs/7" };
    // The result file sits beside the repos, so an agent working in a repo can still write it.
    expect(blocked("Write", { file_path: "/runs/7/.forge/result.json" }, inRepo)).toBe(false);
    expect(blocked("Write", { file_path: "../.forge/result.json" }, inRepo)).toBe(false);
    expect(blocked("Edit", { file_path: "src/a.ts" }, inRepo)).toBe(false);
    // Still nothing outside the run folder.
    expect(blocked("Write", { file_path: "/runs/8/x" }, inRepo)).toBe(true);
    expect(blocked("Write", { file_path: "/runs/70/x" }, inRepo)).toBe(true);
    expect(blocked("Write", { file_path: "../../x" }, inRepo)).toBe(true);
    // Without it, the current directory is the run folder, as before.
    expect(blocked("Write", { file_path: "/runs/7/.forge/result.json" }, { cwd: "/runs/7/forge" })).toBe(true);
  });

  test("leaves other tools alone", () => {
    expect(blocked("WebFetch", { url: "https://example.com" })).toBe(false);
  });
});
