import { describe, expect, test } from "bun:test";
import { planShape, renderShape } from "../../src/core/plan-shape";
import { buildPrompt } from "../../src/core/prompt";
import { renderPlan } from "../../src/core/reviews";
import { getTicket } from "../../src/core/tickets";
import { makeToyForge } from "../fixtures";

const t = (key: string, paths: string[], depends_on: string[] = []) => ({ key, paths, depends_on });

// Epic 8 (the code viewer) on validator, as it was planned: 8 tickets, mostly in a line.
const EPIC_8 = [
  t("core", ["forge/src/core/code.ts", "forge/src/core/paths.ts", "forge/test/core/code.test.ts", "forge/docs/code-viewer.md"]),
  t("api", ["forge/src/server/code.ts", "forge/src/server/admin.ts", "forge/src/app/api.ts", "forge/test/server/code.test.ts"], ["core"]),
  t("screen", ["forge/src/app/code.tsx", "forge/src/app/main.tsx", "forge/docs/code-viewer.md"], ["api"]),
  t("origins", ["forge/src/core/migrations.ts", "forge/src/core/provenance.ts", "forge/src/core/prs.ts"]),
  t("nav", ["forge/src/core/nav.ts", "forge/src/core/migrations.ts", "forge/src/server/code.ts", "forge/docs/code-viewer.md"], ["core", "api", "origins"]),
  t("goto", ["forge/src/app/code.tsx", "forge/src/app/code-nav.ts", "forge/src/app/api.ts"], ["screen", "nav"]),
  t("blame", ["forge/src/server/code.ts", "forge/src/app/code.tsx", "forge/src/app/code-blame.ts", "forge/docs/code-viewer.md"], ["screen", "origins", "goto"]),
  t("open", ["forge/src/app/diff.tsx", "forge/src/app/main.tsx", "forge/src/core/artifacts.ts"], ["screen", "blame"]),
];

describe("planShape", () => {
  test("epic 8 as planned: 7 waves, and two tickets held apart by a shared docs file", () => {
    const s = planShape(EPIC_8);
    expect(s.waves).toEqual([["core", "origins"], ["api"], ["screen"], ["nav"], ["goto"], ["blame"], ["open"]]);
    expect(s.clashes).toEqual([{ a: "screen", b: "nav", paths: ["forge/docs/code-viewer.md"] }]);
  });

  test("the same work planned wide: shared code first, docs last, split by file", () => {
    const s = planShape([
      t("core", ["forge/src/core/code.ts", "forge/src/core/paths.ts"]),
      t("origins", ["forge/src/core/migrations.ts", "forge/src/core/provenance.ts"]),
      t("api", ["forge/src/server/code.ts", "forge/src/app/api.ts"], ["core"]),
      t("nav", ["forge/src/core/nav.ts"], ["core"]),
      t("screen", ["forge/src/app/code.tsx"], ["api"]),
      t("blame", ["forge/src/app/code-blame.ts", "forge/src/server/blame.ts"], ["origins", "api"]),
      t("goto", ["forge/src/app/code-nav.ts"], ["nav", "api"]),
      t("docs", ["forge/docs/code-viewer.md"], ["screen", "blame", "goto"]),
    ]);
    expect(s.waves).toEqual([["core", "origins"], ["api", "nav"], ["screen", "blame", "goto"], ["docs"]]);
    expect(s.clashes).toEqual([]);
  });

  test("a folder overlaps the files inside it; tickets that depend on each other aren't a clash", () => {
    const s = planShape([t("a", ["site/src"]), t("b", ["site/src/feed.ts"]), t("c", ["site/src/x.ts"], ["a"])]);
    expect(s.waves).toEqual([["a"], ["b", "c"]]);
    expect(s.clashes).toEqual([{ a: "a", b: "b", paths: ["site/src"] }]);
  });

  test("renderShape lists the waves and the clashes for the reviewer, and renderPlan includes it", () => {
    const text = renderShape(EPIC_8);
    expect(text).toContain("8 tickets in 7 waves.");
    expect(text).toContain("- Wave 1: core, origins");
    expect(text).toContain("- screen and nav: `forge/docs/code-viewer.md`");
    const plan = EPIC_8.map((c) => ({ ...c, title: c.key, body: "", accept: null, owner_step: null, hosts: [], ci: null }));
    expect(renderPlan(plan)).toContain("8 tickets in 7 waves.");
  });
});

describe("the planner's and plan reviewer's prompts", () => {
  test("say to plan wide, whatever the control repo's prompt says; the implementer's doesn't", async () => {
    const s = await makeToyForge();
    const t = getTicket(s.db, s.ticketId)!;
    const manifest = { repos: [], concurrency: { max_agents: 3 } } as unknown as Parameters<typeof buildPrompt>[2];
    const plan = buildPrompt("# A control repo prompt from before", t, manifest, "plan");
    expect(plan).toContain("## Plan wide, not long");
    expect(plan).toContain("This project runs up to 3 tickets at once.");
    expect(plan).toContain("Documentation goes in one last ticket");
    expect(buildPrompt("# x", t, manifest, "plan_review")).toContain("Reject a plan that is needlessly serial");
    expect(buildPrompt("# x", t, manifest, "implement")).not.toContain("Plan wide");
  });
});
