import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { HealthMonitor } from "../../src/core/health";
import { openState } from "../../src/core/db";
import { FakeRunner } from "../../src/runner/fake";
import type { Runner } from "../../src/runner/runner";
import { OWNER_HEADER, startAdminServer, type AdminServer } from "../../src/server/admin";
import { tempDir } from "../helpers";

const answers = (codes: Record<string, number | Error>) => async (url: string) => {
  const c = codes[new URL(url).host];
  if (c instanceof Error) throw c;
  return new Response("", { status: c ?? 200 });
};
const OK = answers({ "api.github.com": 200, "api.anthropic.com": 401 });

describe("the health check", () => {
  test("passes when a sandbox starts and GitHub and the model API answer; a 401 from the model still counts as reachable", async () => {
    const root = tempDir();
    const runner = new FakeRunner([join(root, ".forge")]);
    const m = new HealthMonitor();
    expect(m.status()).toMatchObject({ ready: false, ok: false });
    const h = await m.run({ runner, runsDir: join(root, "runs"), fetchFn: OK });
    expect(h).toMatchObject({ ready: true, ok: true });
    expect(h.checks.map((c) => [c.name, c.ok])).toEqual([["app", true], ["sandbox", true], ["github", true], ["model", true]]);
    expect(runner.started[0]).toMatchObject({ name: "forge-health", egress: [], kind: "plain" });
    expect(await runner.list()).toEqual([]);
  });

  test("fails, saying why, when a sandbox won't start or a service can't be reached", async () => {
    const root = tempDir();
    const broken: Runner = { start: async () => Promise.reject(new Error("no images")), stop: async () => {}, list: async () => [] };
    const h = await new HealthMonitor().run({ runner: broken, runsDir: join(root, "runs"), fetchFn: answers({ "api.github.com": new Error("ENOTFOUND"), "api.anthropic.com": 503 }) });
    expect(h).toMatchObject({ ready: true, ok: false });
    expect(h.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([
      "a check sandbox didn't start: no images",
      "api.github.com can't be reached: ENOTFOUND",
      "api.anthropic.com answered 503",
    ]);
  });
});

describe("GET /healthz", () => {
  let server: AdminServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  test("answers this machine, not the tailnet", async () => {
    const home = tempDir();
    const health = new HealthMonitor();
    server = startAdminServer({ db: openState(home), home, owners: ["o@example.com"], sandboxes: 1, health }, 0);
    const local = await fetch(`${server.url}/healthz`);
    expect(local.status).toBe(200);
    expect(await local.json()).toMatchObject({ ready: false, checks: [{ name: "app", ok: true }] });
    // Through tailscale serve every request carries an identity; a non-owner is refused as for any route.
    expect((await fetch(`${server.url}/healthz`, { headers: { [OWNER_HEADER]: "stranger@example.com" } })).status).toBe(403);
  });
});
