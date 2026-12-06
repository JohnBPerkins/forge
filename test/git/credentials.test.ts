import { afterEach, describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AppCredentials, githubRepoOf, loadCredentials, readOnlyToken, readSecret, staticCredentials, TokenError, tokenForUrl } from "../../src/git/credentials";
import { FetchGitHubClient, GitHubError } from "../../src/git/github";
import { tempDir } from "../helpers";

function home(): string {
  const h = join(tempDir(), ".forge");
  mkdirSync(join(h, "secrets"), { recursive: true });
  return h;
}

describe("readSecret", () => {
  test("reads a mode-600 file", () => {
    const h = home();
    writeFileSync(join(h, "secrets", "github-token"), "github_pat_x\n", { mode: 0o600 });
    expect(readSecret(h, "github-token", "a token")).toBe("github_pat_x");
  });

  test("refuses a file others can read", () => {
    const h = home();
    const f = join(h, "secrets", "github-token");
    writeFileSync(f, "github_pat_x\n");
    chmodSync(f, 0o644);
    expect(() => readSecret(h, "github-token", "a token")).toThrow("must be mode 600");
  });

  test("refuses a missing, empty or symlinked file", () => {
    const h = home();
    expect(() => readSecret(h, "github-token", "a token")).toThrow(TokenError);
    writeFileSync(join(h, "secrets", "github-token"), "\n", { mode: 0o600 });
    expect(() => readSecret(h, "github-token", "a token")).toThrow("is empty");

    const h2 = home();
    const target = join(tempDir(), "t");
    writeFileSync(target, "x", { mode: 0o600 });
    symlinkSync(target, join(h2, "secrets", "github-token"));
    expect(() => readSecret(h2, "github-token", "a token")).toThrow("regular file");
  });
});

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

/**
 * A fake GitHub for the App endpoints. Repos listed in `installed` have
 * installation 7, with `permissions`; a minted token gets what was asked for
 * (or all of them), unless `grants` says otherwise.
 */
function fakeGitHub(installed = ["you/site"], permissions: Record<string, string> = {}, grants?: Record<string, string>) {
  const calls: { method: string; path: string; auth: string; body: unknown }[] = [];
  let n = 0;
  const fetchFn = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method: String(init.method), path, auth: new Headers(init.headers).get("authorization") ?? "", body });
    const m = /^\/repos\/(.+)\/installation$/.exec(path);
    if (m !== null) return Response.json(installed.includes(m[1]!) ? { id: 7, permissions } : { message: "Not Found" }, { status: installed.includes(m[1]!) ? 200 : 404 });
    if (path === "/app/installations/7/access_tokens") {
      n += 1;
      const got = grants ?? { ...((body as { permissions?: Record<string, string> }).permissions ?? permissions), metadata: "read" };
      return Response.json({ token: `ghs_${n}`, expires_at: new Date(clock + 60 * 60_000).toISOString(), permissions: got }, { status: 201 });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { calls, fetchFn };
}
let clock = Date.parse("2026-12-04T12:00:00Z");

