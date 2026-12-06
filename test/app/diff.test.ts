import { describe, expect, test } from "bun:test";
import { wordChanges } from "../../src/app/diff";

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
