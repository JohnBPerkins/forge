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

/** The errors for `data` read as `stage`'s result, or [] when it parses. */
function errors(data: object, stage: Parameters<typeof parseResult>[1] = "implement"): string[] {
  const r = parseResult(JSON.stringify(data), stage);
  return r.ok ? [] : r.errors;
}

const base = (stage: string) => ({ version: 2, stage, outcome: "success", summary: "Done." });
const child = (key: string, over: object = {}) => ({ key, title: `Do ${key}`, body: "", paths: [`site/${key}.ts`], accept: "true", depends_on: [], ...over });

describe("parseResult, version 2", () => {
  test("version 1 is read for the implement stage only, and names no stage", () => {
    expect(errors(valid)).toEqual([]);
    const r = parseResult(JSON.stringify(valid));
    expect(r.ok && r.value.stage).toBe("implement");
    expect(errors(valid, "plan")).toContain('version 1 is only for the implement stage; write version 2 with "stage": "plan"');
    expect(errors({ ...valid, stage: "implement" })).toContain('"stage" is only in version 2');
  });

  test("the result must name the stage that ran", () => {
    expect(errors({ ...base("implement"), proposed_tickets: [] })).toEqual([]);
    expect(errors(base("plan"), "code_review")).toContain('"stage" must be "code_review", the stage this run is');
  });

  test("each stage allows only its own fields", () => {
    expect(errors({ ...base("implement"), verdict: "approve" })).toContain('unknown field "verdict"');
    expect(errors({ ...base("plan_review"), verdict: "approve", children: [] }, "plan_review")).toContain('unknown field "children"');
  });

  test("intake: a spec for one project, or a proposed new project", () => {
    const spec = { project: "site", new_project: null, title: "RSS", body: "Add a feed." };
    const r = parseResult(JSON.stringify({ ...base("intake"), spec }), "intake");
    expect(r.ok && r.value.spec).toEqual(spec);
    expect(errors({ ...base("intake"), spec: { ...spec, project: null, new_project: { name: "blog", why: "No project fits." } } }, "intake")).toEqual([]);
    expect(errors({ ...base("intake"), spec: { ...spec, new_project: { name: "blog", why: "x" } } }, "intake")).toContain('"spec" needs exactly one of "project" and "new_project"');
    expect(errors(base("intake"), "intake")).toContain('"spec" is required when the outcome is success');
    expect(errors({ ...base("intake"), outcome: "needs_input" }, "intake")).toEqual([]);
  });

  test("plan: child tickets with keys, paths, an acceptance command and dependencies", () => {
    const r = parseResult(JSON.stringify({ ...base("plan"), children: [child("a"), child("b", { depends_on: ["a"], accept: null })] }), "plan");
    expect(r.ok && r.value.children.map((c) => [c.key, c.depends_on, c.accept])).toEqual([
      ["a", [], "true"],
      ["b", ["a"], null],
    ]);
    expect(errors(base("plan"), "plan")).toContain('"children" must hold at least one ticket when the outcome is success, or "epics" at least one epic');
    expect(errors({ ...base("plan"), children: [child("a"), child("a")] }, "plan")).toContain('"children": key "a" is used twice');
    expect(errors({ ...base("plan"), children: [child("a", { depends_on: ["z"] })] }, "plan")).toContain('"children": "a" depends on "z", which isn\'t in the plan');
    expect(errors({ ...base("plan"), children: [child("a", { paths: ["../etc"] })] }, "plan")[0]).toContain("paths");
    expect(errors({ ...base("plan"), children: [child("a", { paths: [] })] }, "plan")[0]).toContain("paths");
    expect(errors({ ...base("plan"), children: [child("A b")] }, "plan")[0]).toContain("key");
  });

  test("plan: dependencies that go round in a circle are refused", () => {
    const loop = [child("a", { depends_on: ["c"] }), child("b", { depends_on: ["a"] }), child("c", { depends_on: ["b"] })];
    expect(errors({ ...base("plan"), children: loop }, "plan")).toContain('"children": dependencies go round in a circle: a -> c -> b -> a');
  });

  test("reviews: a verdict and comments on files and lines", () => {
    for (const stage of ["plan_review", "code_review"] as const) {
      const comments = [{ file: "site/a.ts", line: 3, text: "Off by one." }, { text: "Overall fine." }];
      const r = parseResult(JSON.stringify({ ...base(stage), verdict: "reject", comments }), stage);
      expect(r.ok && r.value.verdict).toBe("reject");
      expect(r.ok && r.value.comments[1]).toEqual({ file: null, line: null, text: "Overall fine." });
      expect(errors(base(stage), stage)).toContain('"verdict" is required when the outcome is success');
      expect(errors({ ...base(stage), verdict: "maybe" }, stage)).toContain('"verdict" must be "approve" or "reject"');
      expect(errors({ ...base(stage), verdict: "approve", comments: [{ text: "x", line: 0 }] }, stage)[0]).toContain("line");
    }
  });
});
