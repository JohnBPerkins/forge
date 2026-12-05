import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkRepo, codeownersCovers, workflowProblems } from "../../src/checks/repo-check";
import { ticketEvents } from "../../src/core/events";
import { runTicket } from "../../src/core/flow";
import { paths } from "../../src/core/paths";
import { FakeAgent } from "../../src/agents/fake";
import { TokenError } from "../../src/git/credentials";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge } from "../fixtures";

const REPO = { name: "you/site", url: "https://github.com/you/site.git", check: "bun test", dir: "site" };
const b64 = (s: string) => ({ content: Buffer.from(s).toString("base64"), encoding: "base64" });
const CI = "on:\n  pull_request:\n  push:\n    branches: [main]\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun test\n";

/** A repo set up as Forge needs; `over` changes or removes (undefined) answers. */
function github(over: Record<string, unknown> = {}) {
  const gh = new FakeGitHubClient();
  const base: Record<string, unknown> = {
    "/repos/you/site": { default_branch: "main" },
    "/repos/you/site/rules/branches/main": [
      { type: "pull_request", ruleset_id: 7, parameters: { required_approving_review_count: 1, require_code_owner_review: true } },
      { type: "required_status_checks", ruleset_id: 7, parameters: { required_status_checks: [{ context: "test" }] } },
    ],
    "/repos/you/site/rulesets/7": { name: "main", current_user_can_bypass: "never" },
    "/repos/you/site/contents/.github/CODEOWNERS?ref=main": b64("# owners\n/auth/ @you\n"),
    "/repos/you/site/contents/.github/workflows?ref=main": [{ name: "ci.yml", path: ".github/workflows/ci.yml" }],
    "/repos/you/site/contents/.github/workflows/ci.yml?ref=main": b64(CI),
    ...over,
  };
  for (const [k, v] of Object.entries(base)) if (v !== undefined) gh.responses.set(k, v);
  return gh;
}
const whats = async (gh: FakeGitHubClient, always: string[] = ["auth/"]) => (await checkRepo(gh, REPO, { always_needs_you: always })).problems.map((p) => p.what);

