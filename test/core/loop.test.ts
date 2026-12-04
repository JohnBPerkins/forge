import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent } from "../../src/agents/fake";
import { runOnce, up, type MakeDeps } from "../../src/commands/up";
import { ticketEvents } from "../../src/core/events";
import { OWNER_STOP_REASON, SHUTDOWN_REASON } from "../../src/core/flow";
import { acquireLock, LockError } from "../../src/core/lock";
import { claimNext, CRASH_REASON, Loop, recover, type LoopDeps } from "../../src/core/loop";
import { paths } from "../../src/core/paths";
import { getRun } from "../../src/core/runs";
import { addTicket, getTicket, listTickets } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge } from "../fixtures";
import { capture, tempDir } from "../helpers";

const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] };

/** An agent that waits until `gate` exists, then commits and reports success. */
function gatedAgent(gate: string) {
  return new FakeAgent({
    script: `while [ ! -e '${gate}' ]; do sleep 0.05; done; cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello`,
    result: SUCCESS,
  });
}

async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

/** The toy Forge plus a second project, "other", over the same origin; `sandboxes` and `max_agents` set per test. */
async function setup(limits: { sandboxes: number; toy: number; other: number }) {
  const forge = await makeToyForge();
  const toyYaml = readFileSync(join(paths(forge.home).projects, "toy.yaml"), "utf8");
  writeFileSync(join(paths(forge.home).projects, "other.yaml"), toyYaml.replace("project: toy", "project: other"));
  const gate = join(tempDir(), "gate");
  const runner = new FakeRunner([forge.home]);
  const github = new FakeGitHubClient();
  const deps: LoopDeps = {
    db: forge.db,
    home: forge.home,
    config: { ...forge.config, sandboxes: limits.sandboxes },
    runner,
    agent: gatedAgent(gate),
    github,
    token: undefined,
    maxAgents: (p) => (p === "toy" ? limits.toy : limits.other),
  };
  const add = (project: string, title: string) => addTicket(forge.db, { project, title, accept: 'test "$(cat site/hello.txt)" = hello' }).id;
  const state = (id: number) => getTicket(forge.db, id)?.state;
  const open = () => writeFileSync(gate, "");
  return { forge, deps, runner, github, gate, add, state, open };
}

describe("claimNext", () => {
  test("oldest first, within the machine's limit and each project's max_agents", async () => {
    const s = await setup({ sandboxes: 2, toy: 1, other: 2 });
    // makeToyForge's own ticket (1) is already running, as a claimed ticket would be.
    const toy2 = s.add("toy", "toy 2");
    const other1 = s.add("other", "other 1");
    const other2 = s.add("other", "other 2");
    const claim = () => claimNext(s.forge.db, s.deps.config, s.deps.maxAgents)?.id ?? null;

    expect(claim()).toBe(other1); // toy is at max_agents, so its older ticket waits
    expect(claim()).toBeNull(); // two running: the machine is full
    expect(s.state(toy2)).toBe("queued");
    expect(s.state(other2)).toBe("queued");
    expect(ticketEvents(s.forge.db, other1).map((e) => e.kind)).toContain("ticket.claimed");
  });
});

