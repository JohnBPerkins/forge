import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordEvent } from "../../src/core/events";
import { paths } from "../../src/core/paths";
import { recordPr } from "../../src/core/prs";
import { isCollapsed, markReviewed, setViewed, ticketDiff } from "../../src/core/review";
import { startRun } from "../../src/core/runs";
import { MAX_FILE_LINES, parseDiff } from "../../src/git/diff";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { tempDir } from "../helpers";
import { makeToyForge } from "../fixtures";

/** Commit `files` on `branch` of the bare origin, through a scratch clone. */
async function commitTo(origin: string, branch: string, files: Record<string, string>, from = "main") {
  const dir = join(tempDir(), "clone");
  await git(tempDir(), ["clone", "--quiet", origin, dir]);
  await git(dir, ["checkout", "--quiet", "-B", branch, `origin/${from}`]).catch(() => git(dir, ["checkout", "--quiet", "-b", branch]));
  try {
    await git(dir, ["fetch", "--quiet", "origin", branch]);
    await git(dir, ["reset", "--quiet", "--hard", `origin/${branch}`]);
  } catch {}
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "--quiet", "-m", `change ${branch}`]);
  await git(dir, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
}

async function withPr() {
  const toy = await makeToyForge({ manifestExtra: "always_needs_you: [site/auth/**]\n" });
  const run = startRun(toy.db, toy.ticketId, "implement");
  recordPr(toy.db, { ticketId: toy.ticketId, runId: run.id, repo: "you/site", number: 3, url: "https://github.com/you/site/pull/3" });
  const github = new FakeGitHubClient();
  github.responses.set("/repos/you/site/pulls/3", { head: { ref: `agent/${toy.ticketId}` }, base: { ref: "main" } });
  const branch = `agent/${toy.ticketId}`;
  return { ...toy, github, branch, deps: { db: toy.db, home: toy.home, github } };
}

describe("parseDiff", () => {
  test("files, hunks, line numbers, renames, added and deleted files", () => {
    const text = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,3 @@ function f() {",
      " keep",
      "-old line",
      "+new line",
      " end",
      "\\ No newline at end of file",
      "diff --git a/b.md b/c.md",
      "similarity index 90%",
      "rename from b.md",
      "rename to c.md",
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "index 0000000..3333333",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1 @@",
      "+hello",
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "index 4444444..0000000",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      "diff --git a/logo.png b/logo.png",
      "index 5555555..6666666 100644",
      "Binary files a/logo.png and b/logo.png differ",
      "",
    ].join("\n");
    const [a, renamed, added, deleted, binary] = parseDiff(text);
    expect(a).toMatchObject({ path: "src/a.ts", status: "modified", additions: 1, deletions: 1, blob: "2222222" });
    expect(a!.hunks[0]!.lines).toEqual([
      { kind: " ", text: "keep", old: 10, new: 10 },
      { kind: "-", text: "old line", old: 11, new: null },
      { kind: "+", text: "new line", old: null, new: 11 },
      { kind: " ", text: "end", old: 12, new: 12 },
    ]);
    expect(renamed).toMatchObject({ path: "c.md", oldPath: "b.md", status: "renamed", hunks: [] });
    expect(added).toMatchObject({ path: "new.txt", status: "added", additions: 1, blob: "3333333" });
    expect(deleted).toMatchObject({ path: "gone.txt", status: "deleted", deletions: 1, blob: null });
    expect(binary).toMatchObject({ path: "logo.png", binary: true });
  });

  test("a file past the line limit keeps its counts but not its lines", () => {
    const lines = Array.from({ length: MAX_FILE_LINES + 1 }, (_, i) => `+${i}`);
    const [f] = parseDiff(["diff --git a/big b/big", "index 1..2 100644", `@@ -0,0 +1,${lines.length} @@`, ...lines].join("\n"));
    expect(f).toMatchObject({ large: true, additions: MAX_FILE_LINES + 1, hunks: [] });
  });
});

describe("isCollapsed", () => {
  test.each(["bun.lock", "web/pnpm-lock.yaml", "Cargo.lock", "dist/app.js", "src/__snapshots__/x.snap", "a.min.js"])("%s is folded", (p) => expect(isCollapsed(p)).toBe(true));
  test.each(["src/build.ts", "lock.ts", "README.md"])("%s is not", (p) => expect(isCollapsed(p)).toBe(false));
});

