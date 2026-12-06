import { describe, expect, test } from "bun:test";
import { checkRepo } from "../../src/checks/repo-check";
import { FakeGitHubClient } from "../../src/git/github";
import { createRepo, forgeRuleset, type NewRepoInput } from "../../src/git/new-repo";

const INPUT: NewRepoInput = { token: "ghu_owner", owner: "you", appId: 42, template: "you/forge-template", name: "newsletter", private: true, description: "Email each new post", statusChecks: ["test"] };

/** A fake GitHub API answering by "METHOD path", in order where a list is given; records each call. */
function fakeApi(answers: Record<string, { status: number; json?: unknown }[]>) {
  const calls: { call: string; auth: string; body: unknown }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const call = `${init.method} ${new URL(url).pathname}`;
    calls.push({ call, auth: new Headers(init.headers).get("authorization") ?? "", body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const q = answers[call];
    const a = q === undefined || q.length === 0 ? { status: 404, json: { message: "Not Found" } } : q.length > 1 ? q.shift()! : q[0]!;
    return a.status === 204 ? new Response(null, { status: 204 }) : Response.json(a.json ?? {}, { status: a.status });
  };
  return { calls, fetchImpl };
}

const made = { status: 201, json: { full_name: "you/newsletter", id: 777, default_branch: "main" } };

describe("createRepo", () => {
  test("from the template, as the owner; waits for its branch; adds it to the App; adds the ruleset", async () => {
    const api = fakeApi({
      "POST /repos/you/forge-template/generate": [made],
      "GET /repos/you/newsletter/branches/main": [{ status: 404 }, { status: 200, json: { name: "main" } }],
      "GET /user/installations": [{ status: 200, json: { installations: [{ id: 9, app_id: 7, repository_selection: "all" }, { id: 5, app_id: 42, repository_selection: "selected" }] } }],
      "PUT /user/installations/5/repositories/777": [{ status: 204 }],
      "POST /repos/you/newsletter/rulesets": [{ status: 201, json: { id: 1 } }],
    });
    const slept: number[] = [];
    const repo = await createRepo(INPUT, { fetchImpl: api.fetchImpl, api: "https://api.test", sleep: async (ms) => void slept.push(ms) });
    expect(repo).toEqual({ full_name: "you/newsletter", url: "https://github.com/you/newsletter.git", default_branch: "main" });
    expect(api.calls.map((c) => c.call)).toEqual([
      "POST /repos/you/forge-template/generate",
      "GET /repos/you/newsletter/branches/main",
      "GET /repos/you/newsletter/branches/main",
      "GET /user/installations",
      "PUT /user/installations/5/repositories/777",
      "POST /repos/you/newsletter/rulesets",
    ]);
    expect(slept).toEqual([1000]);
    expect(api.calls.every((c) => c.auth === "Bearer ghu_owner")).toBe(true);
    expect(api.calls[0]!.body).toEqual({ owner: "you", name: "newsletter", private: true, description: "Email each new post", include_all_branches: false });
    expect(api.calls.at(-1)!.body).toEqual(forgeRuleset(["test"]));
  });

  test("an installation on all repos isn't changed", async () => {
    const api = fakeApi({
      "POST /repos/you/forge-template/generate": [made],
      "GET /repos/you/newsletter/branches/main": [{ status: 200 }],
      "GET /user/installations": [{ status: 200, json: { installations: [{ id: 5, app_id: 42, repository_selection: "all" }] } }],
      "POST /repos/you/newsletter/rulesets": [{ status: 201 }],
    });
    await createRepo(INPUT, { fetchImpl: api.fetchImpl, sleep: async () => {} });
    expect(api.calls.some((c) => c.call.startsWith("PUT"))).toBe(false);
  });

  test("says what failed: a name that's taken, the App not installed, a ruleset GitHub refused", async () => {
    const taken = fakeApi({ "POST /repos/you/forge-template/generate": [{ status: 422, json: { message: "Name already exists on this account" } }] });
    await expect(createRepo(INPUT, { fetchImpl: taken.fetchImpl, sleep: async () => {} })).rejects.toThrow("HTTP 422 Name already exists");
    const ok = { "POST /repos/you/forge-template/generate": [made], "GET /repos/you/newsletter/branches/main": [{ status: 200 }] };
    const noApp = fakeApi({ ...ok, "GET /user/installations": [{ status: 200, json: { installations: [] } }] });
    await expect(createRepo(INPUT, { fetchImpl: noApp.fetchImpl, sleep: async () => {} })).rejects.toThrow("isn't installed on your account");
    const noRules = fakeApi({ ...ok, "GET /user/installations": [{ status: 200, json: { installations: [{ id: 5, app_id: 42, repository_selection: "all" }] } }], "POST /repos/you/newsletter/rulesets": [{ status: 403, json: { message: "Resource not accessible by integration" } }] });
    await expect(createRepo(INPUT, { fetchImpl: noRules.fetchImpl, sleep: async () => {} })).rejects.toThrow("its ruleset wasn't: HTTP 403");
  });

  test("the ruleset it adds passes Forge's own repo check", async () => {
    const github = new FakeGitHubClient();
    github.responses.set("/repos/you/newsletter", { default_branch: "main", private: false });
    github.responses.set("/repos/you/newsletter/rules/branches/main", forgeRuleset(["test"]).rules.map((r) => ({ ...r, ruleset_id: 1 })));
    github.responses.set("/repos/you/newsletter/rulesets/1", { name: "Forge: review and checks before merging", current_user_can_bypass: "never" });
    const r = await checkRepo(github, { name: "you/newsletter", dir: "newsletter", url: "https://github.com/you/newsletter.git", check: "bun test" }, { always_needs_you: [] });
    expect(r.problems).toEqual([]);
  });
});
