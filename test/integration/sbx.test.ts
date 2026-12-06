/**
 * SbxRunner against real Docker Sandboxes. Runs only with FORGE_INTEGRATION=1,
 * on a machine set up as in docs/sbx-notes.md (validator).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { agentEgress, checkEgress, MODEL_HOSTS } from "../../src/core/egress";
import { parseManifest } from "../../src/core/manifest";
import { forgeHome } from "../../src/core/paths";
import type { ExecHandle, Sandbox } from "../../src/runner/runner";
import { SbxRunner } from "../../src/runner/sbx";
import { OWNER_HEADER, startAdminServer, type AdminServer } from "../../src/server/admin";
import { openState } from "../../src/core/db";
import { tempDir } from "../helpers";
import { runnerContract } from "../runner/contract";

const ON = process.env.FORGE_INTEGRATION === "1";
const SLOW = 180_000;

runnerContract("SbxRunner (real sbx)", () => {
  const forbidden = join(tempDir(), ".forge");
  return { runner: new SbxRunner([forbidden]), forbidden };
}, SLOW, !ON);

async function run(h: ExecHandle): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  for await (const l of h.lines) lines.push(l.line);
  return { code: await h.exited, out: lines.join("\n") };
}

describe.skipIf(!ON)("SbxRunner on validator", () => {
  const runner = new SbxRunner([forgeHome()]);
  // A name the runner owns, so list() reports it; large enough not to meet a real run's id.
  const name = `forge-run-${process.pid}9999`;
  const mount = join(tempDir(), "run");
  // Stands in for ~/.forge in case it doesn't exist yet on this machine.
  const probe = join(homedir(), `.forge-probe-${process.pid}`);
  let box: Sandbox;

  beforeAll(async () => {
    await runner.preflight();
    mkdirSync(mount);
    mkdirSync(probe);
    writeFileSync(join(probe, "secret"), "must not be visible\n");
  });
  afterAll(async () => {
    await runner.stop(name);
    rmSync(probe, { recursive: true, force: true });
  });

  test("starts a sandbox, runs echo, and hides the control folder and home", async () => {
    box = await runner.start({ name, mount, egress: ["github.com"], cpus: 2, memoryGb: 4, env: {} });
    expect(await run(box.exec(["echo", "hello"]))).toEqual({ code: 0, out: "hello" });
    for (const p of [forgeHome(), probe, join(probe, "secret")]) {
      expect((await run(box.exec(["sh", "-c", `test -e '${p}'`]))).code).not.toBe(0);
    }
  }, SLOW);

  test("files the sandbox writes are readable and removable on the host", async () => {
    expect((await run(box.exec(["sh", "-c", "mkdir -p sub && echo from-sandbox > sub/out.txt"]))).code).toBe(0);
    const file = join(mount, "sub", "out.txt");
    console.log(`file written in the sandbox: uid ${statSync(file).uid}, Forge runs as uid ${process.getuid?.()}`);
    expect(readFileSync(file, "utf8")).toBe("from-sandbox\n");
    rmSync(join(mount, "sub"), { recursive: true });
  }, SLOW);

  test("only allowlisted hosts are reachable", async () => {
    const box = await runner.start({ name: `${name}-net`, mount: tempDir(), egress: ["github.com"], cpus: 1, memoryGb: 1, env: {} });
    try {
      // sbx's proxy answers a blocked host with HTTP 403; curl prints 000 if it can't connect at all.
      const status = async (url: string) => (await run(box.exec(["sh", "-c", `curl -s -m 10 -o /dev/null -w '%{http_code}' ${url}`]))).out.trim();
      expect(Number(await status("https://github.com"))).toBeWithin(200, 400);
      expect(["403", "000"]).toContain(await status("https://example.com"));
      expect(["403", "000"]).toContain(await status("https://api.anthropic.com"));
      // The sandbox's own allow rule mustn't make Forge's machine-wide check fail.
      console.log(Bun.spawnSync(["sbx", "policy", "ls"]).stdout.toString());
      await runner.preflight();
      const login = await run(box.exec(["sh", "-c", "test -e ~/.claude/.credentials.json && echo yes || echo no"]));
      console.log(`Claude login file in a shell (check) sandbox: ${login.out.trim()}`);
    } finally {
      await runner.stop(`${name}-net`);
    }
  }, SLOW);

  test("stop destroys the sandbox", async () => {
    await runner.stop(name);
    expect(await runner.list()).not.toContain(name);
  }, SLOW);
});

describe.skipIf(!ON)("egress per project (Phase 2 task 6)", () => {
  const runner = new SbxRunner([forgeHome()]);
  const id = process.pid;
  const project = (name: string, egress: string[]) =>
    parseManifest(
      `project: ${name}\nrepos:\n  - name: you/${name}\n    url: https://github.com/you/${name}.git\n    check: "true"\n` +
        `agents:\n  implementer: claude-code/sonnet\nlimits:\n  spend_per_run_usd: 1\n  minutes_per_run: 5\n` +
        `concurrency:\n  max_agents: 1\npermissions:\n  push: "agent/*"\negress: [${egress.join(", ")}]\n`,
      `/x/projects/${name}.yaml`,
    );
  // Two projects with different hosts. B also lists the model API, which its check sandboxes must still not reach.
  const a = project("alpha", ["registry.npmjs.org"]);
  const b = project("beta", ["pypi.org", "api.anthropic.com"]);
  const names: string[] = [];
  afterAll(async () => {
    for (const n of names) await runner.stop(n);
  });

  async function box(name: string, egress: string[], kind?: "agent") {
    names.push(name);
    return runner.start({ name, mount: tempDir(), egress, cpus: 1, memoryGb: 1, env: {}, ...(kind !== undefined && { kind }) });
  }
  const status = async (s: Sandbox, url: string) => (await run(s.exec(["sh", "-c", `curl -s -m 10 -o /dev/null -w '%{http_code}' ${url}`]))).out.trim();
  const reachable = (code: string) => Number(code) >= 200 && Number(code) < 400;

  test("each project's sandboxes reach its own hosts and not the other's", async () => {
    const agentA = await box(`forge-itest-${id}-alpha`, agentEgress(a, MODEL_HOSTS), "agent");
    const checkB = await box(`forge-itest-${id}-beta-check`, checkEgress(b));
    expect(reachable(await status(agentA, "https://registry.npmjs.org"))).toBe(true);
    expect(["403", "000"]).toContain(await status(agentA, "https://pypi.org"));
    expect(reachable(await status(checkB, "https://pypi.org"))).toBe(true);
    expect(["403", "000"]).toContain(await status(checkB, "https://registry.npmjs.org"));
  }, SLOW);

  test("an agent sandbox reaches the model API; a check sandbox doesn't, even when the manifest lists it", async () => {
    const agentB = await box(`forge-itest-${id}-beta`, agentEgress(b, MODEL_HOSTS), "agent");
    const checkB = await box(`forge-itest-${id}-beta-check2`, checkEgress(b));
    // Any HTTP answer from Anthropic (401 without a key) means it was reached; sbx's proxy answers 403 for a blocked host.
    const fromAgent = await status(agentB, "https://api.anthropic.com/v1/models");
    console.log(`model API from an agent sandbox: HTTP ${fromAgent}; from a check sandbox: see below`);
    expect(fromAgent).not.toBe("000");
    expect(fromAgent).not.toBe("403");
    expect(["403", "000"]).toContain(await status(checkB, "https://api.anthropic.com/v1/models"));
  }, SLOW);
});

/** Every address a sandbox might use to reach this machine, with the admin API's port. */
function hostTargets(port: number): string[] {
  const ips = Object.values(networkInterfaces())
    .flat()
    .filter((a) => a !== undefined && a.family === "IPv4" && !a.internal)
    .map((a) => a!.address);
  const targets = ["host.docker.internal", "gateway.docker.internal", "127.0.0.1", ...ips].map((h) => `http://${h}:${port}/api/me`);
  // A machine without Tailscale (CI's runners) has no tailnet name to probe.
  const ts = Bun.which("tailscale") === null ? null : Bun.spawnSync(["tailscale", "status", "--json"], { stderr: "ignore" });
  if (ts?.success === true) {
    const dns = (JSON.parse(ts.stdout.toString()) as { Self?: { DNSName?: string } }).Self?.DNSName?.replace(/\.$/, "");
    if (dns) targets.push(`https://${dns}/api/me`, `http://${dns}:${port}/api/me`);
  }
  return targets;
}

