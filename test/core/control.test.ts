import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent } from "../../src/agents/fake";
import { init } from "../../src/commands/init";
import { parseConfig } from "../../src/core/config";
import { ControlError, controlToken, controlUrl, syncControl } from "../../src/core/control";
import { openState } from "../../src/core/db";
import { runTicket } from "../../src/core/flow";
import { loadConfig } from "../../src/core/config";
import { paths } from "../../src/core/paths";
import { addTicket, getTicket, transition } from "../../src/core/tickets";
import { IMPLEMENT_PROMPT } from "../../src/core/templates";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeOrigin } from "../fixtures";
import { capture, tempDir } from "../helpers";

const manifest = (origin: string, check: string) => `project: toy
repos:
  - name: you/site
    url: file://${origin}
    check: "${check}"
agents:
  implementer: claude-code/sonnet
limits:
  spend_per_run_usd: 1
  minutes_per_run: 1
concurrency:
  max_agents: 1
permissions:
  push: "agent/*"
egress: [github.com]
`;

/** A Forge home in GitHub control mode, a "GitHub" control repo (a local one) holding the toy project, and a way to commit to it. */
async function setup() {
  const root = tempDir();
  const home = join(root, ".forge");
  mkdirSync(home);
  writeFileSync(join(home, "config.yaml"), "control: github:you/forge-control\ntoken_source: file\nadmin_port: 0\n");
  expect(await init(capture(), { FORGE_HOME: home })).toBe(0);
  expect(existsSync(paths(home).control)).toBe(false); // forge up clones it

  const origin = await makeOrigin(root, "site");
  const work = join(root, "control-work");
  mkdirSync(join(work, "projects"), { recursive: true });
  mkdirSync(join(work, "prompts"));
  await git(work, ["init", "-q", "-b", "main"]);
  const commit = async (files: Record<string, string>, msg: string) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(work, f), text);
    await git(work, ["add", "-A"]);
    await git(work, ["commit", "-qm", msg]);
    await git(work, ["push", "-q", "-f", remote, "main"]);
  };
  const remote = join(root, "forge-control.git");
  await git(root, ["init", "-q", "--bare", "-b", "main", remote]);
  await commit({ "projects/toy.yaml": manifest(origin, "test -f hello.txt"), "prompts/implement.md": IMPLEMENT_PROMPT }, "first");
  const db = openState(home);
  const sync = () => syncControl(db, home, `file://${remote}`, undefined);
  const shown = () => readFileSync(join(paths(home).projects, "toy.yaml"), "utf8");
  return { root, home, origin, db, commit, sync, shown };
}

describe("control repo on GitHub", () => {
  test("config takes github:<owner>/<repo> and Forge pulls from github.com", () => {
    const c = parseConfig("control: github:you/forge-control\ntoken_source: file\n", "config.yaml", "/home/forge/.forge");
    expect(controlUrl(c)).toBe("https://github.com/you/forge-control.git");
    expect(() => parseConfig("control: github:nope\ntoken_source: file\n", "config.yaml", "/h")).toThrow('"control": must be "local" or "github:<owner>/<repo>"');
  });

  test("a valid change is picked up", async () => {
    const s = await setup();
    expect((await s.sync()).state).toBe("updated");
    expect(s.shown()).toContain('check: "test -f hello.txt"');
    expect((await s.sync()).state).toBe("unchanged");

    await s.commit({ "projects/toy.yaml": manifest(s.origin, "true") }, "loosen the check");
    expect(await s.sync()).toMatchObject({ state: "updated" });
    expect(s.shown()).toContain('check: "true"');
    expect(s.db.query<{ kind: string }, []>("SELECT kind FROM events WHERE kind LIKE 'control.%'").all().map((e) => e.kind)).toEqual(["control.updated", "control.updated"]);
  });

  test("an invalid change is refused with the reason logged, once, and the last good copy kept", async () => {
    const s = await setup();
    await s.sync();
    await s.commit({ "projects/toy.yaml": manifest(s.origin, "true").replace('push: "agent/*"', "push: main") }, "bad");
    const r = await s.sync();
    expect(r).toMatchObject({ state: "rejected", problems: ['projects/toy.yaml: permissions.push: must be "agent/*"; Forge only pushes to agent/* branches'] });
    await s.sync();
    const logged = s.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'control.rejected'").all();
    expect(logged).toHaveLength(1);
    expect(s.shown()).toContain('check: "test -f hello.txt"');

    await s.commit({ "prompts/implement.md": "" }, "empty prompt");
    expect((await s.sync()).state).toBe("rejected");
  });

  test("every stage's prompt is checked when it's there, and only implement.md must be", async () => {
    const s = await setup();
    await s.commit({ "prompts/plan.md": "  \n" }, "empty plan prompt");
    expect(await s.sync()).toMatchObject({ state: "rejected", problems: ["prompts/plan.md: empty"] });
    await s.commit({ "prompts/plan.md": "# Plan an epic\n" }, "a plan prompt");
    expect((await s.sync()).state).toBe("updated");
  });

  test("a running ticket is unaffected by a change that lands mid-run", async () => {
    const s = await setup();
    await s.sync();
    const t = addTicket(s.db, { project: "toy", title: "Say hello" });
    transition(s.db, t.id, "running");
    const gate = join(s.root, "gate");
    const agent = new FakeAgent({
      script: `while [ ! -e '${gate}' ]; do sleep 0.05; done; cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello`,
      result: { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] },
    });
    const runner = new FakeRunner([s.home]);
    const run = runTicket({ db: s.db, home: s.home, config: loadConfig(s.home), runner, agent, github: new FakeGitHubClient() }, t.id);
    while (runner.started.length === 0) await Bun.sleep(20);

    // Mid-run, the check becomes one that would fail.
    await s.commit({ "projects/toy.yaml": manifest(s.origin, "false") }, "a check that fails");
    expect((await s.sync()).state).toBe("updated");
    writeFileSync(gate, "");
    expect((await run).state).toBe("done");
    expect(getTicket(s.db, t.id)?.state).toBe("done");
  }, 20_000);

  test("a control folder that isn't a clone of the repo is left alone", async () => {
    const s = await setup();
    mkdirSync(paths(s.home).control);
    await git(paths(s.home).control, ["init", "-q"]);
    await expect(s.sync()).rejects.toThrow(ControlError);
  });
});

describe("the control pull's token (Phase 4 task 9)", () => {
  test("is control-token or nothing: never the personal token, which can write", () => {
    const home = tempDir();
    mkdirSync(paths(home).secrets, { recursive: true });
    writeFileSync(join(paths(home).secrets, "github-token"), "github_pat_write\n", { mode: 0o600 });
    expect(controlToken(home)).toBeUndefined();
    writeFileSync(join(paths(home).secrets, "control-token"), "github_pat_readonly\n", { mode: 0o600 });
    expect(controlToken(home)).toBe("github_pat_readonly");
  });
});
