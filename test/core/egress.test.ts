import { describe, expect, test } from "bun:test";
import { FakeAgent } from "../../src/agents/fake";
import { agentEgress, checkEgress, covers, MODEL_HOSTS } from "../../src/core/egress";
import { runTicket } from "../../src/core/flow";
import { parseManifest } from "../../src/core/manifest";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge } from "../fixtures";

const manifest = (egress: string[]) =>
  parseManifest(
    `project: site
repos:
  - name: you/site
    url: https://github.com/you/site.git
    check: bun test
agents:
  implementer: claude-code/sonnet
limits:
  spend_per_run_usd: 4
  minutes_per_run: 30
concurrency:
  max_agents: 1
permissions:
  push: "agent/*"
egress: [${egress.map((e) => JSON.stringify(e)).join(", ")}]
`,
    "/x/projects/site.yaml",
  );

describe("egress", () => {
  test("a wildcard covers subdomains, not the bare domain", () => {
    expect(covers("*.anthropic.com", "api.anthropic.com")).toBe(true);
    expect(covers("api.anthropic.com", "api.anthropic.com")).toBe(true);
    expect(covers("*.anthropic.com", "anthropic.com")).toBe(false);
    expect(covers("*.npmjs.org", "api.anthropic.com")).toBe(false);
  });

  test("agent sandboxes get the project's hosts plus the tool's; check sandboxes only the project's", () => {
    const m = manifest(["registry.npmjs.org"]);
    expect(agentEgress(m, MODEL_HOSTS)).toEqual(["registry.npmjs.org", "api.anthropic.com"]);
    expect(checkEgress(m)).toEqual(["registry.npmjs.org"]);
  });

  test("a manifest that lists the model API doesn't give it to check sandboxes", () => {
    const m = manifest(["api.anthropic.com", "*.anthropic.com", "github.com"]);
    expect(agentEgress(m, MODEL_HOSTS)).toEqual(["api.anthropic.com", "*.anthropic.com", "github.com"]);
    expect(checkEgress(m)).toEqual(["github.com"]);
  });

  test("a run gives its agent and check sandboxes those lists", async () => {
    const s = await makeToyForge({ egress: ["api.anthropic.com", "github.com"] });
    const runner = new FakeRunner([s.home]);
    const agent = new FakeAgent({
      script: 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "add hello"',
      result: { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] },
      hosts: [...MODEL_HOSTS],
    });
    await runTicket({ db: s.db, home: s.home, config: s.config, runner, agent, github: new FakeGitHubClient(), token: undefined }, s.ticketId);
    expect(runner.started.map((b) => [b.name.replace(/\d+$/, "N"), b.egress])).toEqual([
      ["forge-run-N", ["api.anthropic.com", "github.com"]],
      ["forge-check-N", ["github.com"]],
    ]);
  });
});
