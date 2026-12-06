import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent, AgentRun } from "../../src/agents/adapter";
import { ClaudeCodeAdapter, MANAGED_SETTINGS, MANAGED_SETTINGS_TEXT, mcpConfig, parseStreamLine } from "../../src/agents/claude-code";
import { FakeAgent } from "../../src/agents/fake";
import { FakeRunner } from "../../src/runner/fake";
import { tempDir } from "../helpers";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "stream-json-subscription.jsonl");

async function drain(run: AgentRun): Promise<{ events: AgentEvent[]; code: number }> {
  const events: AgentEvent[] = [];
  for await (const e of run.events) events.push(e);
  return { events, code: await run.exited };
}

async function sandbox(kind: "agent" | "plain") {
  const root = tempDir();
  const mount = join(root, "run");
  mkdirSync(join(mount, ".forge"), { recursive: true });
  const runner = new FakeRunner([join(root, ".forge")]);
  const box = await runner.start({ name: "forge-run-1", mount, egress: [], cpus: 1, memoryGb: 1, env: {}, kind });
  return { root, mount, runner, box };
}

describe("parseStreamLine", () => {
  const lines = readFileSync(FIXTURE, "utf8").split("\n").filter((l) => l !== "");

  test("reads the text and the final report from real Claude Code output", () => {
    const events = lines.flatMap(parseStreamLine);
    expect(events.filter((e) => e.kind === "text").length).toBeGreaterThan(0);
    expect(events.at(-1)).toEqual({ kind: "result", ok: true, costUsd: 0.1076628, turns: 1 });
    expect(events.some((e) => e.kind === "output")).toBe(false);
  });

  test("tool calls", () => {
    const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } });
    expect(parseStreamLine(line)).toEqual([{ kind: "tool", name: "Bash", detail: "ls" }]);
  });

  test("a tool call's detail is one line, cut short, and absent when there's nothing to show", () => {
    const call = (input: unknown) => parseStreamLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "T", input }] } }));
    expect(call({ file_path: "src/cli.ts" })).toEqual([{ kind: "tool", name: "T", detail: "src/cli.ts" }]);
    expect(call({ command: "git status\n  && ls" })).toEqual([{ kind: "tool", name: "T", detail: "git status && ls" }]);
    const long = call({ command: "x".repeat(500) })[0];
    expect(long?.kind === "tool" && long.detail?.length).toBe(200);
    expect(call({ todos: [] })).toEqual([{ kind: "tool", name: "T" }]);
  });

  test("an error result is not ok", () => {
    expect(parseStreamLine(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true }))).toEqual([
      { kind: "result", ok: false, costUsd: null, turns: null },
    ]);
  });

  test("lines that aren't JSON come back as output, blank ones are dropped", () => {
    expect(parseStreamLine("npm warn something")).toEqual([{ kind: "output", stream: "stdout", line: "npm warn something" }]);
    expect(parseStreamLine("[1,2]")).toEqual([{ kind: "output", stream: "stdout", line: "[1,2]" }]);
    expect(parseStreamLine("  ")).toEqual([]);
  });
});

