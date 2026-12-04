import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChecksOutcome } from "../../src/checks/index";
import { openState } from "../../src/core/db";
import { ticketEvents } from "../../src/core/events";
import { addTicket, transition } from "../../src/core/tickets";
import { git, GitError } from "../../src/git/git";
import { FakeGitHubClient, FetchGitHubClient, GitHubError } from "../../src/git/github";
import { prBody, publish } from "../../src/git/publish";
import { assertAgentBranch, pushBranch, PushRefusedError, readToken, TokenError } from "../../src/git/push";
import { collectCommits } from "../../src/git/workspace";
import { agentCommits, makeWorkspace } from "../fixtures";
import { tempDir } from "../helpers";

const passed: ChecksOutcome = {
  ok: true,
  results: [
    { name: "ci-guard", repo: "site", ok: true, summary: "no changes to .github/workflows/" },
    { name: "secret-scan", repo: "site", ok: true, summary: "no secrets found" },
    { name: "check", repo: "site", ok: true, summary: "passed", ms: 72_400 },
    { name: "accept", ok: true, summary: "passed", ms: 3_100 },
  ],
};
const result = { version: 1 as const, outcome: "success" as const, summary: "Added an RSS feed at /feed.xml.", proposed_tickets: [], notes: "Didn't add icons." };

/** A workspace whose agent committed to "site", collected, with the origin's path. */
async function worked() {
  const w = await makeWorkspace();
  await agentCommits(w.ws, "site", { "feed.ts": "export {}\n" });
  const commits = await collectCommits(w.ws);
  const repo = w.ws.repos[0]!;
  const bare = new URL(repo.url).pathname;
  return { ...w, commits, repo, bare };
}

describe("assertAgentBranch", () => {
  test.each(["agent/42", "refs/heads/agent/7"])("accepts %s", (b) => {
    expect(assertAgentBranch(b)).toBe(`refs/heads/${b.replace("refs/heads/", "")}`);
  });

  test.each(["main", "refs/heads/main", "agent/", "agent/abc", "agent/42/x", "agent/../main", "agent/042", "refs/tags/agent/1", "feature/agent/1", "agent/1:main"])(
    "refuses %s",
    (b) => {
      expect(() => assertAgentBranch(b)).toThrow(PushRefusedError);
    },
  );
});

describe("pushBranch", () => {
  test("pushes agent/<ticket-id> from the trusted copy to the remote", async () => {
    const { ws, repo, bare, commits } = await worked();
    await pushBranch(repo, ws.branch, undefined);
    expect((await git(bare, ["rev-parse", "refs/heads/agent/42"])).trim()).toBe(commits.get("site")!.at(-1)!.sha);
  });

  test("refuses to push main, and main on the remote is unchanged", async () => {
    const { repo, bare } = await worked();
    const before = (await git(bare, ["rev-parse", "main"])).trim();
    await git(repo.trusted, ["update-ref", "refs/heads/main", "refs/heads/agent/42"]);
    await expect(pushBranch(repo, "main", undefined)).rejects.toBeInstanceOf(PushRefusedError);
    expect((await git(bare, ["rev-parse", "main"])).trim()).toBe(before);
  });

  test("a rerun overwrites the agent branch it pushed before", async () => {
    const { ws, repo, bare } = await worked();
    await pushBranch(repo, ws.branch, undefined);
    await git(repo.trusted, ["update-ref", "refs/heads/agent/42", repo.baseSha]);
    await pushBranch(repo, ws.branch, undefined);
    expect((await git(bare, ["rev-parse", "refs/heads/agent/42"])).trim()).toBe(repo.baseSha);
  });

  test("a push the remote rejects is an error", async () => {
    const { ws, repo } = await worked();
    repo.url = `file://${join(tempDir(), "missing.git")}`;
    await expect(pushBranch(repo, ws.branch, undefined)).rejects.toBeInstanceOf(GitError);
  });
});

