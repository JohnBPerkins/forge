import { describe, expect, test } from "bun:test";
import { wordChanges } from "../../src/app/diff";
import { codeHref, diffLineLink } from "../../src/app/code-link";

const cut = (s: string, rs: [number, number][]) => rs.map(([a, b]) => s.slice(a, b));

describe("wordChanges", () => {
  test("marks only the words that changed on each side", () => {
    const a = "const limit = 10; // per page";
    const b = "const limit = 25; // per request";
    const w = wordChanges(a, b)!;
    expect(cut(a, w.old)).toEqual(["10", "page"]);
    expect(cut(b, w.new)).toEqual(["25", "request"]);
  });

  test("changed words with only spaces between join into one mark; unchanged punctuation splits them", () => {
    const a = "say hello world now";
    const b = "say goodbye moon now";
    let w = wordChanges(a, b)!;
    expect(cut(a, w.old)).toEqual(["hello world"]);
    expect(cut(b, w.new)).toEqual(["goodbye moon"]);
    w = wordChanges("return a.b;", "return x.y;")!;
    expect(cut("return x.y;", w.new)).toEqual(["x", "y"]);
  });

  test("identical lines have no marks; very long pairs are skipped", () => {
    expect(wordChanges("same", "same")).toEqual({ old: [], new: [] });
    const long = "x ".repeat(400);
    expect(wordChanges(long, long + "y")).toBeNull();
  });
});

describe("diffLineLink", () => {
  // @@ -10,4 +10,5 @@: a context line, one removed, two added, a context line.
  const hunk = [
    { kind: " " as const, old: 10, new: 10 },
    { kind: "-" as const, old: 11, new: null },
    { kind: "+" as const, old: null, new: 11 },
    { kind: "+" as const, old: null, new: 12 },
    { kind: " " as const, old: 12, new: 13 },
  ];
  const at = { project: "site", repo: "you/site", base: "base111", head: "head222", path: "src/new.ts", oldPath: "src/old.ts", hunk };

  test("the RIGHT side opens the PR's head at the new path, with the hunk's new lines highlighted", () => {
    const l = diffLineLink({ ...at, side: "RIGHT", line: 12 });
    expect(l).toEqual({ project: "site", repo: "you/site", rev: "head222", path: "src/new.ts", lines: [10, 13] });
    expect(codeHref(l)).toBe("#/code/site/you%2Fsite/head222/src/new.ts?L=10-13");
  });

  test("the LEFT side opens the base at the old path, with the hunk's old lines highlighted", () => {
    const l = diffLineLink({ ...at, side: "LEFT", line: 11 });
    expect(l).toEqual({ project: "site", repo: "you/site", rev: "base111", path: "src/old.ts", lines: [10, 12] });
    expect(codeHref(l)).toBe("#/code/site/you%2Fsite/base111/src/old.ts?L=10-12");
  });

  test("without a rename the LEFT side keeps the path; a one-sided hunk still holds the line", () => {
    expect(diffLineLink({ ...at, oldPath: null, side: "LEFT", line: 11 }).path).toBe("src/new.ts");
    const added = [{ kind: "+" as const, old: null, new: 1 }, { kind: "+" as const, old: null, new: 2 }];
    expect(diffLineLink({ ...at, hunk: added, side: "RIGHT", line: 2 }).lines).toEqual([1, 2]);
  });
});
