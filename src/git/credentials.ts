/**
 * Where Forge's GitHub tokens come from (config.yaml `token_source`).
 *
 * - `file`: one personal token in `secrets/github-token`, used for every repo.
 * - `github-app`: Forge signs in as a GitHub App. Its private key stays in
 *   `secrets/github-app.pem`, and each repo gets its own installation token,
 *   scoped to that repo alone and minted when needed. PRs then come from the
 *   App, so the owner can approve them, and a ruleset can require that
 *   approval without letting Forge bypass it.
 *
 * Tokens only ever reach git and the GitHub API on the host, never a sandbox.
 */
import { createSign } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../core/paths";

export interface Credentials {
  /** A token that can read and push `owner/repo` and open PRs on it. */
  token(repo: string): Promise<string>;
}

export class TokenError extends Error {
  override name = "TokenError";
}

/** Read a file in `secrets/`. It must be a regular file readable only by its owner, and that owner must be us. */
export function readSecret(home: string, name: string, what: string): string {
  const file = join(paths(home).secrets, name);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) throw new TokenError(`${file} not found; put ${what} there with mode 600`);
  if (!st.isFile()) throw new TokenError(`${file} must be a regular file`);
  if ((st.mode & 0o077) !== 0) throw new TokenError(`${file} must be mode 600 (it is ${(st.mode & 0o777).toString(8)})`);
  if (process.getuid !== undefined && st.uid !== process.getuid()) throw new TokenError(`${file} must be owned by the user running Forge`);
  const text = readFileSync(file, "utf8").trim();
  if (text === "") throw new TokenError(`${file} is empty`);
  return text;
}

/** The same token for every repo. */
export function staticCredentials(token: string): Credentials {
  return { token: async () => token };
}

/** A personal token from `secrets/github-token`, read at each use so a replaced one takes effect at once. */
export function fileCredentials(home: string): Credentials {
  const read = () => readSecret(home, "github-token", "a fine-grained GitHub token");
  read(); // missing or unsafe: say so at startup
  return { token: async () => read() };
}

export const APP_KEY_FILE = "github-app.pem";
export const CI_TOKEN_FILE = "ci-token";

/**
 * The credential for pushing a change to CI that the owner allowed (Phase 4
 * task 17): a fine-grained token in `secrets/ci-token` with Contents and
 * Workflows write on the project's repos, used for that push and nothing
 * else. The GitHub App keeps Workflows at No access, so GitHub refuses
 * workflow changes from every other push. Read only when needed, so a machine
 * without it works until a ticket needs it.
 */
