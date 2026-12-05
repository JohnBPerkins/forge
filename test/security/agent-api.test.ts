/**
 * Phase 3, task 5: the agent API is the one thing on the host a sandbox may
 * reach, and it isn't the admin API. Each API serves none of the other's
 * routes, a run's token opens only its own run, and, with FORGE_INTEGRATION=1
 * (CI's security job, and validator), a real sandbox reaches the agent API by
 * its allowed port but not the admin API on the same machine.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openState } from "../../src/core/db";
import { startRun } from "../../src/core/runs";
import { addTicket } from "../../src/core/tickets";
import type { Sandbox } from "../../src/runner/runner";
import { SbxRunner } from "../../src/runner/sbx";
import { adminHandler, OWNER_HEADER, startAdminServer, type AdminServer } from "../../src/server/admin";
import { AgentApi } from "../../src/server/agent";
import { tempDir } from "../helpers";
import { INTEGRATION } from "./harness";

const OWNER = "owner@example.com";

function state() {
  const home = tempDir();
  const db = openState(home);
  const t = addTicket(db, { project: "site", title: "Say hello" });
  return { home, db, ref: { runId: startRun(db, t.id, "implement").id, ticketId: t.id, stage: "implement" as const } };
}

test("the admin API serves no MCP, and the agent API none of the admin API's routes, even as the owner", async () => {
  const s = state();
  const admin = adminHandler({ db: s.db, home: s.home, owners: [OWNER], sandboxes: 1 });
  const r = await admin(new Request("http://127.0.0.1/mcp", { method: "POST", headers: { [OWNER_HEADER]: OWNER, "Content-Type": "application/json" }, body: "{}" }));
  expect(r.status).toBe(404);
  const api = new AgentApi({ db: s.db, home: s.home });
  try {
    for (const path of ["/api/me", "/api/board", "/api/stop-all", "/api/tickets/1/approve"]) {
      const res = await fetch(`http://127.0.0.1:${api.port}${path}`, { method: "POST", headers: { [OWNER_HEADER]: OWNER } });
      expect(res.status, path).toBe(404);
    }
  } finally {
    await api.stop();
  }
});

test("only a running run's own token is accepted", async () => {
  const s = state();
  const api = new AgentApi({ db: s.db, home: s.home });
  try {
    const list = (token: string) =>
      fetch(`http://127.0.0.1:${api.port}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    const token = api.register(s.ref);
    expect((await list(token)).status).toBe(200);
    expect((await list("f".repeat(64))).status).toBe(401);
    api.unregister(token);
    expect((await list(token)).status).toBe(401);
  } finally {
    await api.stop();
  }
});

describe.skipIf(!INTEGRATION)("from a real sandbox", () => {
  const runner = new SbxRunner([]);
  const name = `forge-agent-api-${process.pid}`;
  let s: ReturnType<typeof state>;
  let api: AgentApi;
  let admin: AdminServer;
  let box: Sandbox;
  beforeAll(async () => {
    s = state();
    api = new AgentApi({ db: s.db, home: s.home });
    admin = startAdminServer({ db: s.db, home: s.home, owners: [OWNER], sandboxes: 1 }, 0);
    // What a run's sandbox gets: the agent API's port on the host, and nothing else of the host.
    box = await runner.start({ name, mount: tempDir(), egress: [`localhost:${api.port}`], cpus: 1, memoryGb: 1, env: {} });
  });
  afterAll(async () => {
    await runner.stop(name);
    await api.stop();
    await admin.stop();
  });

  async function curl(args: string): Promise<{ code: string; body: string }> {
    const h = box.exec(["sh", "-c", `curl -sk -m 10 -w '\\n%{http_code}' ${args}`]);
    let out = "";
    for await (const l of h.lines) if (l.stream === "stdout") out += `${l.line}\n`;
    await h.exited;
    const lines = out.trimEnd().split("\n");
    return { code: lines.at(-1) ?? "", body: lines.slice(0, -1).join("\n") };
  }

  test("reaches the agent API with its run's token", async () => {
    const token = api.register(s.ref);
    const r = await curl(`-X POST -H 'Authorization: Bearer ${token}' -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' http://${runner.hostAlias}:${api.port}/mcp`);
    expect(r.code).toBe("200");
    expect(r.body).toContain("propose_ticket");
  }, 300_000);

  test("doesn't reach the admin API, even claiming to be the owner", async () => {
    const port = new URL(admin.url).port;
    for (const host of [runner.hostAlias, "gateway.docker.internal", "127.0.0.1"]) {
      const r = await curl(`-H '${OWNER_HEADER}: ${OWNER}' http://${host}:${port}/api/me`);
      expect(r.code, host).not.toBe("200");
      expect(r.body, host).not.toContain(OWNER);
    }
  }, 300_000);
});
