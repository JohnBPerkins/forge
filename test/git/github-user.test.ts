import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../../src/core/paths";
import { GitHubUserAuth, GitHubUserError, USER_TOKEN_FILE } from "../../src/git/github-user";
import { tempDir } from "../helpers";

/** A fake github.com: answers by path, and records each call's URL. */
function fakeGitHub(answers: Record<string, unknown[]>) {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url}`);
    const path = new URL(url).pathname;
    const queue = answers[path];
    if (queue === undefined || queue.length === 0) return new Response("{}", { status: 404 });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return Response.json(next, { status: path === "/user" && next === null ? 401 : 200 });
  };
  return { calls, fetchImpl };
}

function auth(answers: Record<string, unknown[]>) {
  const home = tempDir();
  mkdirSync(paths(home).secrets, { recursive: true });
  const gh = fakeGitHub(answers);
  return { home, ...gh, user: new GitHubUserAuth(home, "Iv23liClient", gh.fetchImpl, "https://gh.test", "https://api.gh.test") };
}

const NOW = new Date("2026-12-06T12:00:00Z");
const TOKENS = { access_token: "ghu_one", expires_in: 28800, refresh_token: "ghr_one", refresh_token_expires_in: 15897600, token_type: "bearer", scope: "" };

describe("GitHubUserAuth", () => {
  test("device flow: a code, pending polls, then a saved token readable only by Forge", async () => {
    const { user, home, calls } = auth({
      "/login/device/code": [{ device_code: "dev123", user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 }],
      "/login/oauth/access_token": [{ error: "authorization_pending" }, { error: "slow_down", interval: 10 }, TOKENS],
      "/user": [{ login: "owner" }],
    });
    const code = await user.start(NOW);
    expect(code).toEqual({ device_code: "dev123", user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", interval: 5, expires_at: "2026-12-06T12:15:00.000Z" });
    expect(calls[0]).toBe("POST https://gh.test/login/device/code?client_id=Iv23liClient");
    expect(await user.poll("dev123", 5, NOW)).toEqual({ status: "pending", interval: 5 });
    expect(await user.poll("dev123", 5, NOW)).toEqual({ status: "pending", interval: 10 });
    expect(await user.poll("dev123", 10, NOW)).toEqual({ status: "done", login: "owner" });
    // No client secret anywhere: the device flow doesn't take one.
    expect(calls.some((c) => c.includes("secret"))).toBe(false);
    const file = join(paths(home).secrets, USER_TOKEN_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ login: "owner", expires_at: "2026-12-06T20:00:00.000Z" });
    expect(user.status()).toEqual({ login: "owner", until: new Date(NOW.getTime() + 15897600_000).toISOString() });
    expect(await user.token(NOW)).toBe("ghu_one");
  });

  test("a cancelled or expired code, and a disabled device flow", async () => {
    let { user } = auth({ "/login/oauth/access_token": [{ error: "access_denied" }] });
    expect((await user.poll("d", 5)).status).toBe("denied");
    ({ user } = auth({ "/login/oauth/access_token": [{ error: "expired_token" }] }));
    expect((await user.poll("d", 5)).status).toBe("expired");
    ({ user } = auth({ "/login/device/code": [{ error: "device_flow_disabled" }] }));
    await expect(user.start()).rejects.toThrow("Enable Device Flow");
    await expect(user.start()).rejects.toBeInstanceOf(GitHubUserError);
  });

  test("an access token near its end is refreshed; a refused refresh signs out", async () => {
    const { user, calls } = auth({
      "/login/oauth/access_token": [TOKENS, { ...TOKENS, access_token: "ghu_two", refresh_token: "ghr_two" }, { error: "bad_refresh_token" }],
      "/user": [{ login: "owner" }],
    });
    await user.poll("d", 5, NOW);
    const later = new Date(NOW.getTime() + 8 * 3600_000 - 60_000);
    expect(await user.token(later)).toBe("ghu_two");
    expect(calls.at(-1)).toContain("grant_type=refresh_token&refresh_token=ghr_one");
    expect(await user.token(new Date(later.getTime() + 8 * 3600_000))).toBeNull();
    expect(user.status()).toBeNull();
  });

  test("nobody signed in, or a refresh token past its end, gives no token", async () => {
    const { user } = auth({ "/login/oauth/access_token": [TOKENS], "/user": [{ login: "owner" }] });
    expect(await user.token(NOW)).toBeNull();
    await user.poll("d", 5, NOW);
    expect(await user.token(new Date(NOW.getTime() + 200 * 86400_000))).toBeNull();
    user.signOut();
    expect(user.status()).toBeNull();
  });
});
