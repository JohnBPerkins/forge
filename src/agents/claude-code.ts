/**
 * Claude Code, run headless (`claude -p`) inside an "agent" sandbox: Forge's
 * agent template (templates/forge-agent.dockerfile) on sbx's `claude` kit. Model access is the Claude subscription login that sbx
 * copies into each sandbox; the agent can read that token, by choice. No other
 * credential enters the sandbox (docs/sbx-notes.md, "Model credential").
 */
import { MODEL_HOSTS } from "../core/egress";
import type { TokenUsage } from "../core/pricing";
import type { OutputLine } from "../runner/runner";
import { TEMPLATES } from "../runner/templates";
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunInput, RateWindow } from "./adapter";

/** Where Claude Code reads managed settings on Linux. Root-owned in Forge's agent template, so the agent can't change them. */
export const MANAGED_SETTINGS_PATH = "/etc/claude-code/managed-settings.json";

/**
 * Forge's managed settings, baked into the agent template
 * (templates/managed-settings.json): file edits accepted inside the run folder
 * only, shell commands allowed (the sandbox contains them), bypass mode off,
 * only these hooks, and the guard hook that blocks git push, CI edits and
 * credential reads. Self-update is off.
 */
export const MANAGED_SETTINGS_TEXT = TEMPLATES.agent.files["managed-settings.json"] as string;
export const MANAGED_SETTINGS = JSON.parse(MANAGED_SETTINGS_TEXT) as {
  permissions: { defaultMode: string; allow: string[]; disableBypassPermissionsMode: string };
  allowManagedHooksOnly: boolean;
  hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] };
  env: Record<string, string>;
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
  readonly hosts = MODEL_HOSTS;

  constructor(private readonly opts: ClaudeCodeOptions = {}) {}

  async run(input: AgentRunInput): Promise<AgentRun> {
    const { sandbox } = input;
    // The settings come with Forge's agent template. Refuse to start Claude Code
    // in a sandbox whose settings aren't exactly Forge's.
    const settingsPath = this.opts.settingsPath ?? MANAGED_SETTINGS_PATH;
    const check = sandbox.exec(["sh", "-c", '[ "$(cat "$1" 2>/dev/null)" = "$2" ]', "sh", settingsPath, MANAGED_SETTINGS_TEXT.trimEnd()]);
    for await (const _ of check.lines);
    if ((await check.exited) !== 0) {
      throw new AgentError(`Claude Code's managed settings at ${settingsPath} aren't Forge's, so this sandbox isn't from Forge's agent template (${TEMPLATES.agent.ref})`);
    }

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
        // Forge's MCP endpoint, and no other MCP server the sandbox might configure.
        ...(input.mcp === undefined ? [] : ["--mcp-config", mcpConfig(input.mcp), "--strict-mcp-config"]),
        "--allowedTools",
        "Bash",
        ...(input.mcp === undefined ? [] : [`mcp__${MCP_SERVER}`]),
        "--no-session-persistence",
      ],
      // FORGE_RUN_DIR: the guard hook's run folder, wherever the agent has cd'd since.
      // FORGE_ALLOW_CI: only for a ticket the owner approved to change CI.
      { env: { ...MANAGED_SETTINGS.env, FORGE_RUN_DIR: input.sandbox.workdir, ...(input.allowCi === true && { FORGE_ALLOW_CI: "1" }) } },
    );
    return { events: streamEvents(h.lines), exited: h.exited, kill: () => h.kill() };
  }
}

/** Forge's MCP server, as Claude Code names it: its tools are `mcp__forge__<tool>`. */
export const MCP_SERVER = "forge";

/** The --mcp-config JSON: Forge's agent API over HTTP, with the run's token. */
export function mcpConfig(mcp: { url: string; token: string }): string {
  return JSON.stringify({ mcpServers: { [MCP_SERVER]: { type: "http", url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` } } } });
}

async function* streamEvents(lines: AsyncIterable<OutputLine>): AsyncIterable<AgentEvent> {
  for await (const l of lines) {
    if (l.stream === "stderr") yield { kind: "output", stream: "stderr", line: l.line };
    else yield* parseStreamLine(l.line);
  }
}

/** Longest tool detail kept for the log. */
export const TOOL_DETAIL_CHARS = 200;

/** What a tool call ran or opened, for the log: a command, a file path or a pattern, on one line. */
function toolDetail(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const v = ["command", "file_path", "path", "pattern", "url", "query", "description"].map((k) => input[k]).find((x) => typeof x === "string" && x.trim() !== "");
  if (typeof v !== "string") return undefined;
  const one = v.replace(/\s+/g, " ").trim();
  return one.length > TOOL_DETAIL_CHARS ? `${one.slice(0, TOOL_DETAIL_CHARS - 1)}…` : one;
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
    const m = msg.message;
    if (typeof m.id === "string" && typeof m.model === "string" && isRecord(m.usage)) {
      out.push({ kind: "usage", messageId: m.id, model: m.model, usage: tokenUsage(m.usage) });
    }
    for (const block of msg.message.content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
        out.push({ kind: "text", text: block.text });
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        const detail = toolDetail(block.input);
        out.push({ kind: "tool", name: block.name, ...(detail !== undefined && { detail }) });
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
  if (msg.type === "rate_limit_event" && isRecord(msg.rate_limit_info)) {
    const info = msg.rate_limit_info;
    const windows = isRecord(info.unifiedWindows) ? info.unifiedWindows : {};
    return [
      {
        kind: "limits",
        reading: { status: str(info.status), fiveHour: rateWindow(windows.five_hour), sevenDay: rateWindow(windows.seven_day), raw: info },
      },
    ];
  }
  return [];
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * The API's usage object. Cache writes are split by duration when the
 * breakdown is there; without it they count as 1-hour writes, the dearer kind
 * and the one Claude Code uses.
 */
function tokenUsage(u: Record<string, unknown>): TokenUsage {
  const split = isRecord(u.cache_creation) ? u.cache_creation : undefined;
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite5m: split !== undefined ? num(split.ephemeral_5m_input_tokens) : 0,
    cacheWrite1h: split !== undefined ? num(split.ephemeral_1h_input_tokens) : num(u.cache_creation_input_tokens),
    fast: u.speed === "fast",
    usOnly: u.inference_geo === "us",
  };
}

function rateWindow(w: unknown): RateWindow | null {
  if (!isRecord(w)) return null;
  return { utilization: numOrNull(w.utilization), resetsAt: numOrNull(w.resetsAt), status: str(w.status) };
}
