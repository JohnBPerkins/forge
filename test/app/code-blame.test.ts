import { describe, expect, test } from "bun:test";
import { age, blameLabel, groupAt, groupBlame, shortTitle } from "../../src/app/code-blame";
import type { BlameOrigin, CodeBlameRange } from "../../src/server/code";

const NOW = 1_700_000_000_000;
const origin = (id: number, title: string): BlameOrigin => ({
  kind: "agent",
  ticket: { id, title, state: "done", project: "site" },
  run: { id: 7, stage: "implement", started_at: "2023-11-14T00:00:00.000Z" },
  epic: null,
  specTicketId: id,
  briefRunId: null,
});
const range = (start: number, end: number, commit: string, o: BlameOrigin | null = null): CodeBlameRange => ({
  start,
  end,
  commit,
  author: "Alice",
  authorTime: NOW / 1000 - 3 * 86_400,
  summary: `commit ${commit}`,
  origin: o,
});

describe("groupBlame", () => {
  test("joins neighbouring ranges of one commit, in line order, and keeps others apart", () => {
    const g = groupBlame([range(5, 6, "b"), range(1, 2, "a"), range(3, 4, "a"), range(7, 7, "a")]);
    expect(g.map((x) => [x.start, x.end, x.range.commit])).toEqual([
      [1, 4, "a"],
      [5, 6, "b"],
      [7, 7, "a"],
    ]);
  });

  test("an empty blame has no groups", () => {
    expect(groupBlame([])).toEqual([]);
  });
});

describe("groupAt", () => {
  const g = groupBlame([range(1, 3, "a"), range(4, 4, "b"), range(5, 9, "c")]);
  test("finds the group holding each line", () => {
    expect([1, 3, 4, 5, 9].map((n) => groupAt(g, n)?.range.commit)).toEqual(["a", "a", "b", "c", "c"]);
  });
  test("a line outside every group has none", () => {
    expect(groupAt(g, 0)).toBeNull();
    expect(groupAt(g, 10)).toBeNull();
    expect(groupAt([], 1)).toBeNull();
  });
});

describe("labels", () => {
  test("Forge's lines show the ticket and a short title; others the author and age", () => {
    const [forge, other] = groupBlame([range(1, 1, "a", origin(12, "Blame that knows Forge and every ticket")), range(2, 2, "b")]);
    expect(blameLabel(forge!, NOW)).toBe("#12 Blame that knows Forge…");
    expect(blameLabel(other!, NOW)).toBe("Alice · 3d");
  });

  test("age uses the largest whole unit", () => {
    const at = (s: number) => age(NOW / 1000 - s, NOW);
    expect([at(10), at(120), at(7200), at(86_400 * 9), at(86_400 * 40), at(86_400 * 800), at(-50)]).toEqual(["now", "2m", "2h", "1w", "1mo", "2y", "now"]);
  });

  test("shortTitle leaves short titles alone", () => {
    expect(shortTitle("Fix it")).toBe("Fix it");
    expect(shortTitle("abcdef", 4)).toBe("abc…");
  });
});
