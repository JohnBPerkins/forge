/**
 * The owner's own GitHub sign-in (Phase 4 task 6), so an approval given in
 * Forge is submitted as the owner and counts toward the repo's ruleset. A PR
 * that Forge's App opened can't be approved by the App itself.
 *
 * It's a user access token for the GitHub App, from GitHub's device flow: no
 * client secret and no callback URL, which suits a server reached only over
 * the tailnet. The token can do only what both the App and the owner can, on
 * repos the App is installed on. It lives in `secrets/github-user.json`
 * (mode 600, never mounted), lasts eight hours, and is refreshed with its
 * refresh token (six months) as it's needed. Forge uses it only to submit
 * the owner's reviews.
 */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../core/paths";

export const USER_TOKEN_FILE = "github-user.json";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

interface Stored {
  access_token: string;
  /** When the access token runs out, or null for one that doesn't. */
  expires_at: string | null;
  refresh_token: string | null;
  refresh_expires_at: string | null;
  login: string;
}

export interface DeviceCode {
  device_code: string;
  /** What the owner types at the verification page, e.g. WDJB-MJHT. */
  user_code: string;
  verification_uri: string;
  /** Seconds between polls. */
  interval: number;
  expires_at: string;
}

export type PollResult =
  | { status: "pending"; interval: number }
  | { status: "done"; login: string }
  | { status: "denied" | "expired"; message: string };

export class GitHubUserError extends Error {
  override name = "GitHubUserError";
}

/** Refresh this long before the access token runs out. */
const MARGIN_MS = 5 * 60_000;

export class GitHubUserAuth {
  constructor(
    private readonly home: string,
    private readonly clientId: string,
    private readonly fetchImpl: Fetch = (u, i) => fetch(u, i),
    private readonly web = "https://github.com",
    private readonly api = "https://api.github.com",
  ) {}

  private get file(): string {
    return join(paths(this.home).secrets, USER_TOKEN_FILE);
  }

  private read(): Stored | null {
    if (!existsSync(this.file)) return null;
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as Stored;
    } catch {
      return null;
    }
  }

  private write(s: Stored): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  private async post(path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(`${this.web}${path}?${new URLSearchParams(params)}`, { method: "POST", headers: { Accept: "application/json", "User-Agent": "forge" } });
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (json === null) throw new GitHubUserError(`GitHub answered ${path} with HTTP ${res.status} and no JSON`);
    return json;
  }

  /** Who's signed in, and until when the sign-in lasts without the owner doing it again; null if nobody. */
  status(): { login: string; until: string | null } | null {
    const s = this.read();
    return s === null ? null : { login: s.login, until: s.refresh_expires_at ?? s.expires_at };
  }

  /** Start signing in: the code the owner enters at GitHub. */
  async start(now: Date = new Date()): Promise<DeviceCode> {
    const j = await this.post("/login/device/code", { client_id: this.clientId });
    if (typeof j.device_code !== "string" || typeof j.user_code !== "string") {
      throw new GitHubUserError(j.error === "device_flow_disabled" ? "the GitHub App doesn't allow device sign-in yet: turn on Enable Device Flow in its settings" : `GitHub refused to start a sign-in: ${String(j.error_description ?? j.error ?? "no reason given")}`);
    }
    const expiresIn = typeof j.expires_in === "number" ? j.expires_in : 900;
    return {
      device_code: j.device_code,
      user_code: j.user_code,
      verification_uri: typeof j.verification_uri === "string" ? j.verification_uri : `${this.web}/login/device`,
      interval: typeof j.interval === "number" ? j.interval : 5,
      expires_at: new Date(now.getTime() + expiresIn * 1000).toISOString(),
    };
  }

  /** Ask once whether the owner has entered the code; on success the token is saved. Callers wait `interval` between polls. */
  async poll(deviceCode: string, interval: number, now: Date = new Date()): Promise<PollResult> {
    const j = await this.post("/login/oauth/access_token", { client_id: this.clientId, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
    if (j.error === "authorization_pending") return { status: "pending", interval };
    if (j.error === "slow_down") return { status: "pending", interval: typeof j.interval === "number" ? j.interval : interval + 5 };
    if (j.error === "access_denied") return { status: "denied", message: "you cancelled the sign-in at GitHub" };
    if (j.error === "expired_token" || j.error === "token_expired") return { status: "expired", message: "the code ran out; start again" };
    if (typeof j.access_token !== "string") throw new GitHubUserError(`GitHub refused the sign-in: ${String(j.error_description ?? j.error ?? "no reason given")}`);
    const login = await this.whoAmI(j.access_token);
    this.write(stored(j, login, now));
    return { status: "done", login };
  }

  private async whoAmI(token: string): Promise<string> {
    const res = await this.fetchImpl(`${this.api}/user`, { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "forge" } });
    const j = (await res.json().catch(() => null)) as { login?: unknown } | null;
    if (res.status !== 200 || typeof j?.login !== "string") throw new GitHubUserError(`GitHub didn't say who signed in (HTTP ${res.status})`);
    return j.login;
  }

  /** A current access token, refreshed when it's about to run out; null when the owner isn't signed in or must sign in again. */
  async token(now: Date = new Date()): Promise<string | null> {
    const s = this.read();
    if (s === null) return null;
    if (s.expires_at === null || Date.parse(s.expires_at) - MARGIN_MS > now.getTime()) return s.access_token;
    if (s.refresh_token === null || (s.refresh_expires_at !== null && Date.parse(s.refresh_expires_at) <= now.getTime())) return null;
    const j = await this.post("/login/oauth/access_token", { client_id: this.clientId, grant_type: "refresh_token", refresh_token: s.refresh_token });
    if (typeof j.access_token !== "string") {
      // A refresh token works once; a refused one means signing in again.
      if (j.error === "bad_refresh_token") this.signOut();
      return null;
    }
    this.write(stored(j, s.login, now));
    return j.access_token;
  }

  signOut(): void {
    rmSync(this.file, { force: true });
  }
}

function stored(j: Record<string, unknown>, login: string, now: Date): Stored {
  const at = (secs: unknown) => (typeof secs === "number" ? new Date(now.getTime() + secs * 1000).toISOString() : null);
  return {
    access_token: j.access_token as string,
    expires_at: at(j.expires_in),
    refresh_token: typeof j.refresh_token === "string" ? j.refresh_token : null,
    refresh_expires_at: at(j.refresh_token_expires_in),
    login,
  };
}
