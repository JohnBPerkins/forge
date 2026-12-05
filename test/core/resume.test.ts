import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent } from "../../src/agents/fake";
import { ticketEvents } from "../../src/core/events";
import { OWNER_STOP, runTicket } from "../../src/core/flow";
import { recover } from "../../src/core/loop";
import { paths } from "../../src/core/paths";
import { MAX_INTERRUPTIONS, RESUME_REASON } from "../../src/core/resume";
import { getTicket, sendBack, transition } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { tempDir } from "../helpers";
import { makeToyForge } from "../fixtures";

const SUCCESS = { version: 2, stage: "implement", outcome: "success", summary: "Done." };

async function forge() {
  const s = await makeToyForge({ accept: 'test -f site/first.txt && test "$(cat site/hello.txt)" = hello' });
  const runner = new FakeRunner([s.home]);
  const github = new FakeGitHubClient();
  const marker = join(tempDir(), "committed");
  /** A first run that commits first.txt, then works on until it's interrupted. */
  const interrupted = async (reason?: string) => {
    const ctl = new AbortController();
    const agent = new FakeAgent({ script: `cd site && echo 1 > first.txt && git add first.txt && git commit -qm first && touch '${marker}' && while true; do sleep 0.05; done` });
    const running = runTicket({ db: s.db, home: s.home, config: s.config, runner, agent, github, signal: ctl.signal }, s.ticketId);
    while (!existsSync(marker)) await Bun.sleep(20);
    ctl.abort(reason);
    return running;
  };
  /** The next run: checks (inside its sandbox) whether first.txt's commit is there, then finishes the ticket. */
  const next = async (expectFirst: boolean) => {
    const agent = new FakeAgent({
      script: `${expectFirst ? "git -C site log --format=%s | grep -qx first" : "test ! -e site/first.txt && (cd site && echo 1 > first.txt && git add first.txt && git commit -qm again)"}\ncd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello`,
      result: SUCCESS,
    });
    return runTicket({ db: s.db, home: s.home, config: s.config, runner, agent, github }, s.ticketId);
  };
  const pushed = async () => (await git(s.origin, ["log", "--format=%s", `main..agent/${s.ticketId}`])).trim().split("\n");
  return { ...s, runner, interrupted, next, pushed };
}

describe("resumable runs", () => {
  test("a run drained mid-way goes back to the queue, and the next run resumes with its earlier commits intact", async () => {
    const f = await forge();
    const first = await f.interrupted();
    expect(first).toMatchObject({ state: "queued", reason: RESUME_REASON });
    // Its folder is kept for the next run.
    expect(existsSync(join(f.config.runs_dir, String(first.runId), "site"))).toBe(true);

    transition(f.db, f.ticketId, "running");
    const second = await f.next(true);
    expect(second.state).toBe("done");
    expect(await f.pushed()).toEqual(["hello", "first"]);
    expect(ticketEvents(f.db, f.ticketId).find((e) => e.kind === "run.resumed")?.data).toEqual({ from: first.runId, commits: 1 });
    // The interrupted run's folders are gone once the new run has its commits.
    expect(existsSync(join(f.config.runs_dir, String(first.runId)))).toBe(false);
    expect(existsSync(join(paths(f.home).repos, String(first.runId)))).toBe(false);
  });

  test("a run found running after a crash resumes the same way", async () => {
    const f = await forge();
    const first = await f.interrupted();
    // As a crash would leave it: the run and ticket still marked running.
    f.db.run("UPDATE runs SET state = 'running', reason = NULL, ended_at = NULL WHERE id = ?", [first.runId]);
    f.db.run("UPDATE tickets SET state = 'running' WHERE id = ?", [f.ticketId]);
    expect((await recover(f.db, f.runner)).tickets).toEqual([f.ticketId]);
    expect(getTicket(f.db, f.ticketId)).toMatchObject({ state: "queued", reason: RESUME_REASON });

    transition(f.db, f.ticketId, "running");
    expect((await f.next(true)).state).toBe("done");
    expect(await f.pushed()).toEqual(["hello", "first"]);
  });

  test("a run the owner stopped isn't resumed: the next attempt starts afresh", async () => {
    const f = await forge();
    expect((await f.interrupted(OWNER_STOP)).state).toBe("needs_you");
    sendBack(f.db, f.ticketId, "Start over.");
    transition(f.db, f.ticketId, "running");
    expect((await f.next(false)).state).toBe("done");
    expect(await f.pushed()).toEqual(["hello", "again"]);
  });

  test(`interrupted ${MAX_INTERRUPTIONS} times, a ticket fails instead of going round again`, async () => {
    const f = await forge();
    for (let i = 1; i <= MAX_INTERRUPTIONS; i++) {
      const o = await f.interrupted();
      expect(o.state).toBe(i < MAX_INTERRUPTIONS ? "queued" : "failed");
      if (i < MAX_INTERRUPTIONS) transition(f.db, f.ticketId, "running");
    }
    expect(getTicket(f.db, f.ticketId)?.reason).toBe(`Forge was interrupted ${MAX_INTERRUPTIONS} times while running it; queue it again to retry`);
  });
});
