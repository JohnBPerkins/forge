import { describe, expect, test } from "bun:test";
import { FakeAgent } from "../../src/agents/fake";
import { openState } from "../../src/core/db";
import { approveEpic } from "../../src/core/epics";
import { recordEvent, ticketEvents } from "../../src/core/events";
import { runTicket } from "../../src/core/flow";
import { Loop } from "../../src/core/loop";
import { originOf, originsOf, recordOrigins, runHeads } from "../../src/core/provenance";
import { refreshPrs, ticketPrs } from "../../src/core/prs";
import { startRun } from "../../src/core/runs";
import { addIdea, addTicket, setSpec, transition } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge, stagedAgent } from "../fixtures";
import { tempDir } from "../helpers";

const COMMIT_HELLO = 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "add hello"';
const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] };

const rows = (db: ReturnType<typeof openState>) =>
  db.query<{ repo: string; sha: string; ticket_id: number; run_id: number | null; kind: string }, []>("SELECT repo, sha, ticket_id, run_id, kind FROM commit_origins ORDER BY rowid").all();

describe("recording origins", () => {
  test("a run's commits are recorded as agent once Forge has pushed them", async () => {
    const s = await makeToyForge();
    const github = new FakeGitHubClient();
    const agent = new FakeAgent({ script: `${COMMIT_HELLO} && echo more > more.txt && git add more.txt && git commit -qm "more"`, result: SUCCESS });
    const out = await runTicket({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github }, s.ticketId);
    expect(out.state).toBe("done");
    const shas = (await git(s.origin, ["log", "--reverse", "--format=%H", `main..agent/${s.ticketId}`])).trim().split("\n");
    expect(shas).toHaveLength(2);
    expect(rows(s.db)).toEqual(shas.map((sha) => ({ repo: "you/site", sha, ticket_id: s.ticketId, run_id: out.runId, kind: "agent" })));
    expect(originOf(s.db, "you/site", shas[1]!)).toMatchObject({ ticket: s.ticketId, run: out.runId, kind: "agent", epic: null, specTicketId: s.ticketId });
    // Another repo's sha, or one Forge never pushed, has no origin.
    expect(originOf(s.db, "you/other", shas[1]!)).toBeNull();
    expect(originOf(s.db, "you/site", "0".repeat(40))).toBeNull();
  });

  test("nothing is recorded for commits that are never pushed", async () => {
    const s = await makeToyForge();
    // A failing check: hello.txt isn't what the toy project's check wants.
    const agent = new FakeAgent({ script: 'cd site && echo nope > other.txt && git add other.txt && git commit -qm "other"', result: SUCCESS });
    const out = await runTicket({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github: new FakeGitHubClient() }, s.ticketId);
    expect(out.state).not.toBe("done");
    expect(ticketEvents(s.db, s.ticketId).some((e) => e.kind === "commits")).toBe(true);
    expect(rows(s.db)).toEqual([]);
  });

  test("an epic's children are recorded at their merge, and its squash-merged PR maps to the epic", async () => {
    const s = await makeToyForge();
    transition(s.db, s.ticketId, "needs_you");
    const idea = addIdea(s.db, "Some files.");
    setSpec(s.db, idea.id, { project: "toy", new_project: null, title: "Some files", body: "Add the files." });
    const plan = ["a", "b"].map((k) => ({ key: k, title: `Add ${k}.txt`, body: `Create ${k}.txt.`, paths: [`site/${k}.txt`], accept: `test -f site/${k}.txt`, depends_on: [] }));
    s.db.run("UPDATE tickets SET type = 'epic', state = 'needs_you', plan = ? WHERE id = ?", [JSON.stringify(plan), idea.id]);
    const kids = approveEpic(s.db, s.home, idea.id);
    const github = new FakeGitHubClient();
    const script =
      "f=$(grep -o 'Create [a-z]*.txt' .forge/prompt.md | head -1 | cut -d' ' -f2); cd site && echo hello > hello.txt && echo \"$f\" > \"$f\" && git add hello.txt \"$f\" && git commit -qm \"$f\"";
    const agent = stagedAgent({ implement: { script, result: { version: 2, stage: "implement", outcome: "success", summary: "Done." } } });
    const loop = new Loop({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github, maxAgents: () => 1 });
    for (let i = 0; i < 2; i++) expect((await loop.runOnce())?.state).toBe("done");

    for (const k of kids) {
      const merged = ticketEvents(s.db, k.id).find((e) => e.kind === "epic.merged")!;
      const sha = merged.data.sha as string;
      expect(rows(s.db)).toContainEqual({ repo: "you/site", sha, ticket_id: k.id, run_id: merged.run_id, kind: "epic_merge" });
      // Each child's own commit, pushed to the epic's branch by the merge.
      const own = rows(s.db).filter((r) => r.ticket_id === k.id && r.kind === "agent");
      expect(own).toHaveLength(1);
      expect(originOf(s.db, "you/site", own[0]!.sha)).toMatchObject({ ticket: k.id, kind: "agent", epic: idea.id, specTicketId: idea.id });
    }

    // The owner squash-merges the epic's PR: the squash commit is the only sha on main, and it maps to the epic.
    const [pr] = ticketPrs(s.db, idea.id);
    github.states.set(`you/site#${pr!.number}`, "merged");
    github.mergeCommits.set(`you/site#${pr!.number}`, "f".repeat(40));
    expect(await refreshPrs(s.db, github)).toEqual({ changed: 1, errors: [] });
    expect(originOf(s.db, "you/site", "f".repeat(40))).toMatchObject({ ticket: idea.id, run: pr!.run_id, kind: "pr_merge", epic: null, specTicketId: idea.id, children: kids.map((k) => k.id) });
  });
});

