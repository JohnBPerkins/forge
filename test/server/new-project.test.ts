import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { init } from "../../src/commands/init";
import { openState } from "../../src/core/db";
import { parseManifest } from "../../src/core/manifest";
import { paths } from "../../src/core/paths";
import { addIdea, getTicket, setSpec, transition } from "../../src/core/tickets";
import type { GitHubUserAuth } from "../../src/git/github-user";
import type { NewRepoInput } from "../../src/git/new-repo";
import { adminHandler, OWNER_HEADER, WRITE_HEADER } from "../../src/server/admin";
import { newProjectManifest } from "../../src/server/new-project";
import { capture, tempDir } from "../helpers";

const OWNER = "owner@example.com";
const NEW_REPOS = { template: "you/forge-template", check: "bun test", status_checks: ["test"], private: true };

/** A Forge with an idea whose intake proposed a new project, and a fake for making repos. */
async function forge(opts: { signedIn?: boolean; control?: string; newRepos?: typeof NEW_REPOS | null } = {}) {
  const home = join(tempDir(), ".forge");
  await init(capture(), { FORGE_HOME: home });
  const db = openState(home);
  const idea = addIdea(db, "A newsletter that sends each new post.").id;
  transition(db, idea, "running");
  setSpec(db, idea, { project: null, new_project: { name: "newsletter", why: "Nothing Forge runs sends email." }, title: "Email each new post", body: "Send every new post to subscribers." });
  transition(db, idea, "needs_you", 'proposes a new project "newsletter"');
  const made: NewRepoInput[] = [];
  const user = { token: async () => (opts.signedIn === false ? null : "ghu_owner"), status: () => (opts.signedIn === false ? null : { login: "you", until: null }) } as unknown as GitHubUserAuth;
  const handle = adminHandler({
    db,
    home,
    owners: [OWNER],
    sandboxes: 1,
    user,
    github_app_id: 42,
    new_repos: opts.newRepos === undefined ? NEW_REPOS : opts.newRepos,
    control_source: opts.control ?? "local",
    createRepo: async (input) => {
      made.push(input);
      return { full_name: `${input.owner}/${input.name}`, url: `https://github.com/${input.owner}/${input.name}.git`, default_branch: "main" };
    },
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await handle(new Request(`http://forge.example.ts.net${path}`, { method, headers: { [OWNER_HEADER]: OWNER, [WRITE_HEADER]: "1", "Content-Type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) }));
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const signIn = async () => {
    await call("PUT", "/api/access/passphrase", { next: "correct horse battery" });
    await call("POST", "/api/access/sign-in", { passphrase: "correct horse battery" });
  };
  return { home, db, idea, made, call, signIn };
}

describe("making a project for an idea (Phase 4 task 9)", () => {
  test("asks you to sign in again, makes the repo as you, writes the manifest, and sends the idea to planning", async () => {
    const f = await forge();
    expect((await f.call("POST", `/api/tickets/${f.idea}/create-project`, { name: "newsletter" })).status).toBe(428);
    expect(f.made).toEqual([]);
    await f.signIn();
    const r = await f.call("POST", `/api/tickets/${f.idea}/create-project`, { name: "newsletter" });
    expect(r.status).toBe(201);
    expect(f.made).toEqual([{ token: "ghu_owner", owner: "you", appId: 42, template: "you/forge-template", name: "newsletter", private: true, description: "Email each new post", statusChecks: ["test"] }]);
    const text = readFileSync(join(paths(f.home).projects, "newsletter.yaml"), "utf8");
    const m = parseManifest(text, "newsletter.yaml");
    expect(m.repos).toEqual([expect.objectContaining({ name: "you/newsletter", url: "https://github.com/you/newsletter.git", check: "bun test" })]);
    expect(getTicket(f.db, f.idea)).toMatchObject({ type: "epic", state: "queued", project: "newsletter" });
  });

  test("refused without new_repos, without your GitHub sign-in, with a control repo on GitHub, or for a bad name", async () => {
    for (const [opts, says] of [
      [{ newRepos: null }, "set new_repos"],
      [{ signedIn: false }, "your own GitHub sign-in"],
      [{ control: "github:you/forge-control" }, "pulls its rules from github:you/forge-control"],
    ] as const) {
      const f = await forge(opts);
      await f.signIn();
      const r = await f.call("POST", `/api/tickets/${f.idea}/create-project`, { name: "newsletter" });
      expect(r.status).toBe(409);
      expect(String(r.body.error)).toContain(says);
      expect(f.made).toEqual([]);
      expect(existsSync(join(paths(f.home).projects, "newsletter.yaml"))).toBe(false);
    }
    const f = await forge();
    await f.signIn();
    expect((await f.call("POST", `/api/tickets/${f.idea}/create-project`, { name: "News Letter" })).status).toBe(400);
  });

  test("the manifest it writes is the example's, pointed at the new repo", () => {
    const text = newProjectManifest("newsletter", { full_name: "you/newsletter", url: "https://github.com/you/newsletter.git", default_branch: "main" }, "npm test");
    expect(text).toContain("project: newsletter\n");
    expect(text).toContain("  - name: you/newsletter\n    url: https://github.com/you/newsletter.git\n    check: npm test\n");
  });
});
