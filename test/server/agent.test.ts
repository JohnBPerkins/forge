import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent } from "../../src/agents/fake";
import { approveEpic } from "../../src/core/epics";
import { runTicket } from "../../src/core/flow";
import { ticketEvents } from "../../src/core/events";
import { paths } from "../../src/core/paths";
import { startRun } from "../../src/core/runs";
import { addIdea, getTicket, setSpec, transition, type Ticket } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { AgentApi } from "../../src/server/agent";
import { makeToyForge, type ToyOptions } from "../fixtures";

const PLAN = [
  { key: "feed", title: "Add the feed", body: "", paths: ["site/feed"], accept: null, depends_on: [] },
  { key: "docs", title: "Document it", body: "", paths: ["site/README.md"], accept: null, depends_on: [] },
];

/** The toy Forge with an approved epic over PLAN, its first child claimed, and an agent API. */
async function setup(opts: ToyOptions & { fetchFn?: (u: string, init: RequestInit) => Promise<Response> } = {}) {
  const s = await makeToyForge(opts);
  transition(s.db, s.ticketId, "needs_you");
  const idea = addIdea(s.db, "An RSS feed.");
  setSpec(s.db, idea.id, { project: "toy", new_project: null, title: "RSS", body: "Add a feed." });
  s.db.run("UPDATE tickets SET type = 'epic', state = 'needs_you', plan = ? WHERE id = ?", [JSON.stringify(PLAN), idea.id]);
  const [child] = approveEpic(s.db, s.home, idea.id);
  transition(s.db, child!.id, "running");
  const api = new AgentApi({ db: s.db, home: s.home, ...(opts.fetchFn !== undefined && { fetchFn: opts.fetchFn }) });
  apis.push(api);
  const token = api.register({ runId: startRun(s.db, child!.id, "implement").id, ticketId: child!.id, stage: "implement" });
  let id = 0;
  const rpc = async (method: string, params: object = {}, auth = token) => {
    const r = await fetch(`http://127.0.0.1:${api.port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    return { status: r.status, body: r.status === 200 ? ((await r.json()) as { result?: Record<string, unknown>; error?: { message: string } }) : null };
  };
  const call = async (name: string, args: object) => (await rpc("tools/call", { name, arguments: args })).body?.result as { content: { text: string }[]; isError?: boolean };
  return { ...s, api, token, rpc, call, child: child!, epicId: idea.id };
}

const apis: AgentApi[] = [];
afterEach(async () => {
  for (const a of apis.splice(0)) await a.stop();
});

const kids = (s: Awaited<ReturnType<typeof setup>>) => s.db.query<Ticket, [number]>("SELECT * FROM tickets WHERE parent_id = ? ORDER BY id").all(s.epicId);

describe("propose_ticket", () => {
  test("inside the epic's planned paths and limits, a proposal is queued as the epic's child, one level deeper", async () => {
    const s = await setup();
    const r = await s.call("propose_ticket", { title: "Add feed tests", body: "Cover empty feeds.", paths: ["site/feed/feed.test.ts"], accept: "cd site && bun test feed" });
    const t = kids(s).at(-1)!;
    expect(r.content[0]!.text).toBe(`Queued as ticket #${t.id}.`);
    expect(t).toMatchObject({ title: "Add feed tests", state: "queued", parent_id: s.epicId, depth: 2, accept: "cd site && bun test feed", paths: '["site/feed/feed.test.ts"]' });
    expect(ticketEvents(s.db, s.child.id).map((e) => e.kind)).toContain("ticket.proposed");
  });

  test("outside the planned paths, it waits for the owner with the reason", async () => {
    const s = await setup();
    const r = await s.call("propose_ticket", { title: "Rewrite the router", body: "", paths: ["site/router.ts"] });
    const t = kids(s).at(-1)!;
    expect(t.state).toBe("needs_you");
    expect(t.reason).toBe(`proposed by #${s.child.id}, outside what runs on its own: it changes paths outside epic #${s.epicId}'s plan: site/router.ts`);
    expect(r.content[0]!.text).toContain("it waits for the owner");
  });

  test("past the depth limit, it waits", async () => {
    const s = await setup({ limitsExtra: "  ticket_depth: 1\n" });
    await s.call("propose_ticket", { title: "More feed work", body: "", paths: ["site/feed/x.ts"] });
    expect(kids(s).at(-1)!.reason).toContain("it would be 2 deep, past the limit of 1");
  });

  test("past the epic's ticket count, it waits", async () => {
    const s = await setup({ limitsExtra: "  child_tickets_per_epic: 2\n" });
    await s.call("propose_ticket", { title: "More feed work", body: "", paths: ["site/feed/x.ts"] });
    expect(kids(s).at(-1)!.reason).toContain(`epic #${s.epicId} already has 2 tickets, its limit`);
  });

  test("from a ticket outside any epic, it waits", async () => {
    const s = await setup();
    transition(s.db, s.ticketId, "queued");
    transition(s.db, s.ticketId, "running");
    const token = s.api.register({ runId: startRun(s.db, s.ticketId, "implement").id, ticketId: s.ticketId, stage: "implement" });
    await s.rpc("tools/call", { name: "propose_ticket", arguments: { title: "Follow-up", body: "", paths: ["site/a.ts"] } }, token);
    const t = s.db.query<Ticket, []>("SELECT * FROM tickets ORDER BY id DESC LIMIT 1").get()!;
    expect(t).toMatchObject({ state: "needs_you", parent_id: null });
    expect(t.reason).toContain("it isn't part of an approved epic");
  });

  test("bad arguments are refused, and nothing is created", async () => {
    const s = await setup();
    const before = kids(s).length;
    for (const args of [{ body: "", paths: ["site/a"] }, { title: "x", body: "", paths: ["/etc/passwd"] }, { title: "x", body: "", paths: ["site/../../x"] }, { title: "two\nlines", body: "", paths: ["site/feed/a"] }]) {
      expect((await s.call("propose_ticket", args)).isError).toBe(true);
    }
    expect(kids(s)).toHaveLength(before);
  });
});