describe("ticketDiff", () => {
  test("diffs the PR from where it meets its base, important files first, in Forge's own copy", async () => {
    const { origin, branch, deps, db, ticketId, home } = await withPr();
    await commitTo(origin, "main", { "later.txt": "main moved on\n" });
    await commitTo(origin, branch, { "zeta.ts": "export const z = 1;\n", "auth/login.ts": "check();\n", "bun.lock": "{}\n", "feed.ts": "feed\n" }, "main~1");
    recordEvent(db, { kind: "brief", ticketId, data: { changed: "Adds feed.ts for the RSS feed.", risks: "", check: "", recommendation: "" } });
    const d = await ticketDiff(deps, ticketId);
    expect(d.problems).toEqual([]);
    expect(d.repos).toHaveLength(1);
    const r = d.repos[0]!;
    expect(r).toMatchObject({ repo: "you/site", dir: "site", number: 3 });
    // main's later commit isn't part of the PR.
    expect(r.files.map((f) => [f.path, f.important, f.collapsed])).toEqual([
      ["auth/login.ts", "always", false],
      ["feed.ts", "brief", false],
      ["zeta.ts", null, false],
      ["bun.lock", null, true],
    ]);
    expect(existsSync(join(paths(home).review, "you__site.git"))).toBe(true);
    expect(d.reviewed_at).toBeNull();
  });

  test("viewed marks hold until the file changes; since-review shows only what's new", async () => {
    const { origin, branch, deps, ticketId, db } = await withPr();
    await commitTo(origin, branch, { "a.ts": "one\n", "b.ts": "two\n" });
    let d = await ticketDiff(deps, ticketId);
    const a = d.repos[0]!.files.find((f) => f.path === "a.ts")!;
    setViewed(db, ticketId, "you/site", "a.ts", a.blob);
    d = await ticketDiff(deps, ticketId);
    expect(d.repos[0]!.files.filter((f) => f.viewed).map((f) => f.path)).toEqual(["a.ts"]);

    await markReviewed({ ...deps, now: () => new Date("2026-12-06T10:00:00Z") }, ticketId);
    await commitTo(origin, branch, { "a.ts": "one, changed\n" });
    d = await ticketDiff(deps, ticketId);
    expect(d.reviewed_at).toBe("2026-12-06T10:00:00.000Z");
    // a.ts changed, so its mark no longer holds.
    expect(d.repos[0]!.files.find((f) => f.path === "a.ts")!.viewed).toBe(false);
    const since = await ticketDiff(deps, ticketId, "since");
    expect(since.repos[0]!.files.map((f) => f.path)).toEqual(["a.ts"]);
    expect(since.repos[0]!.files[0]!.hunks[0]!.lines.map((l) => l.kind + l.text)).toEqual(["-one", "+one, changed"]);

    setViewed(db, ticketId, "you/site", "a.ts", null);
    expect(() => setViewed(db, ticketId, "you/site", "a.ts", "not a blob")).toThrow("blob id");
  });

  test("what's been said on the PR on GitHub comes with it: line comments with their threads, reviews and the conversation", async () => {
    const { origin, branch, deps, ticketId, github } = await withPr();
    await commitTo(origin, branch, { "a.ts": "one\ntwo\n" });
    const user = (login: string) => ({ login });
    github.responses.set("/repos/you/site/pulls/3/comments?per_page=100&page=1", [
      { id: 10, user: user("reviewer"), body: "Why two?", created_at: "2026-12-06T10:00:00Z", html_url: "https://github.com/you/site/pull/3#discussion_r10", path: "a.ts", line: 2, start_line: null, side: "RIGHT" },
      { id: 11, user: user("forge-bot"), body: "It's the second.", created_at: "2026-12-06T10:05:00Z", html_url: "u11", path: "a.ts", line: 2, side: "RIGHT", in_reply_to_id: 10 },
      { id: 12, user: user("reviewer"), body: "Gone now.", created_at: "2026-12-06T09:00:00Z", html_url: "u12", path: "a.ts", line: null, side: "RIGHT" },
    ]);
    github.responses.set("/repos/you/site/pulls/3/reviews?per_page=100&page=1", [
      { user: user("reviewer"), body: "", state: "COMMENTED", submitted_at: "2026-12-06T10:00:00Z", html_url: "r1" },
      { user: user("reviewer"), body: "Fix the count.", state: "CHANGES_REQUESTED", submitted_at: "2026-12-06T10:10:00Z", html_url: "r2" },
    ]);
    github.responses.set("/repos/you/site/issues/3/comments?per_page=100&page=1", [{ user: user("owner"), body: "Thanks!", created_at: "2026-12-06T09:30:00Z", html_url: "c1" }]);
    const r = (await ticketDiff(deps, ticketId)).repos[0]!;
    expect(r.github.comments.map((c) => [c.id, c.author, c.line, c.reply_to])).toEqual([
      [10, "reviewer", 2, null],
      [11, "forge-bot", 2, 10],
      [12, "reviewer", null, null],
    ]);
    // A review with no summary and no verdict is only its line comments; the rest, with the conversation, in time order.
    expect(r.github.notes.map((n) => [n.kind, n.author, n.body, n.state])).toEqual([
      ["comment", "owner", "Thanks!", null],
      ["review", "reviewer", "Fix the count.", "CHANGES_REQUESTED"],
    ]);
  });

  test("comments GitHub won't give are reported, and the diff still shows", async () => {
    const { origin, branch, deps, ticketId, github } = await withPr();
    await commitTo(origin, branch, { "a.ts": "one\n" });
    github.responses.set("/repos/you/site/pulls/3/comments?per_page=100&page=1", { message: "rate limited" });
    const d = await ticketDiff(deps, ticketId);
    expect(d.repos[0]!.files.map((f) => f.path)).toEqual(["a.ts"]);
    expect(d.problems[0]).toContain("couldn't read its comments on GitHub");
  });

  test("a PR GitHub can't describe is reported, not thrown", async () => {
    const { deps, ticketId, github } = await withPr();
    github.responses.delete("/repos/you/site/pulls/3");
    const d = await ticketDiff(deps, ticketId);
    expect(d.repos).toEqual([]);
    expect(d.problems[0]).toContain("you/site #3: GitHub didn't describe");
  });

  test("a hook in the fetched commits never runs", async () => {
    const { origin, branch, deps, ticketId, root } = await withPr();
    const marker = join(root, "hook-ran");
    await commitTo(origin, branch, { ".githooks/post-checkout": `#!/bin/sh\ntouch ${marker}\n`, ".gitattributes": "*.ts diff=evil\n", "x.ts": "x\n" });
    const d = await ticketDiff(deps, ticketId);
    expect(d.repos[0]!.files.map((f) => f.path).sort()).toEqual([".gitattributes", ".githooks/post-checkout", "x.ts"]);
    expect(existsSync(marker)).toBe(false);
  });
});
