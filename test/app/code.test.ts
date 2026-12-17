import { describe, expect, test } from "bun:test";
import { citationLink, citations, citedPaths, citedRepo, citeLink, codeHref, formatLines, parseCodeHash, parseLines, type CodeLink } from "../../src/app/code-link";
import { folders, MARGIN, pickLines, ROW, scrollTopFor, splitLines, windowRows } from "../../src/app/code";

const round = (l: CodeLink) => parseCodeHash(codeHref(l));

describe("codeHref and parseCodeHash", () => {
  test("a file at a line range", () => {
    const l: CodeLink = { project: "site", repo: "you/site", rev: "main", path: "src/app/main.tsx", lines: [12, 30] };
    expect(codeHref(l)).toBe("#/code/site/you%2Fsite/main/src/app/main.tsx?L=12-30");
    expect(round(l)).toEqual(l);
  });

  test("one line is L=12", () => {
    const l: CodeLink = { project: "p", repo: "o/r", rev: "v1.0", path: "a.ts", lines: [12, 12] };
    expect(codeHref(l)).toEndWith("?L=12");
    expect(round(l)).toEqual(l);
  });

  test("spaces, #, ?, % and unicode in paths, and a slash in a branch", () => {
    for (const path of ["docs/my notes.md", "a#b/c#.ts", "what?/x?y=1&z", "100%/é/日本語/🚀.txt", "a/b/", " lead/trail "]) {
      const l: CodeLink = { project: "my project", repo: "o/r", rev: "feature/x#1", path, lines: [3, 4] };
      const href = codeHref(l);
      // Only the one `#` at the start, and the query is ours.
      expect(href.indexOf("#", 1)).toBe(-1);
      expect(href.split("?").length).toBe(2);
      expect(round(l)).toEqual(l);
    }
  });

  test("a search, alone or with a file", () => {
    const q = "foo bar & baz=#1 + é";
    expect(round({ project: "p", q })).toEqual({ project: "p", q });
    const l: CodeLink = { project: "p", repo: "o/r", rev: "main", path: "x.ts", lines: [1, 2], q };
    expect(round(l)).toEqual(l);
  });

  test("links that stop early", () => {
    expect(codeHref({ project: "p" })).toBe("#/code/p");
    expect(round({ project: "p" })).toEqual({ project: "p" });
    expect(round({ project: "p", repo: "o/r" })).toEqual({ project: "p", repo: "o/r" });
    expect(round({ project: "p", repo: "o/r", rev: "abc123" })).toEqual({ project: "p", repo: "o/r", rev: "abc123" });
    // A path needs a rev, and lines need a path.
    expect(round({ project: "p", repo: "o/r", path: "x.ts" })).toEqual({ project: "p", repo: "o/r" });
    expect(codeHref({ project: "p", repo: "o/r", rev: "main", lines: [1, 2] })).toBe("#/code/p/o%2Fr/main");
  });

  test("works with or without the #, and refuses anything else", () => {
    expect(parseCodeHash("/code/p/o%2Fr/main/a.ts")).toEqual({ project: "p", repo: "o/r", rev: "main", path: "a.ts" });
    expect(parseCodeHash("")).toBeNull();
    expect(parseCodeHash("#/")).toBeNull();
    expect(parseCodeHash("#/code/")).toBeNull();
    expect(parseCodeHash("#/codex/p")).toBeNull();
    expect(parseCodeHash("#/code/p/%E0%A4%A")).toBeNull();
  });

  test("a bad L is left out, not guessed", () => {
    expect(parseCodeHash("#/code/p/o%2Fr/main/a.ts?L=abc")).toEqual({ project: "p", repo: "o/r", rev: "main", path: "a.ts" });
    expect(parseCodeHash("#/code/p/o%2Fr/main/a.ts?L=30-12")?.lines).toEqual([12, 30]);
  });

  test("a fuzzed round trip", () => {
    const chars = ["a", "Z", "0", " ", "#", "?", "&", "=", "%", "+", "é", "日", "🚀", "-", ".", "'", '"', "\\"];
    let seed = 7;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    const word = () => Array.from({ length: 1 + rand(8) }, () => chars[rand(chars.length)]).join("");
    for (let i = 0; i < 300; i++) {
      const a = 1 + rand(5000);
      const l: CodeLink = { project: word(), repo: `${word()}/${word()}`, rev: word(), path: Array.from({ length: 1 + rand(4) }, word).join("/"), lines: [a, a + rand(40)], q: word() };
      expect(round(l)).toEqual(l);
    }
  });
});

