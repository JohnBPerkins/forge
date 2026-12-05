import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent } from "../../src/agents/fake";
import { newViolations, parseMatches, type Violation } from "../../src/checks/rules";
import { approveEpic } from "../../src/core/epics";
import { ticketEvents } from "../../src/core/events";
import { runTicket } from "../../src/core/flow";
import { addIdea, setSpec, transition } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { tempDir } from "../helpers";
import { makeToyForge } from "../fixtures";

/**
 * A stand-in for ast-grep, which isn't on the machines unit tests run on (CI's
 * security job runs the real one). It reads the first rule's id and plain-text
 * pattern from the rules folder beside --config, and reports every line of a
 * .ts file containing it, as ast-grep's --json=stream does.
 */
const FAKE_AST_GREP = `#!/bin/sh
[ "$1" = scan ] || exit 2
cfg="$3"
[ -f "$cfg" ] || { echo "no config at $cfg" >&2; exit 2; }
rules="$(dirname "$cfg")/rules"
id=$(grep -h '^id:' "$rules"/*.yml | head -1 | sed 's/^id: *//')
pat=$(grep -h '^  pattern:' "$rules"/*.yml | head -1 | sed 's/^  pattern: *//')
[ -n "$pat" ] || { echo "error: rule $id has no pattern" >&2; exit 2; }
grep -rnF --include='*.ts' "$pat" . | while IFS=: read -r f l rest; do
  t=$(printf %s "$rest" | sed 's/"/\\\\"/g')
  printf '{"ruleId":"%s","file":"%s","range":{"start":{"line":%d}},"message":"No %s","text":"%s"}\\n' "$id" "$f" $((l-1)) "$pat" "$t"
done
`;
const RULE = (pattern = "console.log") => `id: no-console\nlanguage: TypeScript\nmessage: No console.log in src\nrule:\n  pattern: ${pattern}\n`;
const SUCCESS = { version: 2, stage: "implement", outcome: "success", summary: "Done." };
const HELLO = "echo hello > hello.txt && git add hello.txt";