describe("AppCredentials", () => {
  test("signs a short-lived RS256 JWT with the App's key", () => {
    const app = new AppCredentials(123, PEM, "https://api.example", undefined, () => clock);
    const [h, p, sig] = app.jwt().split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(claims.iss).toBe("123");
    expect(claims.exp - claims.iat).toBe(600);
    expect(claims.iat).toBeLessThan(clock / 1000);
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
  });

  test("mints a token scoped to the one repo, and reuses it until close to expiry", async () => {
    const gh = fakeGitHub();
    const app = new AppCredentials(123, PEM, "https://api.example", gh.fetchFn, () => clock);
    expect(await app.token("you/site")).toBe("ghs_1");
    expect(gh.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /repos/you/site/installation", "POST /app/installations/7/access_tokens"]);
    expect(gh.calls[1]!.body).toEqual({ repositories: ["site"] });
    expect(gh.calls.every((c) => c.auth.startsWith("Bearer ey"))).toBe(true);

    expect(await app.token("you/site")).toBe("ghs_1");
    expect(gh.calls).toHaveLength(2);
    clock += 56 * 60_000;
    expect(await app.token("you/site")).toBe("ghs_2");
  });

  test("a repo's token never carries Administration write, even when the App has it (Phase 4 task 9)", async () => {
    const gh = fakeGitHub(["you/site"], { contents: "write", pull_requests: "write", administration: "write", metadata: "read" });
    const app = new AppCredentials(123, PEM, "https://api.example", gh.fetchFn, () => clock);
    await app.token("you/site");
    expect(gh.calls[1]!.body).toEqual({ repositories: ["site"], permissions: { contents: "write", pull_requests: "write", administration: "read", metadata: "read" } });
  });

  test("the control pull's token is Contents read only, and one granted more is refused", async () => {
    const gh = fakeGitHub(["you/forge-control"], { contents: "write", administration: "write", metadata: "read" });
    const app = new AppCredentials(123, PEM, "https://api.example", gh.fetchFn, () => clock);
    expect(await readOnlyToken(app, "https://github.com/you/forge-control.git")).toBe("ghs_1");
    expect(gh.calls[1]!.body).toEqual({ repositories: ["forge-control"], permissions: { contents: "read" } });
    // Separate from the repo's read-write token.
    expect(await app.token("you/forge-control")).toBe("ghs_2");

    const greedy = new AppCredentials(123, PEM, "https://api.example", fakeGitHub(["you/forge-control"], {}, { contents: "write", metadata: "read" }).fetchFn, () => clock);
    await expect(greedy.readToken("you/forge-control")).rejects.toThrow("more than Contents: read");
    // A personal token can't be narrowed, so it isn't offered for the pull.
    expect(await readOnlyToken(staticCredentials("github_pat_x"), "https://github.com/you/forge-control.git")).toBeUndefined();
  });

  test("says when the App isn't installed on a repo", async () => {
    const app = new AppCredentials(123, PEM, "https://api.example", fakeGitHub([]).fetchFn, () => clock);
    await expect(app.token("you/site")).rejects.toThrow("the GitHub App isn't installed on you/site (HTTP 404)");
  });
});

describe("loadCredentials", () => {
  test("file reads secrets/github-token; github-app reads secrets/github-app.pem", async () => {
    const h = home();
    writeFileSync(join(h, "secrets", "github-token"), "github_pat_x\n", { mode: 0o600 });
    expect(await loadCredentials(h, { token_source: "file", github_app_id: null }).token("you/site")).toBe("github_pat_x");
    expect(() => loadCredentials(h, { token_source: "github-app", github_app_id: 123 })).toThrow("github-app.pem not found");
    writeFileSync(join(h, "secrets", "github-app.pem"), PEM, { mode: 0o600 });
    expect(loadCredentials(h, { token_source: "github-app", github_app_id: 123 })).toBeInstanceOf(AppCredentials);
  });
});

describe("tokens only go to github.com", () => {
  test("githubRepoOf", () => {
    expect(githubRepoOf("https://github.com/you/site.git")).toBe("you/site");
    expect(githubRepoOf("https://github.com/you/site")).toBe("you/site");
    expect(githubRepoOf("https://gitlab.com/you/site.git")).toBeNull();
    expect(githubRepoOf("http://github.com/you/site.git")).toBeNull();
    expect(githubRepoOf("file:///srv/git/site.git")).toBeNull();
  });

  test("tokenForUrl", async () => {
    const creds = staticCredentials("t");
    expect(await tokenForUrl(creds, "https://github.com/you/site.git")).toBe("t");
    expect(await tokenForUrl(creds, "file:///srv/git/site.git")).toBeUndefined();
    expect(await tokenForUrl(undefined, "https://github.com/you/site.git")).toBeUndefined();
  });
});

describe("FetchGitHubClient", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => server?.stop(true));

  test("uses each repo's own token", async () => {
    const seen: string[] = [];
    server = Bun.serve({
      port: 0,
      fetch: (req) => {
        seen.push(`${new URL(req.url).pathname} ${req.headers.get("authorization")}`);
        return Response.json({ default_branch: "main" });
      },
    });
    const gh = new FetchGitHubClient({ token: async (repo) => `t-${repo}` }, `http://127.0.0.1:${server.port}`);
    await gh.getJson("/repos/you/site");
    await gh.getJson("/repos/you/api/rules/branches/main");
    expect(seen).toEqual(["/repos/you/site Bearer t-you/site", "/repos/you/api/rules/branches/main Bearer t-you/api"]);
    await expect(gh.getJson("/user")).rejects.toThrow(GitHubError);
  });
});