export function ciCredentials(home: string): Credentials {
  return { token: async () => readSecret(home, CI_TOKEN_FILE, "a fine-grained GitHub token with Contents and Workflows write, for tickets you allow to change CI") };
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Mint again this long before a token expires (they last an hour). */
const REFRESH_MS = 5 * 60_000;

/** Installation tokens for a GitHub App, one per repo, cached until close to expiry. */
export class AppCredentials implements Credentials {
  private readonly cache = new Map<string, { token: string; expires: number }>();

  private key: string | null = null;

  constructor(
    private readonly appId: number,
    /** The key, or how to read it: read at each use, so a key replaced in Settings takes effect at once. */
    private readonly privateKey: string | (() => string),
    private readonly api = "https://api.github.com",
    private readonly fetchFn: Fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The App's own JWT (RS256), valid for 9 minutes, backdated a minute for clock drift. */
  jwt(): string {
    const at = Math.floor(this.now() / 1000);
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: at - 60, exp: at + 540, iss: String(this.appId) })}`;
    return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(this.currentKey()).toString("base64url")}`;
  }

  /** The key now; a new one drops the tokens minted with the old. */
  private currentKey(): string {
    const key = typeof this.privateKey === "string" ? this.privateKey : this.privateKey();
    if (this.key !== null && key !== this.key) this.cache.clear();
    this.key = key;
    return key;
  }

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> | null }> {
    const res = await this.fetchFn(`${this.api}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.jwt()}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "forge",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  }

  /**
   * A token for `repo` alone, with the installation's permissions except
   * Administration, which is read at most: making repos (Phase 4 task 9)
   * needs the App to hold Administration write, but nothing Forge does with
   * a repo's own token does.
   */
  async token(repo: string): Promise<string> {
    return this.mint(repo, "rw", (granted) => {
      if (granted.administration !== "write") return null;
      return { ...granted, administration: "read" };
    });
  }

  /**
   * A token that can only read `repo`'s contents, for pulling the control
   * repo (Phase 4 task 9). GitHub says what it granted; anything beyond
   * Contents read (and the Metadata read every token has) is refused.
   */
  async readToken(repo: string): Promise<string> {
    return this.mint(
      repo,
      "ro",
      () => ({ contents: "read" }),
      (got) => {
        const extra = Object.entries(got).filter(([k, v]) => !((k === "contents" || k === "metadata") && v === "read"));
        if (extra.length > 0 || got.contents !== "read") throw new TokenError(`GitHub granted more than Contents: read on ${repo} (${JSON.stringify(got)}); refusing to use it`);
      },
    );
  }

  /** Mint (or reuse) a token for one repo. `want` gives the permissions to ask for, or null for all the installation has. */
  private async mint(repo: string, kind: "rw" | "ro", want: (granted: Record<string, string>) => Record<string, string> | null, check?: (got: Record<string, string>) => void): Promise<string> {
    this.currentKey();
    const key = `${kind} ${repo}`;
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expires - REFRESH_MS > this.now()) return cached.token;
    const [, name] = repo.split("/");
    const inst = await this.call("GET", `/repos/${repo}/installation`);
    if (inst.status !== 200 || typeof inst.json?.id !== "number") {
      throw new TokenError(`the GitHub App isn't installed on ${repo} (HTTP ${inst.status}); install it on that repo in the App's settings`);
    }
    const permissions = want((inst.json.permissions ?? {}) as Record<string, string>);
    // Scoped to this one repo, whatever else the installation covers.
    const minted = await this.call("POST", `/app/installations/${inst.json.id}/access_tokens`, { repositories: [name], ...(permissions !== null && { permissions }) });
    const token = minted.json?.token;
    const expires = Date.parse(String(minted.json?.expires_at));
    if (minted.status !== 201 || typeof token !== "string" || Number.isNaN(expires)) {
      throw new TokenError(`minting a token for ${repo} failed: HTTP ${minted.status}${typeof minted.json?.message === "string" ? ` ${minted.json.message}` : ""}`);
    }
    check?.((minted.json?.permissions ?? {}) as Record<string, string>);
    this.cache.set(key, { token, expires });
    return token;
  }
}

/** A read-only token for `url`'s repo when the credentials can mint one (the App's), else undefined. */
export async function readOnlyToken(credentials: Credentials | undefined, url: string): Promise<string | undefined> {
  const repo = githubRepoOf(url);
  return repo !== null && credentials instanceof AppCredentials ? credentials.readToken(repo) : undefined;
}

/** The credentials config.yaml asks for. Throws TokenError when a secret file is missing or unsafe. */
export function loadCredentials(home: string, config: { token_source: "file" | "github-app"; github_app_id: number | null }): Credentials {
  if (config.token_source === "file") return fileCredentials(home);
  const read = () => readSecret(home, APP_KEY_FILE, "the GitHub App's private key");
  read(); // missing or unsafe: say so at startup
  return new AppCredentials(config.github_app_id!, read);
}

/** The token for cloning or pushing `url`: only github.com https URLs get one. */
export async function tokenForUrl(credentials: Credentials | undefined, url: string): Promise<string | undefined> {
  const repo = githubRepoOf(url);
  return repo === null || credentials === undefined ? undefined : credentials.token(repo);
}

/** `owner/repo` for a github.com https URL, else null (local or other hosts get no token). */
export function githubRepoOf(url: string): string | null {
  const u = URL.parse(url);
  if (u === null || u.protocol !== "https:" || u.hostname !== "github.com") return null;
  const m = /^\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(u.pathname);
  return m === null ? null : m[1]!;
}