describe("readToken", () => {
  function home(): string {
    const h = join(tempDir(), ".forge");
    mkdirSync(join(h, "secrets"), { recursive: true });
    return h;
  }

  test("reads a mode-600 token", () => {
    const h = home();
    writeFileSync(join(h, "secrets", "github-token"), "github_pat_x\n", { mode: 0o600 });
    expect(readToken(h)).toBe("github_pat_x");
  });

  test("refuses a token others can read", () => {
    const h = home();
    const f = join(h, "secrets", "github-token");
    writeFileSync(f, "github_pat_x\n");
    chmodSync(f, 0o644);
    expect(() => readToken(h)).toThrow("must be mode 600");
  });

  test("refuses a missing, empty or symlinked token", () => {
    const h = home();
    expect(() => readToken(h)).toThrow(TokenError);
    const f = join(h, "secrets", "github-token");
    writeFileSync(f, "\n", { mode: 0o600 });
    expect(() => readToken(h)).toThrow("is empty");

    const h2 = home();
    const target = join(tempDir(), "t");
    writeFileSync(target, "x", { mode: 0o600 });
    symlinkSync(target, join(h2, "secrets", "github-token"));
    expect(() => readToken(h2)).toThrow("regular file");
  });
});

describe("publish", () => {
  async function ready() {
    const w = await worked();
    const db = openState(w.home);
    const ticket = addTicket(db, { project: "site", title: "Add an RSS feed" });
    transition(db, ticket.id, "running");
    db.run("INSERT INTO runs (id, ticket_id, stage, state, started_at) VALUES (7, ?, 'implement', 'running', 'x')", [ticket.id]);
    return { ...w, db, ticket };
  }

  test("pushes, then sends the PR request with the expected body, and logs both", async () => {
    const { db, ticket, ws, commits, bare } = await ready();
    const github = new FakeGitHubClient();

    const out = await publish({ db, ticket, ws, commits, result, checks: passed, spendUsd: 1.234, token: undefined, github });

    expect(out).toEqual([{ repo: "you/site", pr: { number: 1, url: "https://github.com/you/site/pull/1" } }]);
    expect((await git(bare, ["branch", "--list", "agent/42"])).trim()).toBe("agent/42");
    const req = github.requests[0]!;
    expect(req).toMatchObject({ repo: "you/site", head: "agent/42", base: "main", title: "Add an RSS feed" });
    expect(req.body).toBe(
      prBody({ ticket, ws, result, checks: passed, spendUsd: 1.234, commits: commits.get("site")!, others: [] }),
    );
    expect(req.body).toStartWith("Added an RSS feed at /feed.xml.");
    expect(req.body).toContain("## Notes from the agent\n\nDidn't add icons.");
    expect(req.body).toContain("- ✅ **secret-scan** (site): no secrets found");
    expect(req.body).toContain("- ✅ **check** (site): passed · 1 min 12 s");
    expect(req.body).toContain("- ✅ **accept**: passed · 3.1 s");
    expect(req.body).toContain("add feed.ts");
    expect(req.body).not.toContain("Needs your review");
    expect(req.body).toContain("spend $1.23");
    expect(ticketEvents(db, ticket.id).map((e) => e.kind).slice(-2)).toEqual(["push", "pr"]);
  });

  test("refuses to publish when a check failed, and pushes nothing", async () => {
    const { db, ticket, ws, commits, bare } = await ready();
    const github = new FakeGitHubClient();
    const failed: ChecksOutcome = { ok: false, results: [{ name: "secret-scan", ok: false, summary: "1 possible secret" }] };
    await expect(publish({ db, ticket, ws, commits, result, checks: failed, spendUsd: null, token: undefined, github })).rejects.toThrow(
      "not every check passed",
    );
    expect((await git(bare, ["branch", "--list", "agent/42"])).trim()).toBe("");
    expect(github.requests).toEqual([]);
  });

  test("only repos with commits get a PR, and each names the others", async () => {
    const w = await makeWorkspace(["api", "web", "docs"]);
    await agentCommits(w.ws, "api", { "a.ts": "a" });
    await agentCommits(w.ws, "web", { "w.ts": "w" });
    const commits = await collectCommits(w.ws);
    const db = openState(w.home);
    const ticket = addTicket(db, { project: "p", title: "Cross-repo" });
    db.run("INSERT INTO runs (id, ticket_id, stage, state, started_at) VALUES (7, ?, 'implement', 'running', 'x')", [ticket.id]);
    const github = new FakeGitHubClient();

    await publish({ db, ticket, ws: w.ws, commits, result, checks: passed, spendUsd: null, token: undefined, github });
    expect(github.requests.map((r) => r.repo)).toEqual(["you/api", "you/web"]);
    expect(github.requests[0]?.body).toContain("also changes `you/web` on `agent/42`");
    expect(github.requests[0]?.body).toContain("spend not recorded");
  });
});

