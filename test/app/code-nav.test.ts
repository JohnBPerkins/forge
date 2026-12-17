import { describe, expect, test } from "bun:test";
import { codeHref } from "../../src/app/code-link";
import { candidates, emptyHistory, identAt, MAX_HISTORY, pollDelay, splitTokens, step, symbolSpans, visit, type NavDefinition } from "../../src/app/code-nav";

describe("identAt", () => {
  const line = "  const total = sum(items, $x) + 42;";
  test("the identifier the column falls in, start to end", () => {
    expect(identAt(line, 2)).toEqual({ name: "const", start: 2, end: 7 });
    expect(identAt(line, 10)).toEqual({ name: "total", start: 8, end: 13 });
    expect(identAt(line, 16)).toEqual({ name: "sum", start: 16, end: 19 });
    expect(identAt(line, line.indexOf("$x") + 1)?.name).toBe("$x");
  });

  test("a caret just after a name still finds it", () => {
    expect(identAt(line, 13)?.name).toBe("total");
    expect(identAt("foo", 3)?.name).toBe("foo");
  });

  test("nothing on a space, an operator or a number", () => {
    expect(identAt(line, 0)).toBeNull();
    expect(identAt(line, line.indexOf("+"))).toBeNull();
    expect(identAt(line, line.indexOf("42") + 1)).toBeNull();
    expect(identAt("", 0)).toBeNull();
    expect(identAt("abc", -1)).toBeNull();
    expect(identAt("abc", 4)).toBeNull();
  });

  test("underscores, digits after the first letter, and unicode", () => {
    expect(identAt("x = _private_2 + 1", 6)?.name).toBe("_private_2");
    expect(identAt("let größe = 1", 6)?.name).toBe("größe");
    // Digits ahead of a name aren't part of it.
    expect(identAt("9abc", 2)?.name).toBe("abc");
    expect(identAt("9abc", 0)).toBeNull();
  });
});

describe("symbolSpans and splitTokens", () => {
  test("spans at the index's columns, sorted", () => {
    const text = "return open(path)";
    expect(symbolSpans(text, [{ name: "path", col: 13 }, { name: "open", col: 8, role: "ref" }])).toEqual([
      { name: "open", start: 7, end: 11, role: "ref" },
      { name: "path", start: 12, end: 16, role: "ref" },
    ]);
  });

  test("a column that misses the name falls back to the nearest whole word", () => {
    // Columns counted in bytes: é is two bytes, so the index says 13 where JS counts 12.
    const text = 'const é = "x"; foo(open)';
    const spans = symbolSpans(text, [{ name: "foo", col: 17, role: "def" }]);
    expect(spans).toEqual([{ name: "foo", start: 15, end: 18, role: "def" }]);
    // Not inside a longer word.
    expect(symbolSpans("opener open", [{ name: "open", col: 2 }])).toEqual([{ name: "open", start: 7, end: 11, role: "ref" }]);
    expect(symbolSpans("nothing here", [{ name: "gone", col: 1 }])).toEqual([]);
  });

  test("overlapping spans keep the first", () => {
    expect(symbolSpans("ab", [{ name: "ab", col: 1 }, { name: "ab", col: 1 }])).toHaveLength(1);
  });

  test("tokens are cut at symbol edges, keeping their classes", () => {
    const toks = [
      { cls: "hl-kw", text: "return" },
      { cls: null, text: " open(path)" },
    ];
    const pieces = splitTokens(toks, symbolSpans("return open(path)", [{ name: "open", col: 8 }, { name: "path", col: 13 }]));
    expect(pieces.map((p) => p.text).join("")).toBe("return open(path)");
    expect(pieces).toEqual([
      { cls: "hl-kw", text: "return", sym: null },
      { cls: null, text: " ", sym: null },
      { cls: null, text: "open", sym: 0 },
      { cls: null, text: "(", sym: null },
      { cls: null, text: "path", sym: 1 },
      { cls: null, text: ")", sym: null },
    ]);
  });

  test("a symbol across two tokens keeps one index", () => {
    const pieces = splitTokens(
      [
        { cls: "a", text: "fo" },
        { cls: "b", text: "o!" },
      ],
      [{ name: "foo", start: 0, end: 3 }],
    );
    expect(pieces).toEqual([
      { cls: "a", text: "fo", sym: 0 },
      { cls: "b", text: "o", sym: 0 },
      { cls: "b", text: "!", sym: null },
    ]);
  });
});

