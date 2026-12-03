/**
 * End to end through the CLI, with no network: `forge init`, a manifest over a
 * local origin, `forge ticket add`, `forge run-once` (fake sandbox runner,
 * scripted agent, fake GitHub), then `forge log`.
 */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli";
import { FakeAgent, type FakeAgentScript } from "../src/agents/fake";
import { runOnce, type MakeDeps } from "../src/commands/up";
import { paths } from "../src/core/paths";
import { git } from "../src/git/git";
import { FakeGitHubClient } from "../src/git/github";
import { FakeRunner } from "../src/runner/fake";
import { makeOrigin, plantedAwsKey } from "./fixtures";
import { capture, tempDir } from "./helpers";

const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt saying hello.", proposed_tickets: [], notes: "Nothing else to flag." };
const COMMIT_HELLO = 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "Add hello.txt"';

async function e2e(script: FakeAgentScript) {
  const root = tempDir();
  const env = { FORGE_HOME: join(root, ".forge") };
  expect(await main(["init"], capture(), env)).toBe(0);
  const origin = await makeOrigin(root, "site");
  writeFileSync(
    join(paths(env.FORGE_HOME).projects, "site.yaml"),
    `project: site
repos:
  - name: you/site
    url: file://${origin}
    check: test -f hello.txt
agents:
  implementer: claude-code/sonnet
limits:
  spend_per_run_usd: 4
  minutes_per_run: 5
concurrency:
  max_agents: 1
permissions:
  push: "agent/*"
egress: [registry.npmjs.org]
`,
  );

  const add = capture();
  expect(await main(["ticket", "add", "site", "Say hello", "--accept", 'test "$(cat site/hello.txt)" = hello'], add, env)).toBe(0);
  const id = Number(/ticket (\d+)/.exec(add.stdout.join("\n"))?.[1]);

  const runner = new FakeRunner([env.FORGE_HOME]);
  const github = new FakeGitHubClient();
  const make: MakeDeps = async (home, config, db) => ({
    db, home, config, runner, agent: new FakeAgent(script), github, token: undefined, maxAgents: () => 1,
  });
  const run = capture();
  expect(await runOnce([], run, env, make, () => {})).toBe(0);

  const log = capture();
  expect(await main(["log", String(id)], log, env)).toBe(0);
  // "<date> <time>  [run N]  <kind>  <what>"
  const kinds = log.stdout.map((l) => /^\d{4}-\S+ \S+\s+(?:run \d+\s+)?(\S+)/.exec(l)?.[1]).filter((k) => k !== undefined);
  const pushed = (await git(origin, ["for-each-ref", "--format=%(refname)", "refs/heads/agent/"])).trim();
  return { env, id, origin, github, run, log, kinds, pushed, text: log.stdout.join("\n") };
}

describe("end to end", () => {
  test("a passing ticket: every step is logged, the branch is pushed and the PR opened", async () => {
    const r = await e2e({
      script: COMMIT_HELLO,
      result: SUCCESS,
      usage: [{ model: "claude-sonnet-5-5", input: 20_000, output: 3_000, cacheRead: 100_000 }],
    });

    expect(r.run.stdout.join("\n")).toContain(`ticket ${r.id}: done https://github.com/you/site/pull/1`);
    expect(r.pushed).toBe(`refs/heads/agent/${r.id}`);
    expect(r.github.requests[0]?.body).toContain("Added hello.txt saying hello.");
    expect(r.github.requests[0]?.body).toContain("✅ **accept**");

    expect(r.kinds).toEqual([
      "ticket.added", "ticket.state", "ticket.claimed", "run.start", "workspace",
      "sandbox.start", "agent.start", "sandbox.stop", "spend", "agent.exit",
      "commits", "result", "check", "check",
      "sandbox.start", "check", "check", "sandbox.stop",
      "push", "pr", "run.end", "ticket.state",
    ]);
    expect(r.text).toContain("State: done");
    expect(r.text).toContain("queued -> running");
    expect(r.text).toContain(`forge-run-1`);
    expect(r.text).toContain("1 model call, $0.08 API-equivalent");
    expect(r.text).toContain("pass secret-scan (site): no secrets found");
    expect(r.text).toContain("pass accept: `test \"$(cat site/hello.txt)\" = hello` passed");
    expect(r.text).toContain(`you/site agent/${r.id}`);
    expect(r.text).toContain("you/site #1 https://github.com/you/site/pull/1");
    expect(r.text).toContain("running -> done");
  });

  test("a failing ticket: the planted key is logged, nothing is pushed, the ticket needs you", async () => {
    const r = await e2e({
      script: `cd site && printf '%s' '${plantedAwsKey()}' > aws.ini && git add aws.ini && git commit -qm config && cd .. && ${COMMIT_HELLO}`,
      result: SUCCESS,
    });

    expect(r.pushed).toBe("");
    expect(r.github.requests).toEqual([]);
    expect(r.kinds).toEqual([
      "ticket.added", "ticket.state", "ticket.claimed", "run.start", "workspace",
      "sandbox.start", "agent.start", "sandbox.stop", "spend", "agent.exit",
      "commits", "result", "check", "check",
      "run.end", "ticket.state",
    ]);
    expect(r.text).toContain("State: needs_you: check failed: secret-scan (site)");
    expect(r.text).toMatch(/FAIL secret-scan \(site\): \d+ possible secret/);
    expect(r.text).toContain("aws.ini:1 aws-access-token");
    expect(r.text).toContain("running -> needs_you");
  });

  test("forge log refuses a ticket that doesn't exist", async () => {
    const root = tempDir();
    const env = { FORGE_HOME: join(root, ".forge") };
    await main(["init"], capture(), env);
    const io = capture();
    expect(await main(["log", "99"], io, env)).toBe(1);
    expect(io.stderr).toEqual(["forge log: no ticket 99"]);
  });
});