describe("GitHub repo check", () => {
  test("passes on a repo set up as Forge needs", async () => {
    expect(await checkRepo(github(), REPO, { always_needs_you: ["auth/"] })).toEqual({ repo: "you/site", ok: true, problems: [] });
  });

  test("fails on a repo with no ruleset, saying how to fix it", async () => {
    const r = await checkRepo(github({ "/repos/you/site/rules/branches/main": [] }), REPO, { always_needs_you: [] });
    expect(r.ok).toBe(false);
    expect(r.problems.map((p) => p.what)).toEqual(["main doesn't require an approving review before merging", "main doesn't require status checks to pass"]);
    expect(r.problems[0]?.fix).toContain("Settings → Rules → Rulesets");
  });

  test("fails when the status check rule names no checks", async () => {
    const rules = [
      { type: "pull_request", ruleset_id: 7, parameters: { required_approving_review_count: 1, require_code_owner_review: true } },
      { type: "required_status_checks", ruleset_id: 7, parameters: { required_status_checks: [] } },
    ];
    expect(await whats(github({ "/repos/you/site/rules/branches/main": rules }))).toEqual(["main doesn't require status checks to pass"]);
  });

  test("fails when Forge's token can bypass the ruleset", async () => {
    expect(await whats(github({ "/repos/you/site/rulesets/7": { name: "main", current_user_can_bypass: "always" } }))).toEqual([
      'Forge\'s token can bypass the ruleset "main" (always)',
    ]);
  });

  test("fails when Forge can't read a ruleset, since it can't tell whether it can bypass it", async () => {
    expect(await whats(github({ "/repos/you/site/rulesets/7": undefined }))).toEqual(["Forge can't tell whether its token can bypass ruleset 7 (HTTP 404)"]);
    expect(await whats(github({ "/repos/you/site/rulesets/7": { name: "main" } }))).toEqual(["Forge can't tell whether its token can bypass ruleset 7 (HTTP 200)"]);
  });

  test("fails when CODEOWNERS doesn't cover an always_needs_you path, or code owner review is off", async () => {
    expect(await whats(github(), ["auth/", "billing/"])).toEqual(["CODEOWNERS doesn't cover billing/ (from always_needs_you)"]);
    const off = github({
      "/repos/you/site/rules/branches/main": [
        { type: "pull_request", ruleset_id: 7, parameters: { required_approving_review_count: 1 } },
        { type: "required_status_checks", ruleset_id: 7, parameters: { required_status_checks: [{ context: "test" }] } },
      ],
    });
    expect(await whats(off)).toEqual(["main doesn't require code owner review, so CODEOWNERS can't hold back always_needs_you changes"]);
  });

  test("a private repo on a plan without rulesets says so", async () => {
    const gh = github({ "/repos/you/site/rules/branches/main": undefined });
    gh.getJson = async (path) =>
      path === "/repos/you/site/rules/branches/main"
        ? { status: 403, json: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature." } }
        : FakeGitHubClient.prototype.getJson.call(gh, path);
    expect(await whats(gh)).toEqual(["GitHub doesn't offer rulesets on you/site: it's private on a plan without them"]);
  });

  test("a repo the token can't see fails", async () => {
    expect(await whats(github({ "/repos/you/site": undefined }))).toEqual(["Forge's token can't read you/site (HTTP 404)"]);
  });

  test("a repo the GitHub App isn't installed on fails, saying so", async () => {
    const gh = github();
    gh.getJson = async () => {
      throw new TokenError("the GitHub App isn't installed on you/site (HTTP 404); install it on that repo in the App's settings");
    };
    const r = await checkRepo(gh, REPO, { always_needs_you: [] });
    expect(r.ok).toBe(false);
    expect(r.problems[0]!.what).toContain("the GitHub App isn't installed on you/site");
  });

  test("CODEOWNERS patterns cover folders, globs and everything", () => {
    expect(codeownersCovers("/auth/", "auth/")).toBe(true);
    expect(codeownersCovers("auth/**", "auth/")).toBe(true);
    expect(codeownersCovers("*", "billing/")).toBe(true);
    expect(codeownersCovers("/api/", "auth/")).toBe(false);
  });
});

describe("workflows", () => {
  test("pull_request_target is refused", () => {
    expect(workflowProblems("w.yml", "on: pull_request_target\njobs: {}\n").map((p) => p.what)).toEqual([
      "w.yml runs on pull_request_target, which runs with the repo's secrets and write token on a PR's code",
    ]);
  });

  test("secrets in a workflow agent branches trigger are refused", () => {
    const pr = "on: [pull_request]\njobs:\n  d:\n    steps:\n      - run: deploy ${{ secrets.DEPLOY_KEY }}\n";
    expect(workflowProblems("w.yml", pr)).toHaveLength(1);
    const anyPush = "on:\n  push:\njobs:\n  d:\n    steps:\n      - run: x ${{ secrets.NPM }}\n";
    expect(workflowProblems("w.yml", anyPush)).toHaveLength(1);
  });

  test("secrets only on pushes to main, or only GITHUB_TOKEN, are fine", () => {
    expect(workflowProblems("w.yml", "on:\n  push:\n    branches: [main]\njobs:\n  d:\n    steps:\n      - run: x ${{ secrets.NPM }}\n")).toEqual([]);
    expect(workflowProblems("w.yml", "on: pull_request\njobs:\n  d:\n    steps:\n      - run: x ${{ secrets.GITHUB_TOKEN }}\n")).toEqual([]);
  });

  test("a secret the manifest lists in agent_readable_ci_secrets is allowed; any other still isn't", () => {
    const two = "on: pull_request\njobs:\n  d:\n    steps:\n      - run: x ${{ secrets.PUBLIC_PULL }} ${{ secrets.DEPLOY_KEY }}\n";
    expect(workflowProblems("w.yml", two, ["PUBLIC_PULL"]).map((p) => p.what)).toEqual([
      "w.yml uses secrets (DEPLOY_KEY) and runs on agent branches, so an agent's code could read them",
    ]);
    expect(workflowProblems("w.yml", two, ["PUBLIC_PULL", "DEPLOY_KEY"])).toEqual([]);
    const dynamic = "on: pull_request\njobs:\n  d:\n    steps:\n      - run: x ${{ secrets[matrix.name] }}\n";
    expect(workflowProblems("w.yml", dynamic, ["PUBLIC_PULL"])).toHaveLength(1);
  });

  test("Forge's own workflows pass, with the Docker token its forge manifest lists", () => {
    for (const f of ["ci.yml", "release.yml"]) {
      expect(workflowProblems(f, readFileSync(join(import.meta.dir, "../../.github/workflows", f), "utf8"), ["SBX_DOCKER_TOKEN"])).toEqual([]);
    }
  });

  test("pull_request filters name the PR's base branch, which for agent PRs is the default branch", () => {
    const pr = (filter: string) => `on:\n  pull_request:\n    ${filter}\njobs:\n  d:\n    steps:\n      - run: x \${{ secrets.NPM }}\n`;
    // Ignoring agent/** as a base doesn't stop agent PRs into main from running it.
    expect(workflowProblems("w.yml", pr('branches-ignore: ["agent/**"]'))).toHaveLength(1);
    expect(workflowProblems("w.yml", pr("branches-ignore: [main]"))).toEqual([]);
    expect(workflowProblems("w.yml", pr("branches: [main]"), [], "develop")).toEqual([]);
    expect(workflowProblems("w.yml", pr("branches: [develop]"), [], "develop")).toHaveLength(1);
    expect(workflowProblems("w.yml", pr("branches-ignore: [main]"), [], "develop")).toHaveLength(1);
  });

  test("push filters name the pushed branch", () => {
    const push = (filter: string) => `on:\n  push:\n    ${filter}\njobs:\n  d:\n    steps:\n      - run: x \${{ secrets.NPM }}\n`;
    expect(workflowProblems("w.yml", push('branches-ignore: ["agent/**"]'))).toEqual([]);
    expect(workflowProblems("w.yml", push("branches-ignore: [main]"))).toHaveLength(1);
    expect(workflowProblems("w.yml", push('branches: ["agent/*"]'))).toHaveLength(1);
  });

  test("a push filtered only by tags doesn't run on agent branches", () => {
    expect(workflowProblems("w.yml", 'on:\n  push:\n    tags: ["v*"]\njobs:\n  d:\n    steps:\n      - run: x ${{ secrets.NPM }}\n')).toEqual([]);
  });
});

describe("before a run", () => {
  test("a project whose repo fails the check doesn't run, and the ticket says why", async () => {
    const s = await makeToyForge();
    const file = join(paths(s.home).projects, "toy.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/url: file:\/\/\S+/, "url: https://github.com/you/site.git"));
    const runner = new FakeRunner([s.home]);
    const gh = github({ "/repos/you/site/rules/branches/main": [] });
    const o = await runTicket({ db: s.db, home: s.home, config: s.config, runner, agent: new FakeAgent({}), github: gh }, s.ticketId);
    expect(o.state).toBe("needs_you");
    expect(o.reason).toStartWith("GitHub repo check failed for you/site: main doesn't require an approving review before merging");
    expect(runner.started).toEqual([]);
    expect(ticketEvents(s.db, s.ticketId).map((e) => e.kind)).toContain("repo.check");
  });
});