describe("the loop", () => {
  test("runs tickets concurrently up to both limits, then the rest as slots free up", async () => {
    const s = await setup({ sandboxes: 2, toy: 1, other: 2 });
    s.forge.db.run("UPDATE tickets SET state = 'queued' WHERE id = ?", [s.forge.ticketId]); // back in the queue
    const ids = [s.forge.ticketId, s.add("toy", "toy 2"), s.add("other", "other 1"), s.add("other", "other 2")];
    const loop = new Loop(s.deps, { pollMs: 50 });
    const running = loop.run();

    await waitFor(() => listTickets(s.forge.db, "running").length === 2);
    await Bun.sleep(300); // nothing else gets claimed while they wait
    expect(listTickets(s.forge.db, "running").map((t) => t.id)).toEqual([ids[0] as number, ids[2] as number]);
    let most = 0;
    const watch = setInterval(() => (most = Math.max(most, listTickets(s.forge.db, "running").length)), 10);

    s.open();
    await waitFor(() => ids.every((id) => s.state(id) === "done"), 30_000);
    clearInterval(watch);
    expect(most).toBeLessThanOrEqual(2);
    expect(s.github.requests).toHaveLength(4);
    await loop.stop();
    await running;
  }, 40_000);

  test("a clean stop mid-run claims nothing new and lets the running ticket finish", async () => {
    const s = await setup({ sandboxes: 3, toy: 3, other: 3 });
    s.forge.db.run("UPDATE tickets SET state = 'queued' WHERE id = ?", [s.forge.ticketId]);
    const loop = new Loop(s.deps, { pollMs: 50 });
    const running = loop.run();
    await waitFor(() => s.state(s.forge.ticketId) === "running");

    const stopped = loop.stop(10_000);
    const late = s.add("toy", "added during shutdown");
    s.open();
    await stopped;
    await running;
    expect(s.state(s.forge.ticketId)).toBe("done");
    expect(s.state(late)).toBe("queued");
  }, 20_000);

  test("Stop on one ticket stops its sandbox and leaves it waiting for you; the others carry on", async () => {
    const s = await setup({ sandboxes: 3, toy: 3, other: 3 });
    s.forge.db.run("UPDATE tickets SET state = 'queued' WHERE id = ?", [s.forge.ticketId]);
    const other = s.add("other", "other 1");
    const loop = new Loop(s.deps, { pollMs: 50 });
    const running = loop.run();
    await waitFor(() => s.runner.started.length === 2);

    expect(loop.stopTicket(s.forge.ticketId)).toBe(true);
    await waitFor(() => s.state(s.forge.ticketId) === "needs_you");
    expect(getTicket(s.forge.db, s.forge.ticketId)?.reason).toBe(OWNER_STOP_REASON);
    expect(s.state(other)).toBe("running");
    expect(loop.stopTicket(s.forge.ticketId)).toBe(false); // no longer running here

    s.open();
    await waitFor(() => s.state(other) === "done");
    await loop.stop();
    await running;
    expect(await s.runner.list()).toEqual([]);
  }, 20_000);

  test("past the grace period, running tickets are stopped and fail with the reason", async () => {
    const s = await setup({ sandboxes: 3, toy: 3, other: 3 });
    s.forge.db.run("UPDATE tickets SET state = 'queued' WHERE id = ?", [s.forge.ticketId]);
    const loop = new Loop(s.deps, { pollMs: 50 });
    const running = loop.run();
    await waitFor(() => s.state(s.forge.ticketId) === "running" && s.runner.started.length === 1);

    await loop.stop(200); // the gate never opens
    await running;
    const t = getTicket(s.forge.db, s.forge.ticketId);
    expect(t).toMatchObject({ state: "failed", reason: SHUTDOWN_REASON });
    const runId = s.forge.db.query<{ id: number }, []>("SELECT id FROM runs ORDER BY id DESC LIMIT 1").get()?.id as number;
    expect(getRun(s.forge.db, runId)?.state).toBe("stopped");
    expect(await s.runner.list()).toEqual([]);
  }, 20_000);
});

describe("crash recovery", () => {
  test("stops leftover sandboxes and fails the runs and tickets left running", async () => {
    const forge = await makeToyForge();
    forge.db.run("INSERT INTO runs (ticket_id, stage, state, started_at) VALUES (?, 'implement', 'running', 'x')", [forge.ticketId]);
    const runner = new FakeRunner([forge.home], ["forge-run-1", "forge-check-1"]);

    const r = await recover(forge.db, runner);
    expect(r).toEqual({ sandboxes: ["forge-run-1", "forge-check-1"], tickets: [forge.ticketId] });
    expect(await runner.list()).toEqual([]);
    expect(getRun(forge.db, 1)).toMatchObject({ state: "failed", reason: CRASH_REASON });
    expect(getTicket(forge.db, forge.ticketId)).toMatchObject({ state: "failed", reason: CRASH_REASON });
    expect(ticketEvents(forge.db, forge.ticketId).map((e) => e.kind)).toContain("ticket.state");
  });

  test("nothing to recover is a no-op", async () => {
    const forge = await makeToyForge();
    forge.db.run("UPDATE tickets SET state = 'queued'");
    expect(await recover(forge.db, new FakeRunner([forge.home]))).toEqual({ sandboxes: [], tickets: [] });
  });
});