describe("FetchGitHubClient", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => server?.stop(true));

  function serve(handler: (req: Request, body: unknown) => Response) {
    const seen: { method: string; path: string; auth: string | null; version: string | null; body: unknown }[] = [];
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = req.method === "POST" ? await req.json() : null;
        const u = new URL(req.url);
        seen.push({ method: req.method, path: u.pathname + u.search, auth: req.headers.get("authorization"), version: req.headers.get("x-github-api-version"), body });
        return handler(req, body);
      },
    });
    return { seen, api: `http://localhost:${server.port}` };
  }

  const input = { repo: "you/site", head: "agent/42", base: "main", title: "T", body: "B" };

  test("POSTs to the pulls endpoint with the token and returns the PR", async () => {
    const { seen, api } = serve(() => Response.json({ number: 12, html_url: "https://github.com/you/site/pull/12" }, { status: 201 }));
    const pr = await new FetchGitHubClient("tok", api).createPullRequest(input);
    expect(pr).toEqual({ number: 12, url: "https://github.com/you/site/pull/12" });
    expect(seen[0]).toEqual({
      method: "POST",
      path: "/repos/you/site/pulls",
      auth: "Bearer tok",
      version: "2022-11-28",
      body: { title: "T", head: "agent/42", base: "main", body: "B" },
    });
  });

  test("returns the open PR when one already exists for the branch", async () => {
    const { seen, api } = serve((req) =>
      req.method === "POST"
        ? Response.json({ message: "Validation Failed" }, { status: 422 })
        : Response.json([{ number: 3, html_url: "https://github.com/you/site/pull/3" }]),
    );
    expect(await new FetchGitHubClient("tok", api).createPullRequest(input)).toEqual({ number: 3, url: "https://github.com/you/site/pull/3" });
    expect(seen[1]?.path).toBe("/repos/you/site/pulls?head=you%3Aagent%2F42&base=main&state=open");
  });

  test("other failures throw with GitHub's message", async () => {
    const { api } = serve(() => Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 }));
    await expect(new FetchGitHubClient("tok", api).createPullRequest(input)).rejects.toThrow(
      new GitHubError("opening a PR on you/site failed: HTTP 403 Resource not accessible by personal access token"),
    );
  });
});

test("a PR touching always_needs_you paths says so first", async () => {
  const w = await makeWorkspace();
  await agentCommits(w.ws, "site", { "auth/x.ts": "x" });
  const commits = await collectCommits(w.ws);
  const checks: ChecksOutcome = {
    ok: true,
    results: [...passed.results, { name: "paths", repo: "site", ok: true, summary: "needs your review: touches auth/x.ts", needsReview: ["auth/x.ts"] }],
  };
  const ticket = { id: 42, project: "site", title: "t", body: "", accept: null, state: "running" as const, reason: null, note: null, priority: 0, created_at: "", updated_at: "" };
  const body = prBody({ ticket, ws: w.ws, result, checks, spendUsd: null, commits: commits.get("site")!, others: [] });
  expect(body).toStartWith("> [!IMPORTANT]\n> **Needs your review.**");
  expect(body).toContain("`site/auth/x.ts`");
});
