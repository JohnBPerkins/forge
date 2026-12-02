import { describe, expect, test } from "bun:test";
import { parseResult } from "../../src/core/result";

const valid = {
  version: 1,
  outcome: "success",
  summary: "Added an RSS feed at /feed.xml",
  proposed_tickets: [{ title: "Add Open Graph images", body: "One per post." }],
};

describe("parseResult", () => {
  test("accepts a valid result", () => {
    const r = parseResult(JSON.stringify(valid));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.outcome).toBe("success");
      expect(r.value.proposed_tickets).toHaveLength(1);
    }
  });

  test("defaults proposed_tickets to an empty list", () => {
    const { proposed_tickets: _, ...rest } = valid;
    const r = parseResult(JSON.stringify(rest));
    expect(r.ok && r.value.proposed_tickets).toEqual([]);
  });

  test("rejects text that isn't JSON", () => {
    const r = parseResult("APPROVED");
    expect(r.ok).toBe(false);
  });

  test("rejects unknown fields instead of ignoring them", () => {
    const r = parseResult(JSON.stringify({ ...valid, pr_url: "https://example.com" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContain('unknown field "pr_url"');
  });

  test("rejects a bad outcome", () => {
    const r = parseResult(JSON.stringify({ ...valid, outcome: "APPROVED" }));
    expect(r.ok).toBe(false);
  });

  test("rejects an empty summary", () => {
    const r = parseResult(JSON.stringify({ ...valid, summary: "   " }));
    expect(r.ok).toBe(false);
  });

  test("caps the number of proposed tickets", () => {
    const many = Array.from({ length: 11 }, (_, i) => ({ title: `t${i}`, body: "" }));
    const r = parseResult(JSON.stringify({ ...valid, proposed_tickets: many }));
    expect(r.ok).toBe(false);
  });

  test("reports every problem at once", () => {
    const r = parseResult(JSON.stringify({ version: 2, outcome: "maybe" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.length).toBeGreaterThanOrEqual(3);
  });
});