describe("line ranges", () => {
  test("parseLines", () => {
    expect(parseLines("12")).toEqual([12, 12]);
    expect(parseLines("12-30")).toEqual([12, 30]);
    expect(parseLines("30-12")).toEqual([12, 30]);
    for (const bad of ["", "0", "0-3", "-3", "3-", "a", "1.5", "1-2-3", " 1", "12345678", null, undefined]) expect(parseLines(bad)).toBeNull();
  });

  test("formatLines is parseLines' inverse", () => {
    expect(formatLines([5, 5])).toBe("5");
    expect(formatLines([5, 9])).toBe("5-9");
    expect(parseLines(formatLines([5, 9]))).toEqual([5, 9]);
  });

  test("a click picks one line; a shift-click stretches from the first picked", () => {
    expect(pickLines(null, 8, false)).toEqual([8, 8]);
    expect(pickLines(null, 8, true)).toEqual([8, 8]);
    expect(pickLines([10, 10], 20, true)).toEqual([10, 20]);
    expect(pickLines([10, 20], 5, true)).toEqual([5, 10]);
    expect(pickLines([10, 20], 15, true)).toEqual([10, 15]);
    expect(pickLines([10, 20], 15, false)).toEqual([15, 15]);
  });
});

describe("windowing", () => {
  test("the top of a long file draws the screen and a margin below", () => {
    const w = windowRows(0, 900, 20_000);
    expect(w.start).toBe(0);
    expect(w.end).toBe(900 / ROW + MARGIN);
  });

  test("in the middle, a margin both sides; never more than a screen and two margins", () => {
    const top = 10_000 * ROW;
    const w = windowRows(top, 900, 20_000);
    expect(w.start).toBe(10_000 - MARGIN);
    expect(w.end).toBe(10_000 + 900 / ROW + MARGIN);
    for (let s = 0; s < 20_000 * ROW; s += 777) {
      const x = windowRows(s, 900, 20_000);
      expect(x.end - x.start).toBeLessThanOrEqual(Math.ceil(900 / ROW) + 1 + 2 * MARGIN);
      // The rows on screen are always drawn.
      expect(x.start).toBeLessThanOrEqual(Math.floor(s / ROW));
      expect(x.end).toBeGreaterThanOrEqual(Math.min(20_000, Math.ceil((s + 900) / ROW)));
    }
  });

  test("clamped to the file: short files, the end, a scroll past it, nothing at all", () => {
    expect(windowRows(0, 900, 10)).toEqual({ start: 0, end: 10 });
    expect(windowRows(20_000 * ROW - 900, 900, 20_000).end).toBe(20_000);
    expect(windowRows(1e9, 900, 100)).toEqual({ start: 100, end: 100 });
    expect(windowRows(-50, 900, 100)).toEqual({ start: 0, end: 100 });
    expect(windowRows(0, 900, 0)).toEqual({ start: 0, end: 0 });
  });

  test("a line scrolls a third of the way down", () => {
    expect(scrollTopFor(1, 900)).toBe(0);
    expect(scrollTopFor(5, 900)).toBe(0);
    expect(scrollTopFor(1001, 900)).toBe(1000 * ROW - 300);
  });

  test("lines and folders", () => {
    expect(splitLines("a\nb\n")).toEqual(["a", "b"]);
    expect(splitLines("a\nb")).toEqual(["a", "b"]);
    expect(splitLines("")).toEqual([""]);
    expect(splitLines("\n")).toEqual([""]);
    expect(folders("a/b/c.ts")).toEqual(["a", "a/b"]);
    expect(folders("c.ts")).toEqual([]);
    expect(folders(undefined)).toEqual([]);
  });
});

