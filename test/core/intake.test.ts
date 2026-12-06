import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent, type FakeAgentScript } from "../../src/agents/fake";
import { describe as describeEvent } from "../../src/core/describe";
import { ticketEvents } from "../../src/core/events";
import { buildIntakePrompt, runIntake } from "../../src/core/intake";
import { Loop } from "../../src/core/loop";
import { getRun } from "../../src/core/runs";
import { INTAKE_PROMPT } from "../../src/core/templates";
import { addIdea, getTicket, ideaTitle, NO_PROJECT, specOf, transition } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge } from "../fixtures";

const IDEA = "Add an RSS feed to the site.\nPosts only, newest first.";
const spec = (over: object = {}) => ({ project: "toy", new_project: null, title: "RSS feed for posts", body: "Serve /feed.xml.", ...over });
const intakeResult = (s: object | null, outcome = "success") => ({ version: 2, stage: "intake", outcome, summary: "An RSS feed.", spec: s });

/** The toy Forge with a claimed idea, run through intake with a scripted agent. */
async function intake(script: FakeAgentScript, text = IDEA) {
  const s = await makeToyForge();
  const idea = addIdea(s.db, text);
  transition(s.db, idea.id, "running");
  const runner = new FakeRunner([s.home]);
  const agent = new FakeAgent({ hosts: ["api.anthropic.com"], ...script });
  const outcome = await runIntake({ db: s.db, home: s.home, config: s.config, runner, agent, github: new FakeGitHubClient() }, idea.id);
  return { ...s, idea: getTicket(s.db, idea.id)!, outcome, runner, agent };
}

describe("ideas", () => {
  test("an idea is stored with no project, its first line as the title", async () => {
    const s = await makeToyForge();
    const idea = addIdea(s.db, `  ${IDEA}  `);
    expect(idea).toMatchObject({ type: "idea", project: NO_PROJECT, title: "Add an RSS feed to the site.", body: IDEA, state: "queued", spec: null });
    expect(ideaTitle("x".repeat(100))).toHaveLength(80);
  });
});

describe("intake", () => {
  test("an idea becomes a spec tied to an existing project, and an epic queued for planning", async () => {
    const r = await intake({ result: intakeResult(spec()) });
    expect(r.outcome).toMatchObject({ state: "queued", reason: "spec ready for toy; planning next" });
    expect(r.idea).toMatchObject({ type: "epic", project: "toy", title: "RSS feed for posts", body: IDEA, state: "queued" });
    expect(specOf(r.idea)).toEqual(spec());
    expect(getRun(r.db, r.outcome.runId)).toMatchObject({ stage: "intake", state: "succeeded" });
    const history = ticketEvents(r.db, r.idea.id).flatMap((e) => describeEvent(e));
    expect(history).toContain("idea added: Add an RSS feed to the site.");
    expect(history).toContain("an empty run folder, no repos");
    expect(history).toContain("spec for toy: RSS feed for posts");
  });

  test("or a proposed new project, waiting for the owner", async () => {
    const r = await intake({ result: intakeResult(spec({ project: null, new_project: { name: "blog", why: "No project hosts posts." } })) });
    expect(r.outcome).toMatchObject({ state: "needs_you", reason: 'proposes a new project "blog": No project hosts posts.' });
    expect(r.idea).toMatchObject({ type: "idea", project: NO_PROJECT, state: "needs_you" });
    expect(specOf(r.idea)?.new_project).toEqual({ name: "blog", why: "No project hosts posts." });
  });

  test("a project Forge doesn't run is refused, and the idea keeps no project", async () => {
    const r = await intake({ result: intakeResult(spec({ project: "nope" })) });
    expect(r.outcome).toMatchObject({ state: "needs_you", reason: 'intake chose the project "nope", which Forge doesn\'t run' });
    expect(r.idea).toMatchObject({ project: NO_PROJECT, spec: null });
  });

  test("it runs in an empty folder with the projects listed, reaching only the model API, on config's intake agent", async () => {
    // These checks run inside the sandbox: no repo is cloned, and the prompt lists the projects.
    const r = await intake({
      script: "test ! -e site && ls -A | grep -qx .forge && grep -q '^- `toy`: you/site$' .forge/prompt.md && grep -q 'Posts only, newest first.' .forge/prompt.md",
      result: intakeResult(spec()),
    });
    expect(r.outcome).toMatchObject({ state: "queued", reason: "spec ready for toy; planning next" });
    expect(r.agent.runs[0]?.model).toBe("opus");
    expect(r.runner.started[0]).toMatchObject({ egress: ["api.anthropic.com"], kind: "plain" });
    expect(existsSync(join(r.config.runs_dir, String(r.outcome.runId)))).toBe(false);
  });

  test("an agent that can't place the idea leaves it waiting with its reason", async () => {
    const r = await intake({ result: { ...intakeResult(null, "needs_input"), notes: "Which site?" } });
    expect(r.outcome).toMatchObject({ state: "needs_you", reason: "the agent reported needs_input: Which site?" });
  });

  test("a note from Send back reaches the next intake", () => {
    const idea = { id: 3, type: "idea" as const, project: "", title: "t", body: "An idea.", accept: null, state: "running" as const, reason: null, note: "Use the blog, not the docs.", priority: 0, spec: null, parent_id: null, depends_on: "[]", paths: "[]", plan: null, why: null, size: null, tags: "[]", links: "[]", revisit_on: null, depth: 0, unblocked_at: null, job: null, owner_step: null, split: null, hosts: "[]", ci: null, deferred_until: null, defer_reason: null, defer_count: 0, created_at: "", updated_at: "" };
    const prompt = buildIntakePrompt("# Turn an idea into a spec", idea, []);
    expect(prompt).toContain("## Note from the owner");
    expect(prompt).toContain("Use the blog, not the docs.");
    expect(prompt).toContain("Forge runs no projects yet");
  });

  test("intake's prompt says it has no code, rather than asking it to read some", () => {
    expect(INTAKE_PROMPT).toContain("There is no code here");
    expect(INTAKE_PROMPT).not.toContain("checked out");
    expect(INTAKE_PROMPT).not.toContain("the code it touches");
  });
});

test("the loop sends a claimed idea to intake, not the implement flow", async () => {
  const s = await makeToyForge();
  transition(s.db, s.ticketId, "needs_you"); // the toy ticket isn't part of this
  const idea = addIdea(s.db, IDEA);
  const agent = new FakeAgent({ result: intakeResult(spec()) });
  const loop = new Loop({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github: new FakeGitHubClient(), maxAgents: () => 1 });
  const o = await loop.runOnce();
  expect(o).toMatchObject({ state: "queued", reason: "spec ready for toy; planning next" });
  expect(getRun(s.db, o!.runId)?.stage).toBe("intake");
  expect(getTicket(s.db, idea.id)).toMatchObject({ type: "epic", state: "queued" });
});