describe("ClaudeCodeAdapter", () => {
  /** A stand-in `claude` that records its arguments and replays the captured stream. */
  function fakeClaude(root: string): string {
    const bin = join(root, "claude");
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(root, "args.txt")}"\ncat '${FIXTURE}'\necho "a warning" >&2\n`,
      { mode: 0o755 },
    );
    return bin;
  }

  test("checks the template's managed settings, then runs claude -p with the prompt file's text", async () => {
    const { root, mount, runner, box } = await sandbox("agent");
    writeFileSync(join(mount, ".forge", "prompt.md"), "Do the ticket.\nLine two.");
    const settingsPath = join(root, "managed-settings.json");
    writeFileSync(settingsPath, MANAGED_SETTINGS_TEXT);
    const adapter = new ClaudeCodeAdapter({ claude: fakeClaude(root), settingsPath });

    const { events, code } = await drain(await adapter.run({ sandbox: box, promptFile: ".forge/prompt.md", model: "sonnet" }));

    expect(code).toBe(0);
    expect(runner.execs.map((e) => e.root === true)).toEqual([false, false]);
    expect(runner.execs[1]?.env).toMatchObject(MANAGED_SETTINGS.env);
    // The guard hook's run folder, so an agent that has cd'd into a repo can still write its result.
    expect(runner.execs[1]?.env?.FORGE_RUN_DIR).toBe(box.workdir);
    // Only a ticket the owner allowed to change CI gets FORGE_ALLOW_CI.
    expect(runner.execs[1]?.env?.FORGE_ALLOW_CI).toBeUndefined();
    await drain(await adapter.run({ sandbox: box, promptFile: ".forge/prompt.md", model: "sonnet", allowCi: true }));
    expect(runner.execs.at(-1)?.env?.FORGE_ALLOW_CI).toBe("1");

    const args = readFileSync(join(root, "args.txt"), "utf8").trimEnd().split("\n");
    expect(args.slice(0, 3)).toEqual(["-p", "Do the ticket.", "Line two."]);
    expect(args.slice(3)).toEqual([
      "--output-format", "stream-json", "--verbose", "--model", "sonnet",
      "--permission-mode", "acceptEdits", "--allowedTools", "Bash", "--no-session-persistence",
    ]);
    expect(events).toContainEqual({ kind: "output", stream: "stderr", line: "a warning" });
    expect(events).toContainEqual({ kind: "result", ok: true, costUsd: 0.1076628, turns: 1 });
  });

  test("with Forge's MCP endpoint, Claude Code gets it alone, with the run's token, and may call its tools", async () => {
    const { root, mount, box } = await sandbox("agent");
    writeFileSync(join(mount, ".forge", "prompt.md"), "Do the ticket.");
    const settingsPath = join(root, "managed-settings.json");
    writeFileSync(settingsPath, MANAGED_SETTINGS_TEXT);
    const adapter = new ClaudeCodeAdapter({ claude: fakeClaude(root), settingsPath });
    const mcp = { url: "http://host.docker.internal:41234/mcp", token: "t".repeat(64) };
    await drain(await adapter.run({ sandbox: box, promptFile: ".forge/prompt.md", model: "sonnet", mcp }));
    const args = readFileSync(join(root, "args.txt"), "utf8").trimEnd().split("\n").slice(2);
    expect(args).toEqual([
      "--output-format", "stream-json", "--verbose", "--model", "sonnet", "--permission-mode", "acceptEdits",
      "--mcp-config", mcpConfig(mcp), "--strict-mcp-config", "--allowedTools", "Bash", "mcp__forge", "--no-session-persistence",
    ]);
    expect(JSON.parse(mcpConfig(mcp))).toEqual({ mcpServers: { forge: { type: "http", url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` } } } });
  });

  test("the settings never allow bypassing permissions, run only Forge's guard hook, and turn off self-update", () => {
    expect(MANAGED_SETTINGS.permissions.disableBypassPermissionsMode).toBe("disable");
    expect(MANAGED_SETTINGS.allowManagedHooksOnly).toBe(true);
    expect(MANAGED_SETTINGS.hooks.PreToolUse.flatMap((h) => h.hooks.map((x) => x.command))).toEqual(["/usr/local/lib/forge/guard"]);
    expect(MANAGED_SETTINGS.env.DISABLE_AUTOUPDATER).toBe("1");
  });

  test("refuses to run the agent when the sandbox's settings are missing or aren't Forge's", async () => {
    const { root, box, runner } = await sandbox("agent");
    const settingsPath = join(root, "managed-settings.json");
    const adapter = new ClaudeCodeAdapter({ claude: fakeClaude(root), settingsPath });
    await expect(adapter.run({ sandbox: box, promptFile: ".forge/prompt.md", model: "sonnet" })).rejects.toThrow("aren't Forge's");
    writeFileSync(settingsPath, MANAGED_SETTINGS_TEXT.replace('"disable"', '"enable"'));
    await expect(adapter.run({ sandbox: box, promptFile: ".forge/prompt.md", model: "sonnet" })).rejects.toThrow("aren't Forge's");
    expect(runner.execs).toHaveLength(2);
    expect(existsSync(join(root, "args.txt"))).toBe(false);
  });

  test("needs the agent sandbox", () => {
    expect(new ClaudeCodeAdapter().sandboxKind).toBe("agent");
  });
});

describe("FakeAgent", () => {
  test("runs its script in the run folder and writes result.json", async () => {
    const { mount, box } = await sandbox("plain");
    const agent = new FakeAgent({ script: "echo hello > hello.txt", result: { version: 1 }, costUsd: 0.5 });
    const { events, code } = await drain(await agent.run({ sandbox: box, promptFile: ".forge/prompt.md", model: "fake" }));
    expect(code).toBe(0);
    expect(readFileSync(join(mount, "hello.txt"), "utf8")).toBe("hello\n");
    expect(readFileSync(join(mount, ".forge", "result.json"), "utf8")).toBe('{"version":1}');
    expect(events.at(-1)).toEqual({ kind: "result", ok: true, costUsd: 0.5, turns: 1 });
  });

  test("a failing script stops it before result.json", async () => {
    const { mount, box } = await sandbox("plain");
    const { code } = await drain(await new FakeAgent({ script: "false", result: "{}" }).run({ sandbox: box, promptFile: "p", model: "fake" }));
    expect(code).not.toBe(0);
    expect(existsSync(join(mount, ".forge", "result.json"))).toBe(false);
  });
});
