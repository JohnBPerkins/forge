import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const GUARD = join(import.meta.dir, "../../templates/guard.sh");
const hasJq = Bun.which("jq") !== null;

/** Runs the hook as Claude Code would: the tool call as JSON on stdin. Exit 2 blocks. */
function guard(tool: string, input: Record<string, string>): { code: number; said: string } {
  const p = Bun.spawnSync(["bash", GUARD], { stdin: Buffer.from(JSON.stringify({ tool_name: tool, cwd: "/runs/7", tool_input: input })), stderr: "pipe" });
  return { code: p.exitCode ?? -1, said: p.stderr.toString() };
}
const blocked = (tool: string, input: Record<string, string>) => guard(tool, input).code === 2;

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

  test("leaves other tools alone", () => {
    expect(blocked("WebFetch", { url: "https://example.com" })).toBe(false);
  });
});