describe("originOf", () => {
  function setup() {
    const db = openState(tempDir());
    const epic = addTicket(db, { project: "site", title: "Epic" });
    db.run("UPDATE tickets SET type = 'epic', plan = '[]' WHERE id = ?", [epic.id]);
    const kid = addTicket(db, { project: "site", title: "Child" });
    db.run("UPDATE tickets SET parent_id = ? WHERE id = ?", [epic.id, kid.id]);
    const loose = addTicket(db, { project: "site", title: "Alone" });
    return { db, epic, kid, loose };
  }

  test("resolves the epic, the latest brief's run and the ticket whose spec applies", () => {
    const { db, epic, kid, loose } = setup();
    const r1 = startRun(db, kid.id, "implement");
    const r2 = startRun(db, kid.id, "implement");
    const r3 = startRun(db, kid.id, "implement");
    recordEvent(db, { kind: "brief", ticketId: kid.id, runId: r1.id, data: { by: "brief" } });
    recordEvent(db, { kind: "brief", ticketId: kid.id, runId: r2.id, data: { by: "code_review" } });
    recordOrigins(db, { repo: "you/site", shas: ["a1", "a2"], ticketId: kid.id, runId: r3.id, kind: "agent" });

    // A child with no spec of its own is under its epic's plan; its brief is the latest one written.
    expect(originOf(db, "you/site", "a1")).toEqual({
      repo: "you/site", sha: "a1", ticket: kid.id, run: r3.id, kind: "agent", at: expect.any(String), epic: epic.id, briefRunId: r2.id, specTicketId: epic.id, children: [],
    });

    // A ticket with its own spec is its own; one with no brief has none.
    const lr = startRun(db, loose.id, "implement");
    db.run("UPDATE tickets SET spec = '{}' WHERE id = ?", [loose.id]);
    recordOrigins(db, { repo: "you/site", shas: ["b1"], ticketId: loose.id, runId: lr.id, kind: "agent" });
    expect(originOf(db, "you/site", "b1")).toMatchObject({ ticket: loose.id, epic: null, briefRunId: null, specTicketId: loose.id });

    // An epic's own merge lists its children.
    recordOrigins(db, { repo: "you/site", shas: ["e1"], ticketId: epic.id, runId: null, kind: "pr_merge" });
    expect(originOf(db, "you/site", "e1")).toMatchObject({ ticket: epic.id, run: null, kind: "pr_merge", epic: null, specTicketId: epic.id, children: [kid.id] });
  });

  test("a run's heads: its last agent commit in each repo, for problem citations", () => {
    const { db, kid } = setup();
    const r = startRun(db, kid.id, "implement");
    const other = startRun(db, kid.id, "implement");
    expect(runHeads(db, r.id)).toEqual({});
    recordOrigins(db, { repo: "you/site", shas: ["s1", "s2", "s3"], ticketId: kid.id, runId: r.id, kind: "agent" });
    recordOrigins(db, { repo: "you/api", shas: ["p1"], ticketId: kid.id, runId: r.id, kind: "agent" });
    recordOrigins(db, { repo: "you/site", shas: ["m1"], ticketId: kid.id, runId: r.id, kind: "epic_merge" });
    recordOrigins(db, { repo: "you/site", shas: ["o1"], ticketId: kid.id, runId: other.id, kind: "agent" });
    expect(runHeads(db, r.id)).toEqual({ "you/site": "s3", "you/api": "p1" });
  });

  test("insert-or-ignore keeps the first origin; a sha with several kinds reads as the agent's", () => {
    const { db, kid, loose } = setup();
    const r = startRun(db, kid.id, "implement");
    recordOrigins(db, { repo: "you/site", shas: ["c1"], ticketId: kid.id, runId: r.id, kind: "agent" });
    recordOrigins(db, { repo: "you/site", shas: ["c1"], ticketId: loose.id, runId: null, kind: "agent" });
    recordOrigins(db, { repo: "you/site", shas: ["c1"], ticketId: kid.id, runId: r.id, kind: "epic_merge" });
    expect(db.query("SELECT COUNT(*) AS n FROM commit_origins").get()).toEqual({ n: 2 });
    expect(originOf(db, "you/site", "c1")).toMatchObject({ ticket: kid.id, kind: "agent" });
  });

  test("originsOf answers many shas at once, leaving out unknown ones", () => {
    const { db, kid, loose } = setup();
    recordOrigins(db, { repo: "you/site", shas: ["d1", "d2"], ticketId: kid.id, runId: null, kind: "agent" });
    recordOrigins(db, { repo: "you/site", shas: ["d3"], ticketId: loose.id, runId: null, kind: "agent" });
    const many = Array.from({ length: 1200 }, (_, i) => `x${i}`);
    const got = originsOf(db, "you/site", ["d1", "d3", "nope", "d1", ...many]);
    expect([...got.keys()].sort()).toEqual(["d1", "d3"]);
    expect(got.get("d1")?.ticket).toBe(kid.id);
    expect(got.get("d3")?.ticket).toBe(loose.id);
    expect(originsOf(db, "you/site", []).size).toBe(0);
  });
});
