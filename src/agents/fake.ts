/**
 * An agent for tests: runs a scripted shell edit in the run folder (usually a
 * commit), then writes `.forge/result.json`. Works through `Sandbox.exec` like
 * a real agent, so the flow around it is the real one.
 */
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunInput } from "./adapter";

export interface FakeAgentScript {
  /** Shell commands run from the run folder, e.g. `cd site && echo hi > a && git add a && git commit -qm a`. */
  script?: string;
  /** Written to `.forge/result.json` after the script: an object as JSON, a string as is. Omit to write none. */
  result?: object | string;
  exitCode?: number;
  costUsd?: number;
}

export class FakeAgent implements AgentAdapter {
  readonly sandboxKind = "plain" as const;
  readonly runs: AgentRunInput[] = [];

  constructor(private readonly s: FakeAgentScript = {}) {}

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
    const h = input.sandbox.exec(["sh", "-c", sh, "fake-agent", result]);
    const costUsd = this.s.costUsd ?? null;

    async function* events(): AsyncIterable<AgentEvent> {
      for await (const l of h.lines) yield { kind: "output", stream: l.stream, line: l.line };
      yield { kind: "result", ok: (await h.exited) === 0, costUsd, turns: 1 };
    }
    return { events: events(), exited: h.exited, kill: () => h.kill() };
  }
}
