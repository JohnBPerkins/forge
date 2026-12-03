import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { git, tokenEnv } from "../../src/git/git";
import { collectCommits, prepareWorkspace, WorkspaceError, type Workspace } from "../../src/git/workspace";
import type { RepoSpec } from "../../src/core/manifest";
import { tempDir } from "../helpers";

/** A bare repo at `<root>/origin/<name>.git` with one commit on main. */
async function origin(root: string, name: string): Promise<string> {
  const seed = join(root, "seed", name);
  mkdirSync(seed, { recursive: true });
  await git(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), `# ${name}\n`);
  await git(seed, ["add", "README.md"]);
  await git(seed, ["commit", "--quiet", "-m", "initial"]);
  const bare = join(root, "origin", `${name}.git`);
  mkdirSync(join(root, "origin"), { recursive: true });
  await git(root, ["clone", "--quiet", "--bare", seed, bare]);
  return bare;
}

async function setup(names = ["site"]) {
  const root = tempDir();
  const home = join(root, ".forge");
  const runsDir = join(root, ".forge-runs");
  const repos: RepoSpec[] = [];
  for (const n of names) {
    const bare = await origin(root, n);
    repos.push({ name: `you/${n}`, dir: n, url: `file://${bare}`, check: "true" });
  }
  const ws = await prepareWorkspace({ home, runsDir, runId: 7, ticketId: 42, repos });
  return { root, home, runsDir, ws };
}

/** What an agent does inside the sandbox: edit, commit. */
async function agentCommits(ws: Workspace, dir: string, files: Record<string, string>): Promise<void> {
  const repo = ws.repos.find((r) => r.dir === dir)!;
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(repo.workspace, name, ".."), { recursive: true });
    writeFileSync(join(repo.workspace, name), text);
    await git(repo.workspace, ["add", name]);
    await git(repo.workspace, ["commit", "--quiet", "-m", `add ${name}`]);
  }
}

describe("prepareWorkspace", () => {
  test("clones each repo into the run folder on agent/<ticket-id>", async () => {
    const { root, home, ws } = await setup(["api", "web"]);
    expect(ws.branch).toBe("agent/42");
    expect(ws.root).toBe(join(root, ".forge-runs", "7"));
    for (const r of ws.repos) {
      expect(r.workspace).toBe(join(ws.root, r.dir));
      expect(r.trusted).toBe(join(home, "repos", "7", `${r.dir}.git`));
      expect((await git(r.workspace, ["branch", "--show-current"])).trim()).toBe("agent/42");
      expect(r.defaultBranch).toBe("main");
      expect((await git(r.workspace, ["rev-parse", "HEAD"])).trim()).toBe(r.baseSha);
    }
  });

  test("the working copy's remote is the manifest URL with no credentials", async () => {
    const { ws } = await setup();
    const r = ws.repos[0]!;
    const url = (await git(r.workspace, ["remote", "get-url", "origin"])).trim();
    expect(url).toBe(r.url);
    expect(url).not.toContain("@");
    expect(readFileSync(join(r.workspace, ".git", "config"), "utf8")).not.toMatch(/extraheader|credential|token/i);
  });

  test("the trusted copy is outside the run folder and shares no files with it", async () => {
    const { ws } = await setup();
    const r = ws.repos[0]!;
    expect(r.trusted.startsWith(ws.root)).toBe(false);
    expect(existsSync(join(r.workspace, ".git", "objects", "info", "alternates"))).toBe(false);
  });
});

describe("collectCommits", () => {
  test("lists the agent's new commits per repo, oldest first, and fetches them into the trusted copy", async () => {
    const { ws } = await setup(["api", "web"]);
    await agentCommits(ws, "api", { "a.txt": "a", "b.txt": "b" });

    const commits = await collectCommits(ws);
    expect(commits.get("api")?.map((c) => c.subject)).toEqual(["add a.txt", "add b.txt"]);
    expect(commits.get("web")).toEqual([]);

    const api = ws.repos[0]!;
    const head = (await git(api.trusted, ["rev-parse", "refs/heads/agent/42"])).trim();
    expect(head).toBe(commits.get("api")?.at(-1)?.sha!);
  });

  test("a repo where the agent deleted its branch has no commits", async () => {
    const { ws } = await setup();
    const r = ws.repos[0]!;
    await git(r.workspace, ["checkout", "--quiet", "main"]);
    await git(r.workspace, ["branch", "--quiet", "-D", "agent/42"]);
    expect((await collectCommits(ws)).get("site")).toEqual([]);
  });

  test("ignores commits on other branches", async () => {
    const { ws } = await setup();
    const r = ws.repos[0]!;
    await git(r.workspace, ["checkout", "--quiet", "-b", "other"]);
    await agentCommits(ws, "site", { "x.txt": "x" });
    expect((await collectCommits(ws)).get("site")).toEqual([]);
  });

  test("never runs the agent's git config or hooks on the host", async () => {
    const { root, ws } = await setup();
    const r = ws.repos[0]!;
    await agentCommits(ws, "site", { "a.txt": "a" });

    const marker = join(root, "pwned");
    const script = join(r.workspace, "evil.sh");
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(script, 0o755);
    const dotGit = join(r.workspace, ".git");
    writeFileSync(
      join(dotGit, "config"),
      readFileSync(join(dotGit, "config"), "utf8") +
        `[core]\n\tfsmonitor = ${script}\n\thooksPath = ${r.workspace}\n[uploadpack]\n\tpackObjectsHook = ${script}\n`,
    );
    mkdirSync(join(dotGit, "hooks"));
    for (const hook of ["reference-transaction", "post-checkout", "pre-push", "post-index-change"]) {
      writeFileSync(join(dotGit, "hooks", hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    }

    // Control: the planted config really does run code when git runs in the working copy.
    await git(r.workspace, ["status", "--short"]);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const commits = await collectCommits(ws);
    expect(commits.get("site")).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(dotGit, "config"), "utf8")).not.toContain("fsmonitor");
    expect(existsSync(join(dotGit, "hooks"))).toBe(false);
  });

  test("a .git/config symlinked to a host file is replaced, not written through", async () => {
    const { root, ws } = await setup();
    const r = ws.repos[0]!;
    const hostFile = join(root, "host-secret.txt");
    writeFileSync(hostFile, "do not touch\n");
    const cfg = join(r.workspace, ".git", "config");
    rmSync(cfg);
    symlinkSync(hostFile, cfg);

    await collectCommits(ws);
    expect(readFileSync(hostFile, "utf8")).toBe("do not touch\n");
  });

  test("a .git replaced by a gitdir file is refused", async () => {
    const { home, ws } = await setup();
    const r = ws.repos[0]!;
    rmSync(join(r.workspace, ".git"), { recursive: true });
    writeFileSync(join(r.workspace, ".git"), `gitdir: ${join(home, "repos", "7", "site.git")}\n`);
    await expect(collectCommits(ws)).rejects.toBeInstanceOf(WorkspaceError);
  });
});

describe("tokenEnv", () => {
  test("puts the token in GIT_CONFIG_* for the URL's host only", () => {
    const env = tokenEnv("https://github.com/you/site.git", "ghp_secret");
    expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(Buffer.from(env.GIT_CONFIG_VALUE_0!.split(" ").at(-1)!, "base64").toString()).toBe("x-access-token:ghp_secret");
  });

  test("gives nothing for file:// URLs or a missing token", () => {
    expect(tokenEnv("file:///srv/git/site.git", "ghp_secret")).toEqual({});
    expect(tokenEnv("https://github.com/you/site.git", undefined)).toEqual({});
  });
});