describe.skipIf(!ON)("the admin API from inside a sandbox", () => {
  const name = `forge-itest-admin-${process.pid}`;
  const runner = new SbxRunner([forgeHome()]);
  const owner = "owner@example.com";
  let admin: AdminServer;
  beforeAll(() => {
    const home = tempDir();
    admin = startAdminServer({ db: openState(home), home, owners: [owner], sandboxes: 1 }, 0);
  });
  afterAll(async () => {
    await runner.stop(name);
    await admin.stop();
  });

  test("is unreachable by the host's address, its LAN and tailnet IPs, and its tailnet name", async () => {
    const port = Number(new URL(admin.url).port);
    // Control: from the host, with the owner header, the API answers.
    expect((await fetch(`${admin.url}/api/me`, { headers: { [OWNER_HEADER]: owner } })).status).toBe(200);

    const box = await runner.start({ name, mount: tempDir(), egress: ["github.com"], cpus: 1, memoryGb: 1, env: {} });
    const targets = hostTargets(port);
    console.log(`probing from the sandbox: ${targets.join(" ")}`);
    for (const url of targets) {
      // Claims to be the owner: if the request reached Forge, it would get 200 and the login back.
      const r = await run(box.exec(["sh", "-c", `curl -sk -m 10 -H '${OWNER_HEADER}: ${owner}' -w '\\n%{http_code}' '${url}'`]));
      const code = r.out.trim().split("\n").at(-1);
      expect(code, url).not.toBe("200");
      expect(r.out, url).not.toContain(owner);
      expect(r.out, url).not.toContain("Tailscale identity");
    }

    // The sandbox's network policy blocks the host on its own, even for a server listening on every interface.
    const open = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response("reached the host") });
    try {
      for (const url of hostTargets(open.port!)) {
        const r = await run(box.exec(["sh", "-c", `curl -sk -m 10 '${url}'`]));
        expect(r.out, url).not.toContain("reached the host");
      }
    } finally {
      await open.stop(true);
    }
  }, SLOW);
});