describe("candidates", () => {
  const def = (o: Partial<NavDefinition>): NavDefinition => ({
    name: "open",
    kind: "function",
    role: "def",
    line: 1,
    col: 1,
    endLine: 3,
    scope: null,
    repo: "you/site",
    sha: "a".repeat(40),
    path: "src/a.ts",
    lang: "typescript",
    tier: "repo",
    ...o,
  });
  const here = { project: "site", repo: "you/site", rev: "feature/x" };

  test("keeps the server's ranked order and lists repo, path and line", () => {
    const c = candidates(
      [
        def({ tier: "file", path: "src/main.ts", line: 40 }),
        def({ tier: "imports", path: "src/store.ts", line: 12, kind: "method", scope: "Store" }),
        def({ tier: "project", repo: "you/api", path: "lib/open.go", line: 7, sha: "b".repeat(40) }),
      ],
      here,
      { "you/api": "main" },
    );
    expect(c.map((x) => x.label)).toEqual(["you/site · src/main.ts:40", "you/site · src/store.ts:12", "you/api · lib/open.go:7"]);
    expect(c.map((x) => x.detail)).toEqual(["this file · function", "imported · method of Store", "another repo · function"]);
  });

  test("opens at the rev on screen, another repo's default branch, or the commit it was found in", () => {
    const [a, b, d] = candidates(
      [def({ line: 5 }), def({ repo: "you/api", path: "x.go", sha: "b".repeat(40) }), def({ repo: "you/docs", path: "y.py", sha: "c".repeat(40) })],
      here,
      { "you/api": "main" },
    );
    expect(a!.link).toEqual({ project: "site", repo: "you/site", rev: "feature/x", path: "src/a.ts", lines: [5, 5] });
    expect(b!.link.rev).toBe("main");
    expect(d!.link.rev).toBe("c".repeat(40));
  });

  test("the same place twice is listed once", () => {
    expect(candidates([def({}), def({ tier: "file" })], here)).toHaveLength(1);
  });
});

describe("navigation history", () => {
  const at = (n: number) => codeHref({ project: "p", repo: "o/r", rev: "main", path: "a.ts", lines: [n, n] });

  test("a jump keeps where it came from; back and forward walk it", () => {
    let h = visit(emptyHistory(), at(1), at(10));
    h = visit(h, at(10), at(20));
    expect(h.entries).toEqual([at(1), at(10), at(20)]);
    const b1 = step(h, -1)!;
    expect(b1.href).toBe(at(10));
    const b2 = step(b1.history, -1)!;
    expect(b2.href).toBe(at(1));
    expect(step(b2.history, -1)).toBeNull();
    const f = step(b2.history, 1)!;
    expect(f.href).toBe(at(10));
    expect(step(h, 1)).toBeNull();
    expect(step(emptyHistory(), -1)).toBeNull();
  });

  test("a jump after going back drops what was ahead", () => {
    let h = visit(visit(emptyHistory(), at(1), at(2)), at(2), at(3));
    h = step(h, -1)!.history;
    h = visit(h, at(2), at(9));
    expect(h.entries).toEqual([at(1), at(2), at(9)]);
    expect(step(h, 1)).toBeNull();
  });

  test("moving elsewhere between jumps keeps both places", () => {
    let h = visit(emptyHistory(), at(1), at(2));
    h = visit(h, at(5), at(8));
    expect(h.entries).toEqual([at(1), at(2), at(5), at(8)]);
  });

  test("is capped, dropping the oldest", () => {
    let h = emptyHistory();
    for (let i = 0; i < MAX_HISTORY * 2; i++) h = visit(h, at(i), at(i + 1));
    expect(h.entries).toHaveLength(MAX_HISTORY);
    expect(h.entries.at(-1)).toBe(at(MAX_HISTORY * 2));
    expect(h.at).toBe(MAX_HISTORY - 1);
  });
});

test("polling while indexing backs off gently, to 10 s", () => {
  expect(pollDelay(0)).toBe(1000);
  expect(pollDelay(1)).toBe(1500);
  expect(pollDelay(2)).toBeGreaterThan(pollDelay(1));
  expect(pollDelay(50)).toBe(10_000);
});