let oldPath: string | undefined;
beforeAll(() => {
  const bin = tempDir();
  writeFileSync(join(bin, "ast-grep"), FAKE_AST_GREP);
  chmodSync(join(bin, "ast-grep"), 0o755);
  oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${process.env.PATH}`;
});
afterAll(() => {
  process.env.PATH = oldPath;
});

/** The toy Forge whose origin's main has `files` committed. */
async function forge(files: Record<string, string>) {
  const s = await makeToyForge({ accept: "true" });
  const work = join(tempDir(), "w");
  await git(tempDir(), ["clone", "-q", s.origin, work]);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(work, f, ".."), { recursive: true });
    writeFileSync(join(work, f), text);
  }
  await git(work, ["add", "-A"]);
  await git(work, ["commit", "-qm", "rules"]);
  await git(work, ["push", "-q", "origin", "HEAD:main"]);
  const github = new FakeGitHubClient();
  const run = (script: string) =>
    runTicket({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent: new FakeAgent({ script: `cd site && ${script} && git commit -qm work`, result: SUCCESS }), github }, s.ticketId);
  const rulesResult = () => ticketEvents(s.db, s.ticketId).filter((e) => e.kind === "check" && e.data.name === "rules").at(-1)?.data;
  return { ...s, github, run, rulesResult };
}

describe("architecture rules", () => {
  test("a planted violation fails the check, naming the rule, file and line", async () => {
    const f = await forge({ ".forge/rules/no-console.yml": RULE() });
    const o = await f.run(`${HELLO} && printf 'const a = 1;\\nconsole.log(a);\\n' > new.ts && git add new.ts`);
    expect(o).toMatchObject({ state: "needs_you", reason: "check failed: rules (site): 1 new violation of .forge/rules" });
    expect(f.rulesResult()).toMatchObject({ ok: false, detail: "no-console site/new.ts:2 No console.log" });
    expect(f.github.requests).toEqual([]);
  });

  test("a violation already on the default branch doesn't fail it", async () => {
    const f = await forge({ ".forge/rules/no-console.yml": RULE(), "old.ts": "console.log('old');\n" });
    const o = await f.run(HELLO);
    expect(o.state).toBe("done");
    expect(f.rulesResult()).toMatchObject({ ok: true, summary: "no new violations (1 already there)" });
  });

  test("the rules come from the default branch: an agent's weakened copy doesn't count, and the change waits for the owner", async () => {
    const f = await forge({ ".forge/rules/no-console.yml": RULE() });
    // The agent rewrites the rule so nothing matches, then breaks it.
    const o = await f.run(`${HELLO} && printf '${RULE("nothing-matches-this").replace(/\n/g, "\\n")}' > .forge/rules/no-console.yml && echo 'console.log(1);' > x.ts && git add -A`);
    expect(o.reason).toBe("check failed: rules (site): 1 new violation of .forge/rules");
  });

  test("a change to .forge/rules/ is always the owner's: its PR says it needs review", async () => {
    const f = await forge({ ".forge/rules/no-console.yml": RULE() });
    const o = await f.run(`${HELLO} && printf '${RULE("debugger").replace(/\n/g, "\\n")}' > .forge/rules/no-console.yml && git add -A`);
    expect(o.state).toBe("done");
    expect(f.github.requests[0]?.body).toContain("**Needs your review.**");
    expect(f.github.requests[0]?.body).toContain(".forge/rules/no-console.yml");
  });

  test("an epic's child that changes the rules gets its own PR instead of merging into the epic's branch", async () => {
    const f = await forge({ ".forge/rules/no-console.yml": RULE() });
    transition(f.db, f.ticketId, "needs_you");
    const idea = addIdea(f.db, "Tighten the rules.");
    setSpec(f.db, idea.id, { project: "toy", new_project: null, title: "Rules", body: "x" });
    f.db.run("UPDATE tickets SET type = 'epic', state = 'needs_you', plan = ? WHERE id = ?", [
      JSON.stringify([{ key: "r", title: "Ban debugger", body: "", paths: ["site/.forge/rules"], accept: null, depends_on: [] }]),
      idea.id,
    ]);
    const [child] = approveEpic(f.db, f.home, idea.id);
    transition(f.db, child!.id, "running");
    const agent = new FakeAgent({ script: `cd site && ${HELLO} && printf '${RULE("debugger").replace(/\n/g, "\\n")}' > .forge/rules/no-console.yml && git add -A && git commit -qm rules`, result: SUCCESS });
    const o = await runTicket({ db: f.db, home: f.home, config: f.config, runner: new FakeRunner([f.home]), agent, github: f.github }, child!.id);
    expect(o.state).toBe("done");
    expect(f.github.requests[0]).toMatchObject({ head: `agent/${child!.id}` });
    expect((await git(f.origin, ["for-each-ref", "--format=%(refname:short)", "refs/heads/agent/"])).trim()).toBe(`agent/${child!.id}`);
  });

  test("rules that won't run fail the check instead of passing it", async () => {
    const f = await forge({ ".forge/rules/no-console.yml": "id: broken\nlanguage: TypeScript\nrule: {}\n" });
    const o = await f.run(HELLO);
    expect(o.reason).toBe("check failed: rules (site): the rules couldn't run");
    expect(String(f.rulesResult()?.detail)).toContain("rule broken has no pattern");
  });

  test("a repo with no rules has no rules check", async () => {
    const f = await forge({ "README.md": "hi\n" });
    expect((await f.run(HELLO)).state).toBe("done");
    expect(f.rulesResult()).toBeUndefined();
  });
});

describe("matching", () => {
  const v = (file: string, line: number, text: string): Violation => ({ rule: "r", file, line, message: "", text });
  test("only violations the starting commit didn't have are new, however lines moved", () => {
    expect(newViolations([v("a.ts", 3, "x"), v("a.ts", 9, "y")], [v("a.ts", 5, "x"), v("a.ts", 11, "y"), v("a.ts", 12, "y"), v("b.ts", 1, "x")])).toEqual([v("a.ts", 12, "y"), v("b.ts", 1, "x")]);
  });
  test("ast-grep's stream output, lines counted from 1", () => {
    expect(parseMatches('{"ruleId":"no-any","file":"./src/a.ts","range":{"start":{"line":4,"column":2}},"message":"m","text":"x: any"}\nnot json\n')).toEqual([
      { rule: "no-any", file: "src/a.ts", line: 5, message: "m", text: "x: any" },
    ]);
  });
});
