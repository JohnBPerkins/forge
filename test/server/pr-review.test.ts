import { describe, expect, test } from "bun:test";
import { FakeAgent } from "../../src/agents/fake";
import { runTicket } from "../../src/core/flow";
import { ticketPrs } from "../../src/core/prs";
import { getTicket } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { GitHubUserAuth } from "../../src/git/github-user";
import { FakeRunner } from "../../src/runner/fake";
import { adminHandler, OWNER_HEADER, WRITE_HEADER } from "../../src/server/admin";
import { makeToyForge, plantedAwsKey } from "../fixtures";

const OWNER = "owner@example.com";
const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] };

/** A Forge whose toy ticket has an open PR, served with a fake GitHub and a fake github.com for sign-in. */
async function forge(opts: { user?: boolean } = {}) {
  const s = await makeToyForge();
  const github = new FakeGitHubClient();
  await runTicket({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent: new FakeAgent({ script: 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "add hello"', result: SUCCESS }), github }, s.ticketId);
  const pr = ticketPrs(s.db, s.ticketId)[0]!;
  github.responses.set(`/repos/you/site/pulls/${pr.number}`, { head: { ref: `agent/${s.ticketId}` }, base: { ref: "main" } });
  const gh: Record<string, unknown> = {
    "/login/device/code": { device_code: "dev-secret-code", user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 },
    "/login/oauth/access_token": { access_token: "ghu_owner", expires_in: 28800, refresh_token: "ghr_owner", refresh_token_expires_in: 15897600 },
    "/user": { login: "owner-gh" },
  };
  const user = new GitHubUserAuth(s.home, "Iv23liClient", async (url) => Response.json(gh[new URL(url).pathname] ?? {}), "https://gh.test", "https://api.gh.test");
  const handle = adminHandler({ db: s.db, home: s.home, owners: [OWNER], sandboxes: 3, github, ...(opts.user !== false && { user }) });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await handle(
      new Request(`http://forge.example.ts.net${path}`, {
        method,
        headers: { [OWNER_HEADER]: OWNER, ...(method !== "GET" && { [WRITE_HEADER]: "1", "Content-Type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    const text = await r.text();
    return { status: r.status, body: JSON.parse(text) as Record<string, unknown>, text };
  };
  const signIn = async () => {
    await call("PUT", "/api/access/passphrase", { next: "correct horse battery" });
    await call("POST", "/api/access/sign-in", { passphrase: "correct horse battery" });
  };
  return { ...s, github, pr, call, signIn };
}

describe("signing in to GitHub as the owner", () => {
  test("needs signing in to Forge again, and the device code never leaves the server", async () => {
    const f = await forge();
    expect((await f.call("GET", "/api/github/user")).body).toEqual({ available: true, user: null });
    expect((await f.call("POST", "/api/github/user/start", {})).status).toBe(428);
    await f.signIn();
    const started = await f.call("POST", "/api/github/user/start", {});
    expect(started.body).toMatchObject({ user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", interval: 5 });
    expect(started.text).not.toContain("dev-secret-code");
    const polled = await f.call("POST", "/api/github/user/poll", {});
    expect(polled.body).toEqual({ status: "done", login: "owner-gh" });
    expect(polled.text).not.toContain("ghu_owner");
    expect((await f.call("GET", "/api/github/user")).body).toMatchObject({ user: { login: "owner-gh" } });
    expect((await f.call("POST", "/api/github/user/poll", {})).status).toBe(409);
    expect((await f.call("DELETE", "/api/github/user")).body).toEqual({ user: null });
  });

  test("without github_client_id there's nothing to sign in with", async () => {
    const f = await forge({ user: false });
    expect((await f.call("GET", "/api/github/user")).body).toEqual({ available: false, user: null });
    await f.signIn();
    const r = await f.call("POST", "/api/github/user/start", {});
    expect(r.status).toBe(409);
    expect(r.body.error).toContain("github_client_id");
  });
});

describe("merging and checking GitHub from the app", () => {
  test("GET /merge says why Merge is off; POST /merge merges as the owner once signed in", async () => {
    const f = await forge();
    const n = f.pr.number;
    f.github.responses.set(`/repos/you/site/pulls/${n}`, { state: "open", merged: false, mergeable: true, head: { sha: "abc123" } });
    f.github.responses.set(`/repos/you/site/pulls/${n}/reviews?per_page=100`, []);
    f.github.responses.set("/repos/you/site/commits/abc123/check-runs?per_page=100", { check_runs: [{ name: "test", status: "completed", conclusion: "success" }] });
    expect((await f.call("GET", `/api/tickets/${f.ticketId}/merge`)).body).toEqual({ ready: false, why: `#${n} isn't approved at its latest commit` });
    f.github.responses.set(`/repos/you/site/pulls/${n}/reviews?per_page=100`, [{ id: 1, state: "APPROVED", submitted_at: "2026-12-14T10:00:00Z", commit_id: "abc123", user: { login: "owner-gh" } }]);
    expect((await f.call("GET", `/api/tickets/${f.ticketId}/merge`)).body).toEqual({ ready: true, why: "approved, and every check passed" });
    const refused = await f.call("POST", `/api/tickets/${f.ticketId}/merge`, {});
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("Settings → Access");
    await f.signIn();
    await f.call("POST", "/api/github/user/start", {});
    await f.call("POST", "/api/github/user/poll", {});
    expect((await f.call("POST", `/api/tickets/${f.ticketId}/merge`, {})).status).toBe(200);
    expect(f.github.merged).toEqual([{ repo: "you/site", number: n, sha: "abc123" }]);
    expect(ticketPrs(f.db, f.ticketId)[0]!.state).toBe("merged");
  });

  test("POST /api/prs/refresh asks GitHub now, but not again within a few seconds", async () => {
    const f = await forge();
    f.github.states.set(`you/site#${f.pr.number}`, "merged");
    expect((await f.call("POST", "/api/prs/refresh", {})).body).toEqual({ changed: 1 });
    expect(ticketPrs(f.db, f.ticketId)[0]!.state).toBe("merged");
    // Open again, as if another PR changed: the second ask comes too soon to look.
    f.db.run("UPDATE prs SET state = 'open'");
    expect((await f.call("POST", "/api/prs/refresh", {})).body).toEqual({ changed: 0 });
    expect(ticketPrs(f.db, f.ticketId)[0]!.state).toBe("open");
  });
});

describe("POST /api/tickets/:id/review", () => {
  test("approve needs the owner's sign-in; once signed in it's submitted as them", async () => {
    const f = await forge();
    const refused = await f.call("POST", `/api/tickets/${f.ticketId}/review`, { action: "approve" });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("Settings → Access");
    await f.signIn();
    await f.call("POST", "/api/github/user/start", {});
    await f.call("POST", "/api/github/user/poll", {});
    const ok = await f.call("POST", `/api/tickets/${f.ticketId}/review`, { action: "approve", note: "Looks right." });
    expect(ok.status).toBe(200);
    expect(f.github.ownerReviews[0]).toMatchObject({ as: "owner", review: { event: "APPROVE", body: "Looks right." } });
    expect((await f.call("GET", `/api/tickets/${f.ticketId}`)).body.approved_at).not.toBeNull();
  });

  test("a send-back whose comments hold a secret is refused, since they go into the agent's prompt", async () => {
    const f = await forge();
    const r = await f.call("POST", `/api/tickets/${f.ticketId}/review`, { action: "send_back", note: "", comments: [{ repo: "you/site", path: "hello.txt", line: 1, side: "RIGHT", body: `use ${plantedAwsKey()}` }] });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain("secret");
    expect(getTicket(f.db, f.ticketId)!.state).toBe("done");
    expect(f.github.ownerReviews).toEqual([]);
  });

  test("send back queues it with the comments as the note", async () => {
    const f = await forge();
    const r = await f.call("POST", `/api/tickets/${f.ticketId}/review`, { action: "send_back", note: "Louder.", comments: [{ repo: "you/site", path: "hello.txt", line: 1, side: "RIGHT", body: "Shout it." }] });
    expect(r.status).toBe(200);
    expect(r.body.ticket).toMatchObject({ state: "queued", note: "Louder.\n\nComments on the pull request:\n- site/hello.txt, line 1: Shout it." });
  });

  test("draft comments are kept on the server between requests, and Send back sends them", async () => {
    const f = await forge();
    const added = await f.call("POST", `/api/tickets/${f.ticketId}/drafts`, { repo: "you/site", path: "hello.txt", line: 1, side: "RIGHT", body: "Shout it." });
    expect(added.status).toBe(201);
    const other = await f.call("POST", `/api/tickets/${f.ticketId}/drafts`, { repo: "you/site", path: "hello.txt", line: 1, side: "RIGHT", body: "Never mind." });
    await f.call("DELETE", `/api/tickets/${f.ticketId}/drafts/${(other.body.draft as { id: number }).id}`);
    // As a reload would: read them back.
    expect(((await f.call("GET", `/api/tickets/${f.ticketId}/drafts`)).body.drafts as { body: string }[]).map((d) => d.body)).toEqual(["Shout it."]);
    expect((await f.call("POST", `/api/tickets/${f.ticketId}/drafts`, { repo: "you/site", path: "hello.txt", line: 0, side: "RIGHT", body: "x" })).status).toBe(400);
    const r = await f.call("POST", `/api/tickets/${f.ticketId}/review`, { action: "send_back", note: "Louder." });
    expect(r.body.ticket).toMatchObject({ state: "queued", note: "Louder.\n\nComments on the pull request:\n- site/hello.txt, line 1: Shout it." });
    expect((await f.call("GET", `/api/tickets/${f.ticketId}/drafts`)).body.drafts).toEqual([]);
  });

  test("a draft holding a secret stops the send-back, and stays to be fixed", async () => {
    const f = await forge();
    await f.call("POST", `/api/tickets/${f.ticketId}/drafts`, { repo: "you/site", path: "hello.txt", line: 1, side: "RIGHT", body: `use ${plantedAwsKey()}` });
    const r = await f.call("POST", `/api/tickets/${f.ticketId}/review`, { action: "send_back", note: "" });
    expect(r.status).toBe(400);
    expect(f.github.ownerReviews).toEqual([]);
    expect((await f.call("GET", `/api/tickets/${f.ticketId}/drafts`)).body.drafts).toHaveLength(1);
  });
});
