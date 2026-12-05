/**
 * An agent for tests: runs a scripted shell edit in the run folder (usually a
 * commit), then writes `.forge/result.json`. Works through `Sandbox.exec` like
 * a real agent, so the flow around it is the real one.
 */
import type { TokenUsage } from "../core/pricing";
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunInput, RateLimitReading } from "./adapter";

export interface FakeAgentScript {
  /** Shell commands run from the run folder, e.g. `cd site && echo hi > a && git add a && git commit -qm a`. */
  script?: string;
  /** Written to `.forge/result.json` after the script: an object as JSON, a string as is. Omit to write none. */
  result?: object | string;
  exitCode?: number;
  /** The cost the agent reports in its final event. */
  costUsd?: number;
  /** Model calls reported before the script runs, in order. */
  usage?: Array<{ model: string } & Partial<TokenUsage>>;
  /** Rate-limit readings reported before the script runs. */
  limits?: RateLimitReading[];
  /** Hosts the fake tool asks for, as a real tool asks for its model API. */
  hosts?: string[];
}

export class FakeAgent implements AgentAdapter {
  readonly sandboxKind = "plain" as const;
  readonly hosts: readonly string[];
  readonly runs: AgentRunInput[] = [];

  constructor(private readonly s: FakeAgentScript = {}) {
    this.hosts = s.hosts ?? [];
  }

  async run(input: AgentRunInput): Promise<AgentRun> {
    this.runs.push(input);
    const result = this.s.result === undefined ? "" : typeof this.s.result === "string" ? this.s.result : JSON.stringify(this.s.result);
    const sh = [
      "set -e",
      // A subshell, so a `cd` in the script doesn't move where result.json goes.
      `(\n${this.s.script ?? "true"}\n)`,
      'if [ -n "$1" ]; then mkdir -p .forge && printf "%s" "$1" > .forge/result.json; fi',
      `exit ${this.s.exitCode ?? 0}`,
    ].join("\n");
    // A script can call Forge's MCP endpoint the way a real agent would.
    const env = input.mcp === undefined ? {} : { FORGE_MCP_URL: input.mcp.url, FORGE_MCP_TOKEN: input.mcp.token };
    const h = input.sandbox.exec(["sh", "-c", sh, "fake-agent", result], { env });
    const costUsd = this.s.costUsd ?? null;
    const usage = this.s.usage ?? [];
    const limits = this.s.limits ?? [];

    async function* events(): AsyncIterable<AgentEvent> {
      for (const [i, u] of usage.entries()) {
        const { model, ...counts } = u;
        yield {
          kind: "usage",
          messageId: `fake-msg-${i}`,
          model,
          usage: { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, fast: false, usOnly: false, ...counts },
        };
      }
      for (const reading of limits) yield { kind: "limits", reading };
      for await (const l of h.lines) yield { kind: "output", stream: l.stream, line: l.line };
      yield { kind: "result", ok: (await h.exited) === 0, costUsd, turns: 1 };
    }
    return { events: events(), exited: h.exited, kill: () => h.kill() };
  }
}
