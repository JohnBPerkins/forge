import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent } from "../../src/agents/fake";
import { headroom, MACHINE, pause, pauseOf, projectScope, resume } from "../../src/core/caps";
import { ticketEvents } from "../../src/core/events";
import { runTicket } from "../../src/core/flow";
import { claimNext, Loop, manifestCaps, type LoopDeps } from "../../src/core/loop";
import { loadManifest } from "../../src/core/manifest";
import { paths } from "../../src/core/paths";
import { startRun } from "../../src/core/runs";
import { addTicket, getTicket } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { adminHandler, OWNER_HEADER, WRITE_HEADER } from "../../src/server/admin";
import { makeToyForge } from "../fixtures";
import { tempDir } from "../helpers";

const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] };
const COMMIT_HELLO = 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "add hello"';

/** The toy Forge with its running ticket queued again, a second project "other", and `usd` already spent by toy at `at`. */
async function setup(opts: { limits?: string; machineCap?: number; usd?: number; at?: string } = {}) {
  const forge = await makeToyForge({ ...(opts.limits !== undefined && { limitsExtra: opts.limits }) });
  const toy = readFileSync(join(paths(forge.home).projects, "toy.yaml"), "utf8");
  writeFileSync(join(paths(forge.home).projects, "other.yaml"), toy.replace("project: toy", "project: other").replace(opts.limits ?? "\u0000", ""));
  forge.db.run("UPDATE tickets SET state = 'queued' WHERE id = ?", [forge.ticketId]);
  if (opts.usd !== undefined) {
    const run = startRun(forge.db, forge.ticketId, "implement");
    forge.db.run("INSERT INTO spend (at, project, ticket_id, run_id, stage, model, api_cost_usd) VALUES (?, 'toy', ?, ?, 'implement', 'm', ?)", [
      opts.at ?? new Date().toISOString(),
      forge.ticketId,
      run.id,
      opts.usd,
    ]);
  }
  const config = { ...forge.config, spend_per_month_usd: opts.machineCap ?? null };
  const claim = () => claimNext(forge.db, config, () => 5, manifestCaps(forge.db, forge.home, config))?.id ?? null;
  return { forge, config, claim };
}

describe("spend caps", () => {
  test("headroom counts today, this month and the whole machine, in UTC", async () => {
    const s = await setup({ limits: "  spend_per_day_usd: 5\n  spend_per_month_usd: 50\n", machineCap: 100, usd: 2 });
    const rooms = headroom(s.forge.db, s.config, loadManifest(s.forge.home, "toy"));
    expect(rooms.map((r) => [r.label, r.left])).toEqual([
      ["toy's daily spend cap ($5.00)", 3],
      ["toy's monthly spend cap ($50.00)", 48],
      ["the machine's monthly spend cap ($100.00)", 98],
    ]);
  });

  test("spend from an earlier day doesn't count against today's cap", async () => {
    const s = await setup({ limits: "  spend_per_day_usd: 5\n", usd: 9, at: "2000-01-01T00:00:00.000Z" });
    expect(s.claim()).toBe(s.forge.ticketId);
  });

  test("a project at its daily cap is paused, with the reason, and its tickets wait; other projects carry on", async () => {
    const s = await setup({ limits: "  spend_per_day_usd: 5\n", usd: 5 });
    const other = addTicket(s.forge.db, { project: "other", title: "other" }).id;
    expect(s.claim()).toBe(other);
    expect(pauseOf(s.forge.db, projectScope("toy"))).toMatchObject({ reason: "Reached toy's daily spend cap ($5.00)", by: "forge" });
    expect(getTicket(s.forge.db, s.forge.ticketId)?.state).toBe("queued");
    expect(s.claim()).toBeNull();
  });

  test("a project at its monthly cap is paused", async () => {
    const s = await setup({ limits: "  spend_per_month_usd: 3\n", usd: 3.5 });
    expect(s.claim()).toBeNull();
    expect(pauseOf(s.forge.db, projectScope("toy"))?.reason).toBe("Reached toy's monthly spend cap ($3.00)");
  });

  test("the machine at its monthly cap pauses everything", async () => {
    const s = await setup({ machineCap: 4, usd: 4 });
    addTicket(s.forge.db, { project: "other", title: "other" });
    expect(s.claim()).toBeNull();
    expect(pauseOf(s.forge.db, MACHINE)?.reason).toBe("Reached the machine's monthly spend cap ($4.00)");
  });

  test("a run that reaches a cap is stopped, waits for you, and pauses the project", async () => {
    const s = await setup({ limits: "  spend_per_day_usd: 0.05\n" });
    s.forge.db.run("UPDATE tickets SET state = 'running' WHERE id = ?", [s.forge.ticketId]);
    const runner = new FakeRunner([s.forge.home]);
    const agent = new FakeAgent({ script: COMMIT_HELLO, result: SUCCESS, usage: [{ model: "claude-sonnet-5-5", input: 20_000, output: 3_000, cacheRead: 100_000 }] });
    const o = await runTicket({ db: s.forge.db, home: s.forge.home, config: s.config, runner, agent, github: new FakeGitHubClient(), token: undefined }, s.forge.ticketId);
    expect(o).toMatchObject({ state: "needs_you", reason: "stopped at toy's daily spend cap ($0.05); work is paused until you resume it" });
    expect(pauseOf(s.forge.db, projectScope("toy"))).not.toBeNull();
    expect(await runner.list()).toEqual([]);
  });
});