describe("the agent API", () => {
  test("answers MCP's initialize and lists Forge's own tools", async () => {
    const s = await setup();
    const init = await s.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "x" } });
    expect(init.body?.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    const tools = (await s.rpc("tools/list")).body?.result?.tools as { name: string }[];
    expect(tools.map((t) => t.name)).toEqual(["report", "propose_ticket", "publish_artifact", "suggest_job"]);
    expect((await s.rpc("nope")).body?.error?.message).toBe("method not found: nope");
  });

  test("report puts a message in the ticket's history, and every call is logged", async () => {
    const s = await setup();
    expect((await s.call("report", { message: "Tests are slow; using a fake clock." })).content[0]!.text).toBe("Noted.");
    const events = ticketEvents(s.db, s.child.id);
    expect(events.find((e) => e.kind === "agent.report")?.data).toEqual({ message: "Tests are slow; using a fake clock." });
    expect(events.find((e) => e.kind === "mcp.call")?.data).toEqual({ tool: "report", ok: true });
  });

  test("refuses calls without a run's token, a finished run's token, and every other route", async () => {
    const s = await setup();
    expect((await s.rpc("tools/list", {}, "0".repeat(64))).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${s.api.port}/mcp`, { method: "POST", body: "{}" })).status).toBe(401);
    s.api.unregister(s.token);
    expect((await s.rpc("tools/list")).status).toBe(401);
    // None of the admin API's routes are here, whoever asks.
    for (const path of ["/api/board", "/api/me", "/api/tickets/1/approve", "/"]) {
      expect((await fetch(`http://127.0.0.1:${s.api.port}${path}`, { method: "POST" })).status).toBe(404);
    }
    expect((await fetch(`http://127.0.0.1:${s.api.port}/mcp`)).status).toBe(405);
  });
});

