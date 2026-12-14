import { describe, expect, test } from "bun:test";
import { HOME, parseHash, ticketList, ticketRefs, toHash, type Route } from "../../src/app/route";

describe("the app's routes", () => {
  test("a route survives the round trip through its hash, defaults left out", () => {
    const routes: Route[] = [
      HOME,
      { ...HOME, section: "work", project: "forge", pick: 33, show: "all", q: "code viewer" },
      { ...HOME, section: "epics", pick: 8 },
      { ...HOME, section: "history", project: "a-b", q: "#12" },
      { ...HOME, section: "rules", project: "forge" },
    ];
    for (const r of routes) expect(parseHash(toHash(r))).toEqual(r);
    expect(toHash(HOME)).toBe("#/needs-you");
    expect(toHash({ ...HOME, section: "work", project: "forge", pick: 33 })).toBe("#/work?project=forge&t=33");
  });

  test("an empty or unknown hash is Needs you, and bad values fall back to their defaults", () => {
    expect(parseHash("")).toEqual(HOME);
    expect(parseHash("#/nope?t=abc&show=weird")).toEqual(HOME);
    expect(parseHash("#/work?t=-3")).toEqual({ ...HOME, section: "work" });
  });

  test("rules without a project is the work list", () => {
    expect(parseHash("#/rules")).toEqual({ ...HOME, section: "work" });
  });

  test("#/t/33 is a link to ticket 33", () => {
    expect(parseHash("#/t/33")).toEqual({ ticket: 33 });
  });

  test("ticket numbers typed as a list, with or without #, commas or spaces", () => {
    expect(ticketList("#12, 14 #15")).toEqual([12, 14, 15]);
    expect(ticketList("  ")).toEqual([]);
    expect(ticketList("12, twelve")).toBeNull();
    expect(ticketList("#0")).toBeNull();
  });

  test("ticket references in text, but not inside words, URLs or anchors", () => {
    expect(ticketRefs("Waits on #31 and (#34), see #x")).toEqual(["Waits on ", { id: 31 }, " and (", { id: 34 }, "), see #x"]);
    expect(ticketRefs("#8 first")).toEqual([{ id: 8 }, " first"]);
    expect(ticketRefs("issue#12 and https://x.dev/#33")).toEqual(["issue#12 and https://x.dev/#33"]);
    expect(ticketRefs("")).toEqual([]);
  });
});
