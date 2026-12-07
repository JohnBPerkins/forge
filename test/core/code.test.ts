import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blame, CodeError, type CodeGit, file, MAX_FILE_BYTES, MAX_FILE_LINES, refs, resolve, search, syncMirror, tree, type CodeDeps } from "../../src/core/code";
import { openState } from "../../src/core/db";
import { paths } from "../../src/core/paths";
import { hostCodeGit } from "../../src/git/code-git";
import { git } from "../../src/git/git";
import { tempDir } from "../helpers";

/** Commit `files` in the working repo `dir` as `who`, at unix time `at`. */
async function commit(dir: string, files: Record<string, string | Uint8Array>, msg: string, who = "Forge", at = 1_700_000_000) {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  await git(dir, ["add", "-A"]);
  const date = `${at} +0000`;
  await git(dir, ["-c", `user.name=${who}`, "-c", `user.email=${who.toLowerCase()}@example.com`, "commit", "--quiet", "-m", msg], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

/** A working repo `name` under root/work, and its bare origin; returns both. */
async function makeRepo(root: string, name: string) {
  const work = join(root, "work", name);
  mkdirSync(work, { recursive: true });
  await git(work, ["init", "--quiet", "-b", "main"]);
  const origin = join(root, "origin", `${name}.git`);
  mkdirSync(join(root, "origin"), { recursive: true });
  await git(root, ["init", "--quiet", "--bare", "-b", "main", origin]);
  await git(work, ["remote", "add", "origin", origin]);
  const push = () => git(work, ["push", "--quiet", "--force", "--tags", "origin", "refs/heads/*:refs/heads/*"]);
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

const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => `${f(i)}\n`).join("");

let deps: CodeDeps;
let site: Awaited<ReturnType<typeof makeRepo>>;
let api: Awaited<ReturnType<typeof makeRepo>>;
let firstCommit = "";
/** Fetches each mirror made, by mirror folder. */
const fetches = new Map<string, number>();

beforeAll(async () => {
  const root = tempDir();
  const home = join(root, ".forge");
  mkdirSync(paths(home).projects, { recursive: true });
  site = await makeRepo(root, "site");
  api = await makeRepo(root, "api");
  writeFileSync(join(paths(home).projects, "toy.yaml"), manifest("toy", [{ name: "you/site", origin: site.origin }, { name: "you/api", origin: api.origin }]));
  writeFileSync(join(paths(home).projects, "other.yaml"), manifest("other", [{ name: "you/secret", origin: site.origin }]));

  await commit(site.work, { "README.md": "# site\nneedle in the readme\n", "story.txt": "one\ntwo\nthree\nfour\n" }, "first", "Alice", 1_700_000_000);
  firstCommit = (await git(site.work, ["rev-parse", "HEAD"])).trim();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  await commit(
    site.work,
    {
      "story.txt": "one\nTWO\nthree\nFOUR\n",
      "zeta.txt": "z\n",
      "Alpha.md": "a\n",
      "src/b.ts": "export const b = 1;\n",
      "src/a.ts": lines(30, (i) => `const needle${i} = ${i};`),
      "docs/guide.md": "guide\n",
      "logo.png": png,
      "big.txt": lines(MAX_FILE_LINES + 5000, (i) => `line ${i}`),
      "huge.txt": "x".repeat(99) + "\n" + lines(Math.ceil(MAX_FILE_BYTES / 100) + 100, () => "y".repeat(99)),
    },
    "second",
    "Bob",
    1_700_100_000,
  );
  await git(site.work, ["tag", "-a", "v1", "-m", "release 1"]);
  await git(site.work, ["checkout", "--quiet", "-b", "feature"]);
  await commit(site.work, { "feature.txt": "only on feature\n" }, "feature work");
  await git(site.work, ["checkout", "--quiet", "main"]);
  await site.push();

  // 30 files with 20 matching lines each: 600 matches in api alone.
  const many: Record<string, string> = {};
  for (let i = 0; i < 30; i++) many[`lib/f${String(i).padStart(2, "0")}.ts`] = lines(25, (j) => `// NEEDLE ${i}.${j}`);
  await commit(api.work, { "README.md": "needle\n", ...many }, "api");
  await api.push();

  // Host git, counting fetches.
  const counting: CodeGit = {
    run: hostCodeGit.run,
    remote: (cwd, url, args, credentials) => {
      if (args.includes("fetch")) fetches.set(cwd, (fetches.get(cwd) ?? 0) + 1);
      return hostCodeGit.remote(cwd, url, args, credentials);
    },
  };
  deps = { home, db: openState(home), git: counting };
});

async function expectCode(p: Promise<unknown>, status: CodeError["status"]) {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(CodeError);
  expect((e as CodeError).status).toBe(status);
}

describe("mirrors", () => {
  test("one bare mirror per repo under ~/.forge/code, mode 0700", async () => {
    await refs(deps, "toy", "you/site");
    const dir = join(paths(deps.home).code, "you__site.git");
    expect(paths(deps.home).code).toBe(join(deps.home, "code"));
    expect(existsSync(join(dir, "HEAD"))).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(paths(deps.home).code).mode & 0o777).toBe(0o700);
    expect((await git(dir, ["rev-parse", "--is-bare-repository"])).trim()).toBe("true");
  });

  test("refs: branches, a tag peeled to its commit, and the default branch", async () => {
    const r = await refs(deps, "toy", "you/site");
    expect(r.default).toBe("main");
    expect(r.branches.map((b) => b.name)).toEqual(["feature", "main"]);
    const main = (await git(site.work, ["rev-parse", "main"])).trim();
    expect(r.branches.find((b) => b.name === "main")!.sha).toBe(main);
    expect(r.tags).toEqual([{ name: "v1", sha: main }]);
  });

  test("resolve: branch, tag and sha to a full commit sha", async () => {
    const main = (await git(site.work, ["rev-parse", "main"])).trim();
    expect(await resolve(deps, "toy", "you/site", "main")).toBe(main);
    expect(await resolve(deps, "toy", "you/site", "v1")).toBe(main);
    expect(await resolve(deps, "toy", "you/site", firstCommit.slice(0, 10))).toBe(firstCommit);
    await expectCode(resolve(deps, "toy", "you/site", "nope"), 404);
  });

  test("refuses option-like revs before they reach git", async () => {
    for (const rev of ["--upload-pack=touch /tmp/pwned", "-h", "--output=/tmp/x"]) {
      await expectCode(resolve(deps, "toy", "you/site", rev), 400);
      await expectCode(tree(deps, "toy", "you/site", rev, ""), 400);
      await expectCode(file(deps, "toy", "you/site", rev, "README.md"), 400);
      await expectCode(blame(deps, "toy", "you/site", rev, "README.md"), 400);
    }
    await expectCode(search(deps, "toy", "needle", { revs: { "you/site": "--upload-pack=x" } }), 400);
  });

  test("refuses ../, absolute and NUL paths", async () => {
    for (const p of ["../etc/passwd", "src/../../x", "/etc/passwd", "a\0b"]) {
      await expectCode(file(deps, "toy", "you/site", "main", p), 400);
      await expectCode(tree(deps, "toy", "you/site", "main", p), 400);
      await expectCode(blame(deps, "toy", "you/site", "main", p), 400);
    }
    await expectCode(search(deps, "toy", "needle", { pathGlob: "../**" }), 400);
  });

  test("only repos in the project's manifest", async () => {
    await expectCode(refs(deps, "toy", "you/secret"), 404);
    await expectCode(refs(deps, "toy", "someone/else"), 404);
    await expectCode(refs(deps, "missing", "you/site"), 404);
    await expectCode(tree(deps, "toy", "../../etc", "main", ""), 404);
    await expectCode(search(deps, "toy", "needle", { revs: { "you/secret": "main" } }), 404);
    expect(existsSync(join(paths(deps.home).code, "someone__else.git"))).toBe(false);
  });

  test("single-flight fetch, and no refetch within five minutes unless asked", async () => {
    const dir = join(paths(deps.home).code, "you__site.git");
    const before0 = fetches.get(dir) ?? 0;
    const a = syncMirror(deps, "toy", "you/site", { refresh: true });
    const b = syncMirror(deps, "toy", "you/site", { refresh: true });
    const c = syncMirror(deps, "toy", "you/site");
    expect(b).toBe(a);
    expect(c).toBe(a);
    await Promise.all([a, b, c, refs(deps, "toy", "you/site", { refresh: true }), tree(deps, "toy", "you/site", "main", "")]);
    expect(fetches.get(dir)).toBe(before0 + 1);
    // Done: the next refresh is a new fetch.
    const d = syncMirror(deps, "toy", "you/site", { refresh: true });
    expect(d).not.toBe(a);
    await d;
    expect(fetches.get(dir)).toBe(before0 + 2);
    // Fresh: reads don't fetch.
    await refs(deps, "toy", "you/site");
    await file(deps, "toy", "you/site", "main", "README.md");
    expect(fetches.get(dir)).toBe(before0 + 2);

    const before = (await refs(deps, "toy", "you/site")).branches.find((x) => x.name === "main")!.sha;
    await git(site.work, ["branch", "-f", "late", "main"]);
    await site.push();
    expect((await refs(deps, "toy", "you/site")).branches.map((x) => x.name)).not.toContain("late");
    const later = { ...deps, now: () => new Date(Date.now() + 6 * 60_000) };
    expect((await refs(later, "toy", "you/site")).branches.map((x) => x.name)).toContain("late");
    // Pruned when it goes away, on a refresh.
    await git(site.work, ["branch", "-D", "late"]);
    await git(site.work, ["push", "--quiet", "origin", ":refs/heads/late"]);
    const r = await refs(deps, "toy", "you/site", { refresh: true });
    expect(r.branches.map((x) => x.name)).not.toContain("late");
    expect(r.branches.find((x) => x.name === "main")!.sha).toBe(before);
  });
});

describe("tree and file", () => {
  test("directories first, then files, each sorted", async () => {
    const root = await tree(deps, "toy", "you/site", "main", "");
    expect(root.map((e) => e.name)).toEqual(["docs", "src", "Alpha.md", "README.md", "big.txt", "huge.txt", "logo.png", "story.txt", "zeta.txt"]);
    expect(root[0]).toMatchObject({ type: "tree", path: "docs", size: null });
    const readme = root.find((e) => e.name === "README.md")!;
    expect(readme).toMatchObject({ type: "blob", mode: "100644", size: 28 });
    expect(readme.sha).toMatch(/^[0-9a-f]{40}$/);
    const src = await tree(deps, "toy", "you/site", "main", "src/");
    expect(src.map((e) => e.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect((await tree(deps, "toy", "you/site", "feature", "")).map((e) => e.name)).toContain("feature.txt");
    await expectCode(tree(deps, "toy", "you/site", "main", "README.md"), 404);
    await expectCode(tree(deps, "toy", "you/site", "main", "nope"), 404);
  });

  test("a text file", async () => {
    const f = await file(deps, "toy", "you/site", "main", "src/b.ts");
    expect(f).toMatchObject({ path: "src/b.ts", binary: false, truncated: false, text: "export const b = 1;\n", size: 20 });
    expect(f.blob).toMatch(/^[0-9a-f]{40}$/);
    await expectCode(file(deps, "toy", "you/site", "main", "src"), 404);
    await expectCode(file(deps, "toy", "you/site", "main", "missing.txt"), 404);
  });

  test("binary: a NUL in the first 8 KB", async () => {
    const f = await file(deps, "toy", "you/site", "main", "logo.png");
    expect(f).toMatchObject({ binary: true, truncated: false, size: 16 });
    expect(f.text).toBeUndefined();
  });

  test("truncated at 20,000 lines", async () => {
    const f = await file(deps, "toy", "you/site", "main", "big.txt");
    expect(f.truncated).toBe(true);
    expect(f.text!.split("\n").length - 1).toBe(MAX_FILE_LINES);
    expect(f.text!.endsWith(`line ${MAX_FILE_LINES - 1}\n`)).toBe(true);
  });

  test("truncated at 1 MB, on a whole line", async () => {
    const f = await file(deps, "toy", "you/site", "main", "huge.txt");
    expect(f.size).toBeGreaterThan(MAX_FILE_BYTES);
    expect(f.truncated).toBe(true);
    expect(f.text!.length).toBeLessThanOrEqual(MAX_FILE_BYTES);
    expect(f.text!.length).toBeGreaterThan(MAX_FILE_BYTES - 200);
    expect(f.text!.endsWith("\n")).toBe(true);
  });
});

describe("search", () => {
  test("across the project's repos, fixed string, case ignored by default", async () => {
    const r = await search(deps, "toy", "needle", { pathGlob: "README.md" });
    expect(r.partial).toBe(false);
    expect(r.truncated).toBe(false);
    expect(r.matches.map((m) => `${m.repo} ${m.path}:${m.line}:${m.column}`)).toEqual(["you/site README.md:2:1", "you/api README.md:1:1"]);
    expect(r.matches[0]!.text).toBe("needle in the readme");
    expect(r.matches[0]!.sha).toBe(await resolve(deps, "toy", "you/site", "main"));
  });

  test("fixed strings by default; regex and case when asked", async () => {
    expect((await search(deps, "toy", "needle.", { pathGlob: "src/**" })).matches).toEqual([]);
    expect((await search(deps, "toy", "needle2[0-9] ", { regex: true, pathGlob: "src/**" })).matches.map((m) => m.line)).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
    expect((await search(deps, "toy", "NEEDLE 0.1", { caseSensitive: true })).matches.map((m) => m.path)).toEqual(["lib/f00.ts", "lib/f00.ts", "lib/f00.ts", "lib/f00.ts", "lib/f00.ts", "lib/f00.ts", "lib/f00.ts", "lib/f00.ts", "lib/f00.ts", "lib/f00.ts", "lib/f00.ts"]);
    expect((await search(deps, "toy", "TWO", { caseSensitive: true })).matches.map((m) => m.path)).toEqual(["story.txt"]);
    await expectCode(search(deps, "toy", "(", { regex: true }), 400);
  });

  test("at a rev per repo", async () => {
    const r = await search(deps, "toy", "two", { revs: { "you/site": firstCommit }, pathGlob: "story.txt" });
    expect(r.matches).toMatchObject([{ repo: "you/site", sha: firstCommit, text: "two" }]);
    expect((await search(deps, "toy", "only on feature", { revs: { "you/site": "feature" } })).matches).toHaveLength(1);
  });

  test("20 matches per file, 500 in all", async () => {
    const one = await search(deps, "toy", "needle", { pathGlob: "src/a.ts" });
    expect(one.matches).toHaveLength(20);
    const all = await search(deps, "toy", "needle");
    expect(all.matches).toHaveLength(500);
    expect(all.truncated).toBe(true);
    const perFile = new Map<string, number>();
    for (const m of all.matches) perFile.set(`${m.repo} ${m.path}`, (perFile.get(`${m.repo} ${m.path}`) ?? 0) + 1);
    expect(Math.max(...perFile.values())).toBe(20);
    // Both repos were searched before the cap.
    expect(new Set(all.matches.map((m) => m.repo))).toEqual(new Set(["you/site", "you/api"]));
  });

  test("binary files are skipped, and bad queries refused", async () => {
    expect((await search(deps, "toy", "PNG")).matches).toEqual([]);
    await expectCode(search(deps, "toy", ""), 400);
    await expectCode(search(deps, "toy", "a\nb"), 400);
    await expectCode(search(deps, "missing", "x"), 404);
  });
});

describe("blame", () => {
  test("ranges of lines by commit, with author, time and summary", async () => {
    const r = await blame(deps, "toy", "you/site", "main", "story.txt");
    const second = await resolve(deps, "toy", "you/site", "v1");
    expect(r).toEqual([
      { start: 1, end: 1, commit: firstCommit, author: "Alice", authorTime: 1_700_000_000, summary: "first" },
      { start: 2, end: 2, commit: second, author: "Bob", authorTime: 1_700_100_000, summary: "second" },
      { start: 3, end: 3, commit: firstCommit, author: "Alice", authorTime: 1_700_000_000, summary: "first" },
      { start: 4, end: 4, commit: second, author: "Bob", authorTime: 1_700_100_000, summary: "second" },
    ]);
    const old = await blame(deps, "toy", "you/site", firstCommit, "story.txt");
    expect(old).toEqual([{ start: 1, end: 4, commit: firstCommit, author: "Alice", authorTime: 1_700_000_000, summary: "first" }]);
  });

  test("refuses files over the size cap", async () => {
    await expectCode(blame(deps, "toy", "you/site", "main", "huge.txt"), 413);
    await expectCode(blame(deps, "toy", "you/site", "main", "nope.txt"), 404);
  });
});
