/**
 * Agent adapters: how Forge runs a coding agent inside a sandbox. Both
 * adapters run everything through `Sandbox.exec`, so they work with any runner.
 */
import type { Sandbox, SandboxSpec } from "../runner/runner";

export type AgentEvent =
  /** Text the agent wrote. */
  | { kind: "text"; text: string }
  /** The agent called a tool. */
  | { kind: "tool"; name: string }
  /** The agent's own end-of-run report. `costUsd` is what the tool says it spent, if it says. */
  | { kind: "result"; ok: boolean; costUsd: number | null; turns: number | null }
  /** Any other output line: stderr, or stdout the adapter doesn't understand. */
  | { kind: "output"; stream: "stdout" | "stderr"; line: string };

export interface AgentRunInput {
  sandbox: Sandbox;
  /** The prompt file, relative to the sandbox's workdir. Forge writes it before the run. */
  promptFile: string;
  /** Model name for the tool, e.g. `sonnet`. */
  model: string;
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
  /** Start the agent in the run folder (the sandbox's workdir). */
  run(input: AgentRunInput): Promise<AgentRun>;
}
