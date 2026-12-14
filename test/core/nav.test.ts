import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostCodeGit } from "../../src/git/code-git";
import { git, gitBounded } from "../../src/git/git";
import { resolve, type CodeDeps } from "../../src/core/code";
import { openState } from "../../src/core/db";
import { definitions, ensureIndexed, importedPaths, indexCommit, indexState, MAX_INDEX_FILES, parseSymbols, references, symbolsAt, type Definition } from "../../src/core/nav";
import { paths } from "../../src/core/paths";
import { tempDir } from "../helpers";

/** Commit `files` in the working repo `dir`; returns the new commit. */
async function commit(dir: string, files: Record<string, string>, msg: string): Promise<string> {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  await git(dir, ["add", "-A"]);
  const date = "1700000000 +0000";
  await git(dir, ["-c", "user.name=Alice", "-c", "user.email=alice@example.com", "commit", "--quiet", "-m", msg], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

/** git with `stdin`, for hash-object and mktree. */
async function gitIn(cwd: string, args: string[], stdin: string): Promise<string> {
  const r = await gitBounded(cwd, args, { stdin });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return new TextDecoder().decode(r.stdout).trim();
}

/** A working repo and its bare origin. */
async function makeRepo(root: string, name: string) {
  const work = join(root, "work", name);
  mkdirSync(work, { recursive: true });
  await git(work, ["init", "--quiet", "-b", "main"]);
  const origin = join(root, "origin", `${name}.git`);
  mkdirSync(join(root, "origin"), { recursive: true });
  await git(root, ["init", "--quiet", "--bare", "-b", "main", origin]);
  await git(work, ["remote", "add", "origin", origin]);
  const push = () => git(work, ["push", "--quiet", "--force", "origin", "refs/heads/*:refs/heads/*"]);
  return { work, origin, push };
}

function manifest(project: string, repos: { name: string; origin: string }[]): string {
  return `project: ${project}
repos:
${repos.map((r) => `  - name: ${r.name}\n    url: file://${r.origin}\n    check: "true"\n`).join("")}agents:
  implementer: claude-code/sonnet
limits:
  spend_per_run_usd: 1
  minutes_per_run: 1
concurrency:
  max_agents: 1
permissions:
  push: "agent/*"
egress: [github.com]
reviews: []
`;
}

const APP = {
  "src/util.ts": "export function helper(n: number) {\n  return n + 1;\n}\n\nexport class Box {\n  open(): number {\n    return helper(1);\n  }\n}\n",
  "src/main.ts": 'import { helper, Box } from "./util";\n\nfunction local() {}\n\nexport function run() {\n  local();\n  return helper(2) + new Box().open();\n}\n',
  "src/other.ts": "export function helper() {\n  return 0;\n}\n",
  "src/self.ts": "function helper() {}\nhelper();\n",
  "py/pkg/shapes.py": "class Shape:\n    def area(self):\n        return 0\n",
  "py/pkg/main.py": "from .shapes import Shape\n\n\ndef build():\n    return Shape().area()\n",
  "py/other.py": "class Shape:\n    pass\n",
  "go/server/server.go": "package server\n\ntype Server struct{}\n\nfunc (s *Server) Run() {\n\tstart()\n}\n",
  "go/server/start.go": "package server\n\nfunc start() {}\n",
  "go/cmd/main.go": 'package main\n\nimport "example.com/app/go/server"\n\nfunc main() {\n\ts := &server.Server{}\n\ts.Run()\n}\n',
  "go/other/start.go": "package other\n\nfunc start() {}\n",
  "README.md": "# app\nhelper\n",
};

let deps: CodeDeps;
let first = "";
let second = "";
let bigSha = "";

beforeAll(async () => {
  const root = tempDir();
  const home = join(root, ".forge");
  mkdirSync(paths(home).projects, { recursive: true });
  const app = await makeRepo(root, "app");
  const lib = await makeRepo(root, "lib");
  const big = await makeRepo(root, "big");
  writeFileSync(join(paths(home).projects, "toy.yaml"), manifest("toy", [{ name: "you/app", origin: app.origin }, { name: "you/lib", origin: lib.origin }]));
  writeFileSync(join(paths(home).projects, "huge.yaml"), manifest("huge", [{ name: "you/big", origin: big.origin }]));

  first = await commit(app.work, APP, "first");
  second = await commit(app.work, { "src/other.ts": "export function helper() {\n  return 1;\n}\n\nhelper();\n" }, "second");
  await app.push();
  await commit(lib.work, { "lib/index.ts": "export function helper() {}\nexport function onlyInLib() {}\n" }, "lib");
  await lib.push();

  // More source files than the cap: one blob at MAX_INDEX_FILES + 5 paths, written straight into the origin.
  const blob = await gitIn(big.origin, ["hash-object", "-w", "--stdin"], "export function many() {}\n");
  const listing = Array.from({ length: MAX_INDEX_FILES + 5 }, (_, i) => `100644 blob ${blob}\tf${i}.ts\n`).join("");
  const treeSha = await gitIn(big.origin, ["mktree"], listing);
  bigSha = (await git(big.origin, ["-c", "user.name=A", "-c", "user.email=a@example.com", "commit-tree", treeSha, "-m", "many"])).trim();
  await git(big.origin, ["update-ref", "refs/heads/main", bigSha]);

  deps = { home, db: openState(home), git: hostCodeGit };
}, 60_000);

const where = (d: Definition) => `${d.tier} ${d.repo} ${d.path}:${d.line}`;

describe("parseSymbols", () => {
  test("finds TypeScript definitions with their scope, and references", async () => {
    const syms = await parseSymbols("typescript", APP["src/util.ts"]);
    expect(syms).toContainEqual({ name: "helper", kind: "function", role: "def", line: 1, col: 17, endLine: 3, scope: null });
    expect(syms).toContainEqual({ name: "Box", kind: "class", role: "def", line: 5, col: 14, endLine: 9, scope: null });
    expect(syms).toContainEqual({ name: "open", kind: "method", role: "def", line: 6, col: 3, endLine: 8, scope: "Box" });
    expect(syms).toContainEqual({ name: "helper", kind: "call", role: "ref", line: 7, col: 12, endLine: 7, scope: "open" });
  });

  test("a Go method's scope is its receiver type, and a type name isn't also a reference to itself", async () => {
    const syms = await parseSymbols("go", APP["go/server/server.go"]);
    expect(syms.find((s) => s.name === "Run")).toMatchObject({ role: "def", kind: "method", scope: "Server" });
    expect(syms.filter((s) => s.name === "Server" && s.line === 3).map((s) => s.role)).toEqual(["def"]);
  });

  test("a Python method is scoped to its class", async () => {
    const syms = await parseSymbols("python", APP["py/pkg/shapes.py"]);
    expect(syms).toContainEqual({ name: "area", kind: "function", role: "def", line: 2, col: 9, endLine: 3, scope: "Shape" });
  });
});

describe("importedPaths", () => {
  const all = new Set(Object.keys(APP));
  test("TS relative imports, with or without an extension", () => {
    expect([...importedPaths("src/main.ts", APP["src/main.ts"], all)]).toEqual(["src/util.ts"]);
  });
  test("Python relative imports", () => {
    expect([...importedPaths("py/pkg/main.py", APP["py/pkg/main.py"], all)]).toEqual(["py/pkg/shapes.py"]);
  });
  test("Go: its own package and the folders its imports end with", () => {
    expect([...importedPaths("go/cmd/main.go", APP["go/cmd/main.go"], all)].sort()).toEqual(["go/server/server.go", "go/server/start.go"]);
  });
  test("Python `from .. import x` and a dotted module", () => {
    const paths = new Set(["a/b/c.py", "a/x.py", "a/m/n.py"]);
    expect([...importedPaths("a/b/c.py", "from .. import x\nfrom ..m.n import y\n", paths)].sort()).toEqual(["a/m/n.py", "a/x.py"]);
  });
  test("only the start of a long file is read", () => {
    const text = `${"// pad\n".repeat(20_000)}import { a } from "./util";\n`;
    expect(importedPaths("src/main.ts", text, all).size).toBe(0);
  });

  // An agent writes the file navigated from, so input built to make a regex backtrack must stay fast.
  const big = 1024 * 1024;
  const many = (n: number) => {
    const paths = new Set<string>();
    for (let i = 0; i < n; i++) paths.add(`pkg${i}/sub/f${i}.go`);
    return paths;
  };
  const pathological: [string, string, Set<string>][] = [
    ["ts: whitespace after import", `import${" ".repeat(big)}`, all],
    ["ts: whitespace after import (", `import(${" ".repeat(big)}`, all],
    ["ts: many imports with whitespace", `import${" ".repeat(50)}`.repeat(big / 56), all],
    ["ts: a quote that never closes", `from "./${"a".repeat(big)}`, all],
    ["python: dots with no import", `from ${".".repeat(big)}`, all],
    ["python: dots then words with no import", `from ${".".repeat(big / 2)}${"a.".repeat(big / 4)}`, all],
    ["python: many lines of dots", `from ${".".repeat(60)}\n`.repeat(big / 66), all],
    ["go: import blocks that never close", "import (\n".repeat(big / 9), many(50_000)],
    ["go: many imports on one line", "import ".repeat(big / 7), many(50_000)],
    ["go: a long slash-separated spec", `import "${"a/".repeat(big / 2)}"`, many(50_000)],
    ["go: many specs", `import (\n${'"x/pkg1/sub"\n'.repeat(big / 13)})`, many(50_000)],
  ];
  for (const [label, text, paths] of pathological) {
    test(`stays fast on ${label}`, () => {
      const t0 = performance.now();
      importedPaths(label.startsWith("go") ? "main.go" : label.startsWith("python") ? "main.py" : "main.ts", text, paths);
      expect(performance.now() - t0).toBeLessThan(500);
    });
  }
});

describe("indexCommit", () => {
  test("parses each source blob once, and a second commit reuses the blobs it shares", async () => {
    const a = await indexCommit(deps, "toy", "you/app", first);
    expect(a.sha).toBe(first);
    expect(a.files).toBe(11); // README.md isn't parsed
    expect(a.parsed).toBe(11);
    expect(a.reused).toBe(0);
    expect(a.partial).toBe(false);
    expect(a.rows).toBeGreaterThan(20);
    const rows = () => deps.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM code_symbols").get()!.n;
    const before = rows();
    expect(before).toBe(a.rows);

    const b = await indexCommit(deps, "toy", "you/app", "main");
    expect(b.sha).toBe(second);
    expect(b.parsed).toBe(1); // only src/other.ts changed
    expect(b.reused).toBe(10);
    expect(rows()).toBe(before + b.rows);

    const again = await indexCommit(deps, "toy", "you/app", first);
    expect(again.parsed).toBe(0);
    expect(again.reused).toBe(11);
    expect(rows()).toBe(before + b.rows);
  });

  test(`stops at ${MAX_INDEX_FILES} files and reports partial`, async () => {
    const r = await indexCommit(deps, "huge", "you/big", "main");
    expect(r.sha).toBe(bigSha);
    expect(r.files).toBe(MAX_INDEX_FILES);
    expect(r.partial).toBe(true);
    expect(r.parsed).toBe(1); // every path is the same blob
    expect((await ensureIndexed(deps, "huge", "you/big", bigSha, Number.POSITIVE_INFINITY))).toEqual({ state: "done", partial: true });
    const d = await definitions(deps, "huge", "you/big", bigSha, "many");
    expect(d.partial).toBe(true);
    expect(d.definitions.length).toBe(200);
    expect(d.truncated).toBe(true);
  }, 60_000);
});

describe("indexing status", () => {
  test("a commit is indexing, then done, once per commit at a time", async () => {
    expect(indexState(deps, "toy", "you/lib", "nope")).toBeNull();
    const full = await resolve(deps, "toy", "you/lib", "main");
    expect(await ensureIndexed(deps, "toy", "you/lib", full)).toEqual({ state: "indexing" });
    expect(indexState(deps, "toy", "you/lib", full)).toEqual({ state: "indexing" });
    // A second caller joins the same run rather than starting another.
    expect(await ensureIndexed(deps, "toy", "you/lib", full, Number.POSITIVE_INFINITY)).toEqual({ state: "done", partial: false });
    expect(indexState(deps, "toy", "you/lib", full)).toEqual({ state: "done", partial: false });
    expect(deps.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM code_symbols WHERE name = 'onlyInLib'").get()!.n).toBe(1);
  });
});

describe("definitions", () => {
  test("TS: the same file first", async () => {
    const r = await definitions(deps, "toy", "you/app", second, "helper", "src/self.ts");
    expect(where(r.definitions[0]!)).toBe("file you/app src/self.ts:1");
  });

  test("TS: then files the asking file imports, then the repo, then the project's other repos", async () => {
    const r = await definitions(deps, "toy", "you/app", second, "helper", "src/main.ts");
    expect(r.pending).toEqual([]);
    expect(r.definitions.map(where)).toEqual(["imports you/app src/util.ts:1", "repo you/app src/other.ts:1", "repo you/app src/self.ts:1", "project you/lib lib/index.ts:1"]);
    expect(r.definitions[0]).toMatchObject({ kind: "function", lang: "typescript", sha: second, scope: null, endLine: 3 });
    expect(r.partial).toBe(false);
  });

  test("Python: the imported module's class before another file's", async () => {
    const r = await definitions(deps, "toy", "you/app", second, "Shape", "py/pkg/main.py");
    expect(r.definitions.map(where)).toEqual(["imports you/app py/pkg/shapes.py:1", "repo you/app py/other.py:1"]);
    const area = await definitions(deps, "toy", "you/app", second, "area", "py/pkg/main.py");
    expect(area.definitions[0]).toMatchObject({ path: "py/pkg/shapes.py", line: 2, scope: "Shape", tier: "imports" });
  });

  test("Go: the same package before another package, and a method with its receiver", async () => {
    const r = await definitions(deps, "toy", "you/app", second, "start", "go/server/server.go");
    expect(r.definitions.map(where)).toEqual(["imports you/app go/server/start.go:3", "repo you/app go/other/start.go:3"]);
    const run = await definitions(deps, "toy", "you/app", second, "Run", "go/cmd/main.go");
    expect(run.definitions[0]).toMatchObject({ path: "go/server/server.go", line: 5, kind: "method", scope: "Server", tier: "imports" });
  });

  test("an unknown name has none; a bad one is refused", async () => {
    expect((await definitions(deps, "toy", "you/app", second, "nothingLikeThis")).definitions).toEqual([]);
    await expect(definitions(deps, "toy", "you/app", second, "")).rejects.toThrow("a name is");
  });

  test("an other repo not yet indexed is started and listed as pending", async () => {
    const root = tempDir();
    const home = join(root, ".forge");
    mkdirSync(paths(home).projects, { recursive: true });
    const a = await makeRepo(root, "a");
    const b = await makeRepo(root, "b");
    writeFileSync(join(paths(home).projects, "two.yaml"), manifest("two", [{ name: "you/a", origin: a.origin }, { name: "you/b", origin: b.origin }]));
    const sa = await commit(a.work, { "a.ts": "f();\n" }, "a");
    await a.push();
    await commit(b.work, { "b.ts": "export function f() {}\n" }, "b");
    await b.push();
    const d2: CodeDeps = { home, db: openState(home), git: hostCodeGit };
    const r = await definitions(d2, "two", "you/a", sa, "f", "a.ts");
    expect(r.definitions).toEqual([]);
    expect(r.pending).toEqual(["you/b"]);
    await ensureIndexed(d2, "two", "you/b", await resolve(d2, "two", "you/b", "main"), Number.POSITIVE_INFINITY);
    const again = await definitions(d2, "two", "you/a", sa, "f", "a.ts");
    expect(again.pending).toEqual([]);
    expect(again.definitions.map(where)).toEqual(["project you/b b.ts:1"]);
  });
});

describe("references", () => {
  test("grouped by file, by path then line, at the commit asked for", async () => {
    const r = await references(deps, "toy", "you/app", second, "helper");
    expect(r.files.map((f) => [f.path, f.references.map((x) => `${x.line}:${x.col} ${x.kind} in ${x.scope}`)])).toEqual([
      ["src/main.ts", ["7:10 call in run"]],
      ["src/other.ts", ["5:1 call in null"]],
      ["src/self.ts", ["2:1 call in null"]],
      ["src/util.ts", ["7:12 call in open"]],
    ]);
    const old = await references(deps, "toy", "you/app", first, "helper");
    expect(old.files.map((f) => f.path)).toEqual(["src/main.ts", "src/self.ts", "src/util.ts"]);
  });

  test("Python and Go calls", async () => {
    expect((await references(deps, "toy", "you/app", second, "area")).files.map((f) => f.path)).toEqual(["py/pkg/main.py"]);
    expect((await references(deps, "toy", "you/app", second, "start")).files).toEqual([{ path: "go/server/server.go", references: [{ name: "start", kind: "call", role: "ref", line: 6, col: 2, endLine: 6, scope: "Run" }] }]);
  });
});

describe("symbolsAt", () => {
  test("the symbol under the cursor, or every symbol of the file", async () => {
    const at = await symbolsAt(deps, "toy", "you/app", second, "src/main.ts", 7, 12);
    expect(at.symbols).toEqual([{ name: "helper", kind: "call", role: "ref", line: 7, col: 10, endLine: 7, scope: "run" }]);
    expect((await symbolsAt(deps, "toy", "you/app", second, "src/main.ts", 7, 9)).symbols).toEqual([]);
    const all = await symbolsAt(deps, "toy", "you/app", second, "src/main.ts");
    expect(all.symbols.filter((s) => s.role === "def").map((s) => s.name)).toEqual(["local", "run"]);
    expect((await symbolsAt(deps, "toy", "you/app", second, "README.md")).symbols).toEqual([]);
  });
});