describe("the lock", () => {
  test("a second Forge on the same control folder is refused", () => {
    const home = tempDir();
    const release = acquireLock(home);
    expect(() => acquireLock(home)).toThrow(LockError);
    release();
    expect(existsSync(join(home, "forge.pid"))).toBe(false);
    acquireLock(home)();
  });

  test("a lock left by a dead process is taken over", () => {
    const home = tempDir();
    const dead = Bun.spawnSync(["true"]).pid;
    writeFileSync(join(home, "forge.pid"), `${dead}\n`);
    const release = acquireLock(home);
    expect(readFileSync(join(home, "forge.pid"), "utf8").trim()).toBe(String(process.pid));
    release();
  });
});

describe("forge up and run-once", () => {
  async function commandSetup() {
    const s = await setup({ sandboxes: 2, toy: 1, other: 1 });
    s.forge.db.run("UPDATE tickets SET state = 'queued' WHERE id = ?", [s.forge.ticketId]);
    s.forge.db.close(); // the command opens its own
    const make: MakeDeps = async (home, config, db) => ({ ...s.deps, home, config, db });
    return { ...s, make, env: { FORGE_HOME: s.forge.home } };
  }

  test("up runs until told to stop, then drains", async () => {
    const s = await commandSetup();
    s.open();
    const io = capture();
    let stop: () => void = () => {};
    const done = up([], io, s.env, s.make, (fn) => (stop = fn), 10_000);
    await waitFor(() => io.stdout.some((l) => l.startsWith(`ticket ${s.forge.ticketId}: done`)), 20_000);
    // The admin API is up while Forge runs, and refuses a caller with no Tailscale identity.
    const url = io.stdout.find((l) => l.startsWith("forge up: admin API on "))?.slice("forge up: admin API on ".length);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await fetch(`${url}/api/me`)).status).toBe(403);
    expect(io.stdout).toContain("forge up: config.yaml lists no owners, so the admin API refuses every request");
    stop();
    expect(await done).toBe(0);
    expect(io.stdout.at(-1)).toBe("forge up: stopped");
    await expect(fetch(`${url}/api/me`)).rejects.toThrow();
    expect(existsSync(join(s.forge.home, "forge.pid"))).toBe(false);
  }, 30_000);

  test("a second up is refused while one holds the lock", async () => {
    const s = await commandSetup();
    const release = acquireLock(s.forge.home);
    const io = capture();
    expect(await up([], io, s.env, s.make, () => {})).toBe(1);
    expect(io.stderr.join("")).toContain("Forge is already running");
    release();
  });

  test("run-once works the oldest ticket and exits; with nothing queued it says so", async () => {
    const s = await commandSetup();
    s.open();
    const io = capture();
    expect(await runOnce([], io, s.env, s.make, () => {})).toBe(0);
    expect(io.stdout.join("\n")).toMatch(new RegExp(`ticket ${s.forge.ticketId}: done https://github.com/you/site/pull/1`));
    const again = capture();
    expect(await runOnce([], again, s.env, s.make, () => {})).toBe(0);
    expect(again.stdout).toContain("no queued ticket fits the limits");
  }, 20_000);

  test("startup recovers from a crash before claiming work", async () => {
    const s = await commandSetup();
    const io = capture();
    // As if Forge crashed mid-run: the ticket is still `running` and its sandbox is still there.
    const make: MakeDeps = async (home, config, db) => {
      db.run("UPDATE tickets SET state = 'running' WHERE id = ?", [s.forge.ticketId]);
      return { ...s.deps, home, config, db, runner: new FakeRunner([home], ["forge-run-9"]) };
    };
    expect(await runOnce([], io, s.env, make, () => {})).toBe(0);
    expect(io.stdout[0]).toBe(`recovered after a crash: stopped 1 sandbox(es), failed ticket(s) ${s.forge.ticketId}`);
  });
});
