/**
 * Agent adapters: how Forge runs a coding agent inside a sandbox. Both
 * adapters run everything through `Sandbox.exec`, so they work with any runner.
 */
import type { TokenUsage } from "../core/pricing";
import type { Sandbox, SandboxSpec } from "../runner/runner";

/** One rate-limit window: utilization 0 to 1, reset time in epoch seconds. */
export interface RateWindow {
  utilization: number | null;
  resetsAt: number | null;
  status: string | null;
}

/** A rate-limit reading. On a subscription it covers the whole account; on an API key the windows are absent. */
export interface RateLimitReading {
  status: string | null;
  fiveHour: RateWindow | null;
  sevenDay: RateWindow | null;
  /** The message as the tool sent it, kept whole. */
  raw: unknown;
}

export type AgentEvent =
  /** Text the agent wrote. */
  | { kind: "text"; text: string }
  /** The agent called a tool. `detail` is what it ran or opened, such as a command or a file, on one line. */
  | { kind: "tool"; name: string; detail?: string }
  /** The agent's own end-of-run report. `costUsd` is what the tool says it spent, if it says. */
  | { kind: "result"; ok: boolean; costUsd: number | null; turns: number | null }
  /**
   * Tokens for one model call. A call can be reported more than once (one
   * message per content block); the last report for a `messageId` is final.
   */
  | { kind: "usage"; messageId: string; model: string; usage: TokenUsage }
  | { kind: "limits"; reading: RateLimitReading }
  /** Any other output line: stderr, or stdout the adapter doesn't understand. */
  | { kind: "output"; stream: "stdout" | "stderr"; line: string };

export interface AgentRunInput {
  sandbox: Sandbox;
  /** The prompt file, relative to the sandbox's workdir. Forge writes it before the run. */
  promptFile: string;
  /** Model name for the tool, e.g. `sonnet`. */
  model: string;
  /** Forge's MCP endpoint for this run (the agent API), and the run's token for it. */
  mcp?: { url: string; token: string };
  /** The owner approved this ticket to change CI (Phase 4 task 17): the guard hook lets it edit workflows. */
  allowCi?: boolean;
}

export interface AgentRun {
  /** Events in the order they happen, ending when the agent exits. */
  events: AsyncIterable<AgentEvent>;
  exited: Promise<number>;
  kill(): void;
}

export interface AgentAdapter {
  /** The kind of sandbox the agent needs. */
  readonly sandboxKind: NonNullable<SandboxSpec["kind"]>;
  /** Hosts the tool itself needs, such as its model API. Forge adds them to agent sandboxes only. */
  readonly hosts: readonly string[];
  /** Start the agent in the run folder (the sandbox's workdir). */
  run(input: AgentRunInput): Promise<AgentRun>;
}
