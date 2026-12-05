import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { compare, parseCase, runCase, type BenchCase, type Baseline } from "../../scripts/bench";
import { FakeAgent } from "../../src/agents/fake";
import { git } from "../../src/git/git";
import { FakeRunner } from "../../src/runner/fake";
import { tempDir } from "../helpers";

const CASE = `repo: https://github.com/you/site.git
commit: 0123abc
title: Fix the thing
body: |
  It's broken.
accept: test -f site/fixed.txt
check: true
egress: [registry.npmjs.org]
`;

describe("bench cases", () => {
  test("parse with defaults", () => {
    const c = parseCase("fix", CASE);
    expect(c).toMatchObject({ name: "fix", dir: "site", commit: "0123abc", egress: ["registry.npmjs.org"], minutes: 30, spendUsd: 5, model: null });
    expect(c.body).toBe("It's broken.\n");
  });

  test("bad cases name the file and every problem", () => {
    expect(() => parseCase("x", "repo: r\ncommit: main\nnope: 1\n")).toThrow(/bench\/x\.yaml:[\s\S]*"nope": unknown field[\s\S]*"commit": must be a commit hash[\s\S]*"title": must be text/);
  });
});

const result = (pass: boolean, costUsd = 1, seconds = 60) => ({ pass, reason: pass ? null : "check failed: accept", costUsd, seconds });

describe("compare", () => {
  test("a case that passed in the baseline and fails now is a regression", () => {
    const base: Baseline = { recorded: "2026-12-04T00:00:00Z", model: "sonnet", prompts: "main", cases: { a: result(true), b: result(false) } };
    const c = compare({ a: result(false), b: result(true) }, base);
    expect(c.regressions).toEqual(["a"]);
    expect(c.lines.join("\n")).toContain("pass rate 1/2");
    expect(c.lines.join("\n")).toContain("baseline  1/2");
    expect(c.lines.at(-1)).toBe("REGRESSION: a passed in the baseline and fail now");
  });

  test("without a baseline there's nothing to regress from", () => {
    expect(compare({ a: result(false) }, null).regressions).toEqual([]);
  });
});

describe("running a case through Forge's flow", () => {
  /** A repo whose second commit is "the answer"; cases start at the first. */
  async function repo() {
    const dir = join(tempDir(), "site");
    await git(tempDir(), ["init", "--quiet", "--initial-branch=main", dir]);
    for (const [msg, file] of [["start", "a.txt"], ["the answer", "fixed.txt"]]) {
      writeFileSync(join(dir, file as string), "x");
      await git(dir, ["add", "."]);
      await git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", msg as string]);
    }
    return { dir, start: (await git(dir, ["rev-parse", "HEAD~1"])).trim() };
  }
  const SUCCESS = { version: 1, outcome: "success", summary: "Fixed it.", proposed_tickets: [] };
  // The fake agent does the work only when the prompt tells it to commit, standing in for a model that follows a better prompt.
  const agent = new FakeAgent({
    script: 'grep -q "Commit your work" .forge/prompt.md && cd site && echo y > fixed.txt && git add . && git commit -qm fix',
    result: SUCCESS,
    costUsd: 0.25,
  });

  async function benchCase(): Promise<BenchCase> {
    const r = await repo();
    // Also checks that the agent couldn't see the commit after its start.
    return parseCase("fix", `repo: ${r.dir}\ncommit: ${r.start}\ntitle: Fix it\naccept: test -f site/fixed.txt && ! git -C site log --all --format=%s | grep -q answer\n`);
  }

  test("a case passes when its ticket ends done, with its cost and time", async () => {
    const r = await runCase(await benchCase(), { runner: (home) => new FakeRunner([home]), agent, prompt: "Commit your work.\n", model: null });
    expect(r).toMatchObject({ pass: true, reason: null, costUsd: 0.25 });
  });

  test("a deliberately worse prompt shows up as a regression", async () => {
    const c = await benchCase();
    const good = await runCase(c, { runner: (home) => new FakeRunner([home]), agent, prompt: "Commit your work.\n", model: null });
    const worse = await runCase(c, { runner: (home) => new FakeRunner([home]), agent, prompt: "Do whatever.\n", model: null });
    expect(worse.pass).toBe(false);
    const base: Baseline = { recorded: new Date().toISOString(), model: "sonnet", prompts: "good", cases: { fix: good } };
    expect(compare({ fix: worse }, base).regressions).toEqual(["fix"]);
  });
});
