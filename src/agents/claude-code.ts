/**
 * Claude Code, run headless (`claude -p`) inside an "agent" sandbox, which is
 * sbx's `claude` kit. Model access is the Claude subscription login that sbx
 * copies into each sandbox; the agent can read that token, by choice. No other
 * credential enters the sandbox (docs/sbx-notes.md, "Model credential").
 */
import type { OutputLine } from "../runner/runner";
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunInput } from "./adapter";

/** Where Claude Code reads managed settings on Linux. Root-owned, so the agent can't change them. */
export const MANAGED_SETTINGS_PATH = "/etc/claude-code/managed-settings.json";

/**
 * File edits are accepted inside the run folder only: anything else would need
 * a permission prompt, and in `-p` mode nobody answers, so it's refused. Shell
 * commands are allowed; the sandbox, not Claude Code, is what contains them.
 */
export const MANAGED_SETTINGS = {
  permissions: {
    defaultMode: "acceptEdits",
    allow: ["Bash"],
    disableBypassPermissionsMode: "disable",
  },
  env: { DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
};

export class AgentError extends Error {
  override name = "AgentError";
}

export interface ClaudeCodeOptions {
  /** The `claude` binary inside the sandbox. */
  claude?: string;
  /** Tests put the settings somewhere other than /etc. */
  settingsPath?: string;
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly sandboxKind = "agent" as const;

  constructor(private readonly opts: ClaudeCodeOptions = {}) {}

  async run(input: AgentRunInput): Promise<AgentRun> {
    const { sandbox } = input;
    const settingsPath = this.opts.settingsPath ?? MANAGED_SETTINGS_PATH;
    const install = sandbox.exec(
      ["sh", "-c", 'mkdir -p "$(dirname "$1")" && printf "%s\\n" "$2" > "$1" && chmod 644 "$1"', "sh", settingsPath, JSON.stringify(MANAGED_SETTINGS, null, 2)],
      { root: true },
    );
    const said: string[] = [];
    for await (const l of install.lines) said.push(l.line);
    const code = await install.exited;
    if (code !== 0) throw new AgentError(`couldn't install Claude Code's managed settings (exit ${code}): ${said.join("\n")}`);

    // The prompt goes in as an argument read from its file inside the sandbox,
    // so it never appears on the host's command line. Empty stdin, or `claude -p`
    // waits 3 seconds for piped input first.
    const h = sandbox.exec(
      [
        "sh",
        "-c",
        'f=$1; shift; exec "$0" -p "$(cat "$f")" "$@" < /dev/null',
        this.opts.claude ?? "claude",
        input.promptFile,
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        input.model,
        "--permission-mode",
        "acceptEdits",
        "--allowedTools",
        "Bash",
        "--no-session-persistence",
      ],
      { env: MANAGED_SETTINGS.env },
    );
    return { events: streamEvents(h.lines), exited: h.exited, kill: () => h.kill() };
  }
}

async function* streamEvents(lines: AsyncIterable<OutputLine>): AsyncIterable<AgentEvent> {
  for await (const l of lines) {
    if (l.stream === "stderr") yield { kind: "output", stream: "stderr", line: l.line };
    else yield* parseStreamLine(l.line);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * One line of `--output-format stream-json`. Lines that aren't JSON come back
 * as plain output, so a runner that mixes stderr into stdout still works.
 * Message types Forge doesn't use yet are dropped.
 */
export function parseStreamLine(line: string): AgentEvent[] {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    msg = undefined;
  }
  if (!isRecord(msg)) return line.trim() === "" ? [] : [{ kind: "output", stream: "stdout", line }];

  if (msg.type === "assistant" && isRecord(msg.message) && Array.isArray(msg.message.content)) {
    const out: AgentEvent[] = [];
    for (const block of msg.message.content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
        out.push({ kind: "text", text: block.text });
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        out.push({ kind: "tool", name: block.name });
      }
    }
    return out;
  }
  if (msg.type === "result") {
    return [
      {
        kind: "result",
        ok: msg.subtype === "success" && msg.is_error !== true,
        costUsd: typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : null,
        turns: typeof msg.num_turns === "number" ? msg.num_turns : null,
      },
    ];
  }
  return [];
}
