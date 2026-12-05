/**
 * End to end with no network: `forge init`, a manifest over a local origin, a
 * ticket added through the app's API, one turn of the loop (fake sandbox
 * runner, scripted agent, fake GitHub), then the ticket's detail and board
 * entry as the app sees them.
 */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli";
import { FakeAgent, type FakeAgentScript } from "../src/agents/fake";
import { loadConfig } from "../src/core/config";
import { openState } from "../src/core/db";
import { Loop } from "../src/core/loop";
import { paths } from "../src/core/paths";
import { git } from "../src/git/git";
import { FakeGitHubClient } from "../src/git/github";
import { FakeRunner } from "../src/runner/fake";
import { adminHandler, OWNER_HEADER, WRITE_HEADER } from "../src/server/admin";
import type { Board, TicketDetail } from "../src/server/views";
import { makeOrigin, plantedAwsKey } from "./fixtures";
import { capture, tempDir } from "./helpers";

const OWNER = "owner@example.com";
const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt saying hello.", proposed_tickets: [], notes: "Nothing else to flag." };
const COMMIT_HELLO = 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "Add hello.txt"';

async function e2e(script: FakeAgentScript) {
  const root = tempDir();
  const home = join(root, ".forge");
  expect(await main(["init"], capture(), { FORGE_HOME: home })).toBe(0);
  const origin = await makeOrigin(root, "site");
  writeFileSync(
    join(paths(home).projects, "site.yaml"),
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
reviews: []
`,
  );

  const db = openState(home);
  const config = loadConfig(home);
  const handle = adminHandler({ db, home, owners: [OWNER], sandboxes: config.sandboxes });
  const call = async <T,>(method: string, path: string, body?: unknown) => {
    const r = await handle(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers: { [OWNER_HEADER]: OWNER, ...(body !== undefined && { [WRITE_HEADER]: "1", "Content-Type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    return (await r.json()) as T;
  };

  const added = await call<{ ticket: { id: number } }>("POST", "/api/tickets", {
    project: "site",
    title: "Say hello",
    accept: 'test "$(cat site/hello.txt)" = hello',
  });
  const id = added.ticket.id;

  const runner = new FakeRunner([home]);
  const github = new FakeGitHubClient();
  const loop = new Loop({ db, home, config, runner, agent: new FakeAgent(script), github, maxAgents: () => 1 });
  const outcome = await loop.runOnce();

  const detail = await call<TicketDetail>("GET", `/api/tickets/${id}`);
  const board = await call<Board>("GET", "/api/board");
  const kinds = detail.history.map((h) => h.kind);
  const text = detail.history.map((h) => h.text.join("\n")).join("\n");
  const pushed = (await git(origin, ["for-each-ref", "--format=%(refname)", "refs/heads/agent/"])).trim();
  return { id, origin, github, outcome, detail, board, kinds, text, pushed };
}

describe("end to end", () => {
  test("a passing ticket: every step is logged, the branch is pushed and the PR waits for review", async () => {
    const r = await e2e({
      script: COMMIT_HELLO,
      result: SUCCESS,
      usage: [{ model: "claude-sonnet-5-5", input: 20_000, output: 3_000, cacheRead: 100_000 }],
    });

    expect(r.outcome).toMatchObject({ state: "done", prs: [{ repo: "you/site", pr: { url: "https://github.com/you/site/pull/1" } }] });
    expect(r.pushed).toBe(`refs/heads/agent/${r.id}`);
    expect(r.github.requests[0]?.body).toContain("Added hello.txt saying hello.");
    expect(r.github.requests[0]?.body).toContain("✅ **accept**");

    expect(r.kinds).toEqual([
      "ticket.added", "ticket.state", "ticket.claimed", "run.start", "workspace",
      "sandbox.start", "agent.start", "sandbox.stop", "spend", "agent.exit",
      "commits", "result", "check", "check", "check",
      "sandbox.start", "check", "check", "sandbox.stop",
      "push", "pr", "run.end", "ticket.state",
    ]);
    expect(r.detail.ticket.state).toBe("done");
    expect(r.detail.result).toEqual({ outcome: "success", summary: "Added hello.txt saying hello.", notes: "Nothing else to flag." });
    expect(r.detail.checks.map((c) => [c.name, c.ok])).toEqual([["ci-guard", true], ["paths", true], ["secret-scan", true], ["check", true], ["accept", true]]);
    expect(r.text).toContain("queued -> running");
    expect(r.text).toContain("forge-run-1");
    expect(r.text).toContain("1 model call, $0.08 API-equivalent");
    expect(r.text).toContain("pass secret-scan (site): no secrets found");
    expect(r.text).toMatch(/pass accept: passed · [\d.]+ s/);
    expect(r.text).toContain(`you/site agent/${r.id}`);
    expect(r.text).toContain("running -> done");
    // The open PR waits in Needs you.
    expect(r.board.items.find((i) => i.id === r.id)).toMatchObject({ kind: "pr", prs: [{ number: 1, state: "open" }] });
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
      "commits", "result", "check", "check", "check", "problem",
      "run.end", "ticket.state",
    ]);
    expect(r.detail.ticket.reason).toContain("check failed: secret-scan (site)");
    expect(r.text).toMatch(/FAIL secret-scan \(site\): \d+ possible secret/);
    expect(r.text).toContain("aws.ini:1 aws-access-token");
    expect(r.text).toContain("running -> needs_you");
    expect(r.board.items.find((i) => i.id === r.id)?.kind).toBe("needs_you");
  });
});
