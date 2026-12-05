import { describe, expect, test } from "bun:test";
import { approveEpic } from "../../src/core/epics";
import { ticketEvents } from "../../src/core/events";
import { Loop } from "../../src/core/loop";
import { ticketPrs } from "../../src/core/prs";
import { runTicket } from "../../src/core/flow";
import { addIdea, getTicket, setSpec, transition } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge, stagedAgent } from "../fixtures";

const DONE = { version: 2, stage: "implement", outcome: "success", summary: "Done." };
const child = (key: string, file: string, depends_on: string[] = []) => ({ key, title: `Add ${file}`, body: `Create ${file}.`, paths: [`site/${file}`], accept: `test -f site/${file}`, depends_on });
/** Writes the file its ticket names (and hello.txt, which the toy project's check wants), and commits. */
const WRITE_NAMED =
  "f=$(grep -o 'Create [a-z]*.txt' .forge/prompt.md | head -1 | cut -d' ' -f2); cd site && echo hello > hello.txt && echo \"$f\" > \"$f\" && git add hello.txt \"$f\" && git commit -qm \"$f\"";
/** While a run works, another change lands on the epic's branch, as another child's merge would. */
const LAND = (origin: string, branch: string, file: string, text: string) =>
  `p=$(mktemp -d) && git clone -q "${origin}" "$p" && git -C "$p" checkout -q ${branch} && echo ${text} > "$p/${file}" && git -C "$p" add ${file} && git -C "$p" -c user.name=t -c user.email=t@t commit -qm landed && git -C "$p" push -q origin ${branch}`;

/** The toy Forge with an approved epic over `plan`, and a loop whose implement stage runs `script(origin, epic branch)`. */
async function approved(plan: object[], script: (origin: string, branch: string) => string) {
  const s = await makeToyForge();
  transition(s.db, s.ticketId, "needs_you"); // the toy ticket isn't part of this
  const idea = addIdea(s.db, "Some files.");
  setSpec(s.db, idea.id, { project: "toy", new_project: null, title: "Some files", body: "Add the files." });
  s.db.run("UPDATE tickets SET type = 'epic', state = 'needs_you', plan = ? WHERE id = ?", [JSON.stringify(plan), idea.id]);
  const kids = approveEpic(s.db, s.home, idea.id);
  const branch = `agent/epic-${idea.id}`;
  const github = new FakeGitHubClient();
  const agent = stagedAgent({ implement: { script: script(s.origin, branch), result: DONE } });
  const loop = new Loop({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github, maxAgents: () => 1 });
  const refs = async () => (await git(s.origin, ["for-each-ref", "--format=%(refname)"])).trim().split("\n");
  const files = async (ref: string) => (await git(s.origin, ["ls-tree", "--name-only", ref])).trim().split("\n");
  /** Run every child at once, as the loop does when max_agents allows. */
  const runAll = () => {
    for (const k of kids) transition(s.db, k.id, "running");
    return Promise.all(kids.map((k) => runTicket({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github }, k.id)));
  };
  return { ...s, epicId: idea.id, kids, github, loop, branch, refs, files, runAll };
}

describe("epic branches", () => {
  test("three children are merged into the epic's branch one by one, and the epic opens one PR from it", async () => {
    const e = await approved([child("a", "a.txt"), child("b", "b.txt", ["a"]), child("c", "c.txt")], () => WRITE_NAMED);
    for (let i = 0; i < 3; i++) {
      expect((await e.loop.runOnce())?.state).toBe("done");
      // No PR until the last child is in.
      expect(e.github.requests).toHaveLength(i < 2 ? 0 : 1);
    }
    expect(e.kids.map((k) => getTicket(e.db, k.id)?.state)).toEqual(["done", "done", "done"]);
    // Only the epic's branch was pushed (rule 3: agent/ branches only), holding all three files.
    expect(await e.refs()).toEqual([`refs/heads/${e.branch}`, "refs/heads/main"]);
    expect(await e.files(e.branch)).toEqual(expect.arrayContaining(["a.txt", "b.txt", "c.txt", "hello.txt"]));
    expect(e.github.requests[0]).toMatchObject({ repo: "you/site", head: e.branch, base: "main", title: "Some files" });
    expect(e.github.requests[0]!.body).toContain(`- #${e.kids[0]!.id} Add a.txt`);
    expect(ticketPrs(e.db, e.epicId).map((p) => p.number)).toEqual([1]);
    // The first child started from main and made the branch; the others started from it.
    const from = e.kids.map((k) => ticketEvents(e.db, k.id).find((x) => x.kind === "workspace")?.data.from);
    expect(from).toEqual(["main", e.branch, e.branch]);
  });

  test("children that finish together merge one at a time: none fails on a rejected push", async () => {
    const names = ["a", "b", "c", "d", "e"];
    const e = await approved(names.map((n) => child(n, `${n}.txt`)), () => WRITE_NAMED);
    const outcomes = await e.runAll();
    expect(outcomes.map((o) => o.state)).toEqual(names.map(() => "done"));
    expect(await e.files(e.branch)).toEqual(expect.arrayContaining(names.map((n) => `${n}.txt`)));
    expect(e.github.requests).toHaveLength(1);
  });

  test("a child whose work collides with the epic's branch is caught by the dry run and waits, before any PR", async () => {
    const e = await approved([child("a", "a.txt"), child("again", "x.txt", ["a"])], (origin, branch) =>
      [
        'if [ "$(cat ../.forge-implement-runs)" = 2 ]; then',
        `  ${LAND(origin, branch, "a.txt", "landed")}`,
        "  cd site && echo hello > hello.txt && echo mine > a.txt && echo x > x.txt && git add hello.txt a.txt x.txt && git commit -qm mine",
        "else",
        `  ${WRITE_NAMED}`,
        "fi",
      ].join("\n"),
    );
    expect((await e.loop.runOnce())?.state).toBe("done");
    const second = await e.loop.runOnce();
    expect(second).toMatchObject({ state: "needs_you", reason: `it conflicts with epic #${e.epicId}'s branch in you/site: a.txt` });
    expect(ticketEvents(e.db, e.kids[1]!.id).find((x) => x.kind === "epic.conflict")?.data).toEqual({ epic: e.epicId, repo: "you/site", files: ["a.txt"] });
    // Recorded before any PR: none was opened, and the epic's branch is as the landed change left it.
    expect(e.github.requests).toEqual([]);
    expect((await git(e.origin, ["show", `${e.branch}:a.txt`])).trim()).toBe("landed");
  });

  test("a child that finishes after the branch moved is merged with a merge commit, keeping both", async () => {
    const e = await approved([child("a", "a.txt"), child("b", "b.txt", ["a"])], (origin, branch) =>
      ['if [ "$(cat ../.forge-implement-runs)" = 2 ]; then', `  ${LAND(origin, branch, "other.txt", "landed")}`, "fi", WRITE_NAMED].join("\n"),
    );
    expect((await e.loop.runOnce())?.state).toBe("done");
    expect((await e.loop.runOnce())?.state).toBe("done");
    expect(await e.files(e.branch)).toEqual(expect.arrayContaining(["a.txt", "b.txt", "other.txt"]));
    const parents = (await git(e.origin, ["log", "-1", "--format=%P", e.branch])).trim().split(" ");
    expect(parents).toHaveLength(2);
    expect((await git(e.origin, ["log", "-1", "--format=%s", e.branch])).trim()).toBe(`Merge agent/${e.kids[1]!.id} into ${e.branch}`);
  });
});
