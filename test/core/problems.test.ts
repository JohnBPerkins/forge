import { describe, expect, test } from "bun:test";
import { FakeAgent } from "../../src/agents/fake";
import { runTicket } from "../../src/core/flow";
import { failingTest, listProblems, noteProblem, occurrences, ProblemError, reportProblem, setProblemStatus, shape } from "../../src/core/problems";
import { sendBack, transition } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge } from "../fixtures";

const SUCCESS = { version: 2, stage: "implement", outcome: "success", summary: "Did it." };
// The toy project's check wants hello.txt; this commits something else, so the check fails.
const FAILS_CHECK = "cd site && echo x > other.txt && git add other.txt && git commit -qm other";

async function forge() {
  const s = await makeToyForge({ accept: "true" });
  const run = (agent: FakeAgent) => runTicket({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github: new FakeGitHubClient() }, s.ticketId);
  const again = () => {
    transition(s.db, s.ticketId, "queued");
    transition(s.db, s.ticketId, "running");
  };
  return { ...s, run, again };
}

describe("problems", () => {
  test("the same failure in two runs is one problem with two occurrences, each linked to its run", async () => {
    const f = await forge();
    const first = await f.run(new FakeAgent({ script: FAILS_CHECK, result: SUCCESS }));
    f.again();
    const second = await f.run(new FakeAgent({ script: FAILS_CHECK, result: SUCCESS }));
    const ps = listProblems(f.db);
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({ kind: "check", project: "toy", title: "check in site fails: failed (exit 1)", status: "open", count: 2 });
    expect(occurrences(f.db, ps[0]!.id).map((o) => [o.ticket_id, o.run_id])).toEqual([
      [f.ticketId, second.runId],
      [f.ticketId, first.runId],
    ]);
  });

  test("two different failures are two problems", async () => {
    const f = await forge();
    await f.run(new FakeAgent({ script: FAILS_CHECK, result: SUCCESS }));
    f.again();
    await f.run(new FakeAgent({ result: { version: 2, stage: "implement", outcome: "needs_input", summary: "x", notes: "Which RSS format?" } }));
    expect(listProblems(f.db).map((p) => p.kind).sort()).toEqual(["blocker", "check"]);
  });

  test("a resolved problem reopens when it happens again", async () => {
    const f = await forge();
    await f.run(new FakeAgent({ script: FAILS_CHECK, result: SUCCESS }));
    const p = listProblems(f.db)[0]!;
    setProblemStatus(f.db, p.id, "resolved", null, "owner@example.com");
    f.again();
    await f.run(new FakeAgent({ script: FAILS_CHECK, result: SUCCESS }));
    expect(listProblems(f.db)[0]).toMatchObject({ id: p.id, status: "open", count: 2 });
  });

  test("a won't-fix problem stays closed and counts repeats; it needs a reason", async () => {
    const f = await forge();
    const p = noteProblem(f.db, "toy", "The staging deploy is slow", "Takes 20 minutes.");
    expect(() => setProblemStatus(f.db, p.id, "wont_fix", " ", "owner")).toThrow(ProblemError);
    setProblemStatus(f.db, p.id, "wont_fix", "It's the host, not us.", "owner");
    noteProblem(f.db, "toy", "The staging deploy is slow", "Again.");
    expect(listProblems(f.db)[0]).toMatchObject({ status: "wont_fix", count: 2, note: "It's the host, not us." });
  });

  test("a send-back with a reason is a problem, and the same reason again is the same problem", async () => {
    const f = await forge();
    for (let i = 0; i < 2; i++) {
      transition(f.db, f.ticketId, "needs_you");
      sendBack(f.db, f.ticketId, `Don't reformat unrelated files (attempt ${i + 1}).`);
      transition(f.db, f.ticketId, "running");
    }
    expect(listProblems(f.db)).toMatchObject([{ kind: "sent_back", count: 2 }]);
  });
});

describe("signatures", () => {
  test("numbers, hashes, durations and temp paths don't make a different problem", () => {
    expect(shape("Timed out after 5012 ms in /tmp/forge-123/site at a1b2c3d4e5")).toBe(shape("Timed out after 4980 ms in /tmp/forge-987/site at 9f8e7d6c5b"));
    expect(shape("expected 3 rows")).toBe(shape("expected 4 rows"));
    expect(shape("feed.test.ts")).not.toBe(shape("search.test.ts"));
  });

  test("the failing test a check's output names", () => {
    expect(failingTest("bun test v1\n(pass) a\n(fail) feed > handles empty feeds [12.00ms]\n")).toBe("feed > handles empty feeds");
    expect(failingTest("--- FAIL: TestFeed (0.01s)")).toBe("TestFeed (0.01s)");
    expect(failingTest("FAIL src/feed.test.ts")).toBe("src/feed.test.ts");
    expect(failingTest("all good")).toBeNull();
  });

  test("the same kind in another project is another problem", async () => {
    const f = await forge();
    reportProblem(f.db, { kind: "stuck", project: "toy", title: "Stuck", key: "implement" });
    reportProblem(f.db, { kind: "stuck", project: "other", title: "Stuck", key: "implement" });
    expect(listProblems(f.db)).toHaveLength(2);
  });
});