describe("pausing", () => {
  test("a paused project's tickets wait until it's resumed, and both are logged", async () => {
    const s = await setup();
    pause(s.forge.db, projectScope("toy"), "Paused by you", "owner@example.com");
    expect(s.claim()).toBeNull();
    expect(resume(s.forge.db, projectScope("toy"), "owner@example.com")).toBe(true);
    expect(s.claim()).toBe(s.forge.ticketId);
    const kinds = s.forge.db.query<{ kind: string }, []>("SELECT kind FROM events WHERE kind IN ('pause', 'resume') ORDER BY id").all();
    expect(kinds.map((k) => k.kind)).toEqual(["pause", "resume"]);
  });

  test("Stop all agents stops every sandbox, sends running tickets back to you and pauses the machine", async () => {
    const s = await setup();
    const gate = join(tempDir(), "gate");
    const other = addTicket(s.forge.db, { project: "other", title: "other" }).id;
    const runner = new FakeRunner([s.forge.home]);
    const deps: LoopDeps = {
      db: s.forge.db,
      home: s.forge.home,
      config: { ...s.config, sandboxes: 3 },
      runner,
      agent: new FakeAgent({ script: `while [ ! -e '${gate}' ]; do sleep 0.05; done; ${COMMIT_HELLO}`, result: SUCCESS }),
      github: new FakeGitHubClient(),
      token: undefined,
      maxAgents: () => 3,
    };
    const loop = new Loop(deps, { pollMs: 50 });
    const running = loop.run();
    const until = Date.now() + 10_000;
    while ((await runner.list()).length < 2 && Date.now() < until) await Bun.sleep(20);
    expect(await runner.list()).toHaveLength(2);

    const handle = adminHandler({ db: s.forge.db, home: s.forge.home, owners: ["owner@example.com"], sandboxes: 3, control: loop });
    const r = await handle(
      new Request("http://127.0.0.1/api/stop-all", {
        method: "POST",
        headers: { [OWNER_HEADER]: "owner@example.com", [WRITE_HEADER]: "1", "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    expect(r.status).toBe(200);
    expect(await runner.list()).toEqual([]);
    for (const id of [s.forge.ticketId, other]) expect(getTicket(s.forge.db, id)).toMatchObject({ state: "needs_you", reason: "Stopped by you" });
    expect(pauseOf(s.forge.db, MACHINE)?.reason).toBe("Stopped all agents (owner@example.com)");

    // Nothing new starts while the machine is paused.
    addTicket(s.forge.db, { project: "toy", title: "later" });
    loop.poke();
    await Bun.sleep(200);
    expect(await runner.list()).toEqual([]);
    expect(ticketEvents(s.forge.db, s.forge.ticketId).map((e) => e.kind)).toContain("sandbox.stop");
    await loop.stop();
    await running;
  }, 20_000);
});