describe("external MCP servers", () => {
  /** A fake MCP server: tools a and b; it answers tools/call over server-sent events, echoing the token it got. */
  function fakeServer() {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const m = (await req.json()) as { id?: number; method: string; params?: { name?: string } };
        seen.push(`${m.method} ${req.headers.get("authorization") ?? "-"} ${req.headers.get("mcp-session-id") ?? "-"}`);
        if (m.id === undefined) return new Response(null, { status: 202 });
        if (m.method === "initialize") return Response.json({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }, { headers: { "Mcp-Session-Id": "s1" } });
        if (m.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "a", description: "Tool a", inputSchema: { type: "object" } }, { name: "b" }] } });
        const reply = { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `called ${m.params?.name} with ${req.headers.get("authorization")}` }] } };
        return new Response(`event: message\ndata: ${JSON.stringify(reply)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    return { server, seen, url: `http://127.0.0.1:${server.port}/mcp` };
  }

  test("only the tools listed for the run's stage are shown and called, with the token from secrets/", async () => {
    const up = fakeServer();
    try {
      // The manifest only takes https URLs; the test rewrites the fake's address on the way out.
      const s = await setup({ manifestExtra: "mcp:\n  tracker:\n    url: https://tracker.example/mcp\n    secret: mcp-tracker\n    stages: [implement]\n    tools: [a]\n", fetchFn: (_u, init) => fetch(up.url, init) });
      writeFileSync(join(paths(s.home).secrets, "mcp-tracker"), "tracker-token\n", { mode: 0o600 });
      const tools = (await s.rpc("tools/list")).body?.result?.tools as { name: string; description: string }[];
      expect(tools.map((t) => t.name)).toEqual(["report", "propose_ticket", "publish_artifact", "suggest_job", "tracker__a"]);
      expect(tools[4]!.description).toBe("Tool a");
      expect((await s.call("tracker__a", {})).content[0]!.text).toBe("called a with Bearer tracker-token");
      // b exists upstream but isn't listed: refused, and never sent upstream.
      const refused = await s.call("tracker__b", {});
      expect(refused).toMatchObject({ isError: true, content: [{ text: "tracker__b isn't a tool this stage may use." }] });
      expect(up.seen.filter((l) => l.startsWith("tools/call"))).toEqual(["tools/call Bearer tracker-token s1"]);
      expect(ticketEvents(s.db, s.child.id).filter((e) => e.kind === "mcp.call").map((e) => e.data)).toEqual([
        { tool: "tracker__a", ok: true },
        { tool: "tracker__b", ok: false, refused: true },
      ]);
    } finally {
      await up.server.stop(true);
    }
  });

  test("a server listed for other stages isn't offered", async () => {
    const s = await setup({ manifestExtra: "mcp:\n  tracker:\n    url: https://tracker.example/mcp\n    stages: [plan]\n    tools: [a]\n" });
    expect(((await s.rpc("tools/list")).body?.result?.tools as { name: string }[]).map((t) => t.name)).toEqual(["report", "propose_ticket", "publish_artifact", "suggest_job"]);
    expect((await s.call("tracker__a", {})).isError).toBe(true);
  });
});

test("a ticket's run can't use another run's token to act as it", async () => {
  const s = await setup();
  const other = s.api.register({ runId: startRun(s.db, s.ticketId, "implement").id, ticketId: s.ticketId, stage: "implement" });
  await s.rpc("tools/call", { name: "report", arguments: { message: "from the other run" } }, other);
  expect(ticketEvents(s.db, s.child.id).some((e) => e.kind === "agent.report")).toBe(false);
  expect(ticketEvents(s.db, s.ticketId).find((e) => e.kind === "agent.report")?.data).toEqual({ message: "from the other run" });
  expect(getTicket(s.db, s.child.id)?.state).toBe("running");
});

test("a run gets the agent API for as long as it runs: its port in the sandbox's egress, a token, and its tools", async () => {
  const s = await makeToyForge();
  const api = new AgentApi({ db: s.db, home: s.home });
  apis.push(api);
  const runner = new FakeRunner([s.home]);
  const call = `curl -sf -X POST "$FORGE_MCP_URL" -H "Authorization: Bearer $FORGE_MCP_TOKEN" -H 'Content-Type: application/json'`;
  const agent = new FakeAgent({
    script: [
      // The agent reports through MCP mid-run, and keeps its token to try again after the run.
      `${call} -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"report","arguments":{"message":"halfway there"}}}'`,
      'printf "%s %s" "$FORGE_MCP_URL" "$FORGE_MCP_TOKEN" > ../mcp-access.txt',
      "cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello",
    ].join("\n"),
    result: { version: 2, stage: "implement", outcome: "success", summary: "Added hello.txt." },
  });
  const o = await runTicket({ db: s.db, home: s.home, config: s.config, runner, agent, github: new FakeGitHubClient(), agentApi: api }, s.ticketId);
  expect(o.state).toBe("done");
  expect(ticketEvents(s.db, s.ticketId).find((e) => e.kind === "agent.report")?.data).toEqual({ message: "halfway there" });
  // The agent sandbox could reach the agent API's port; the check sandbox couldn't.
  expect(runner.started.map((x) => x.egress.includes(`localhost:${api.port}`))).toEqual([true, false]);
  expect(agent.runs[0]?.mcp?.url).toBe(`http://127.0.0.1:${api.port}/mcp`);
  // Once the run is over, its token opens nothing.
  const [url, token] = readFileSync(join(s.config.runs_dir, "mcp-access.txt"), "utf8").split(" ");
  const after = await fetch(url!, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' });
  expect(after.status).toBe(401);
});
