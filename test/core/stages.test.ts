import { expect, test } from "bun:test";
import { parseManifest } from "../../src/core/manifest";
import { agentFor, STAGE_NAMES, STAGES } from "../../src/core/stages";
import { STAGE_PROMPTS } from "../../src/core/templates";

const manifest = parseManifest(
  Bun.YAML.stringify({
    project: "site",
    repos: [{ name: "you/site", url: "https://github.com/you/site.git", check: "true" }],
    agents: { planner: "claude-code/opus", implementer: "claude-code/sonnet", reviewer: "claude-code/opus-review" },
    limits: { spend_per_run_usd: 1, minutes_per_run: 5 },
    concurrency: { max_agents: 1 },
    permissions: { push: "agent/*" },
    egress: [],
  }),
  "/x/projects/site.yaml",
);

test("each stage runs on its role's model", () => {
  expect(Object.fromEntries(STAGE_NAMES.map((s) => [s, agentFor(s, manifest).model]))).toEqual({
    intake: "opus",
    plan: "opus",
    plan_review: "opus-review",
    implement: "sonnet",
    code_review: "opus-review",
    job: "sonnet",
    brief: "opus-review",
  });
});

test("only the implement stage may write", () => {
  expect(STAGE_NAMES.filter((s) => STAGES[s].access === "read-write")).toEqual(["implement"]);
});

test("every stage has a built-in prompt asking for its own result", () => {
  for (const s of STAGE_NAMES) {
    expect(STAGE_PROMPTS[s]).toContain(`"stage": "${s}"`);
    expect(STAGE_PROMPTS[s]).toContain('"version": 2');
  }
});