describe("problem citations", () => {

  test("path:line and path:line-line, each once, in order; plain paths aren't citations", () => {
    const detail = "error at site/src/feed.ts:12: boom\n  from src/app/main.tsx:30-41, and again site/src/feed.ts:12.\nsee README.md and feed.ts:7 (x.ts:5-2)";
    expect(citations(detail).map((c) => [c.text, c.path, c.lines])).toEqual([
      ["site/src/feed.ts:12", "site/src/feed.ts", [12, 12]],
      ["src/app/main.tsx:30-41", "src/app/main.tsx", [30, 41]],
      ["feed.ts:7", "feed.ts", [7, 7]],
      ["x.ts:5-2", "x.ts", [2, 5]],
    ]);
    expect(citations("no lines in src/a.ts or at a.ts:0 or 12:30")).toEqual([]);
    expect(citations("../etc/passwd:1 /abs/a.ts:2").map((c) => c.path)).toEqual(["abs/a.ts"]);
  });

  test("the path rule is the one briefs use", () => {
    expect(citedPaths("Changed site/src/feed.ts:12, and README.md.")).toEqual(["site/src/feed.ts", "README.md"]);
    for (const c of citations("site/src/feed.ts:12 and a.ts:3")) expect(citedPaths(c.text)).toEqual([c.path]);
  });

  test("a cited path's repo: its folder, or the project's only repo", () => {
    expect(citedRepo("site/src/a.ts", ["you/site", "you/api"])).toEqual({ repo: "you/site", path: "src/a.ts" });
    expect(citedRepo("api/a.ts", ["you/site", "you/api"])).toEqual({ repo: "you/api", path: "a.ts" });
    expect(citedRepo("src/a.ts", ["you/site", "you/api"])).toBeNull();
    expect(citedRepo("src/a.ts", ["you/site"])).toEqual({ repo: "you/site", path: "src/a.ts" });
    expect(citedRepo("site/a.ts", ["you/site"])).toEqual({ repo: "you/site", path: "a.ts" });
  });

  test("a citation opens at the run's head when Forge knows it, else the default branch", () => {
    const [c] = citations("failed at site/src/feed.ts:12-14");
    const repos = ["you/site", "you/api"];
    const head = citationLink("p", c!, repos, { "you/site": "abc123" }, { "you/site": "main" })!;
    expect(head).toEqual({ project: "p", repo: "you/site", rev: "abc123", path: "src/feed.ts", lines: [12, 14] });
    expect(codeHref(head)).toBe("#/code/p/you%2Fsite/abc123/src/feed.ts?L=12-14");
    expect(citationLink("p", c!, repos, {}, { "you/site": "main" })?.rev).toBe("main");
    expect(citationLink("p", c!, repos, {}, {})).toBeNull();
    expect(citationLink("p", citations("src/x.ts:1")[0]!, repos, {}, { "you/site": "main" })).toBeNull();
  });

  test("a quiz cite opens at its rev, else the default branch, with its lines", () => {
    expect(citeLink("p", { repo: "o/r", path: "a/b.ts", lines: [3, 9], rev: "v1" }, { "o/r": "main" })).toEqual({ project: "p", repo: "o/r", rev: "v1", path: "a/b.ts", lines: [3, 9] });
    expect(citeLink("p", { repo: "o/r", path: "a/b.ts" }, { "o/r": "main" })).toEqual({ project: "p", repo: "o/r", rev: "main", path: "a/b.ts" });
    expect(citeLink("p", { repo: "o/r", path: "a/b.ts" }, {})).toBeNull();
  });
});
