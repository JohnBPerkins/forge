/** Running git on the host. Only for repos Forge owns; never inside an agent's workspace. */

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly code: number,
    readonly stderr: string,
    /** What it printed before failing; merge-tree reports conflicts here. */
    readonly stdout = "",
  ) {
    super(`git ${args.join(" ")} exited ${code}: ${stderr.trim()}`);
    this.name = "GitError";
  }
}

/**
 * Settings for every git command Forge runs, independent of the user's git config:
 * its own commit identity, no signing, and no automatic background maintenance,
 * which git otherwise starts as a detached process after commits and fetches and
 * which could still be changing a repo after Forge has moved on.
 */
const FORGE_COMMIT_CONFIG = [
  "-c", "user.name=Forge",
  "-c", "user.email=forge@localhost",
  "-c", "commit.gpgsign=false",
  "-c", "maintenance.auto=false",
  "-c", "gc.auto=0",
];

/** Forge's environment without inherited GIT_* variables (e.g. GIT_DIR when run from a hook). */
function baseEnv(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
}

/** Run git in `cwd` and return stdout. Throws GitError on a non-zero exit. */
export async function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const full = [...FORGE_COMMIT_CONFIG, ...args];
  const proc = Bun.spawn(["git", ...full], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    // Only Forge's own settings: no ~/.gitconfig or /etc/gitconfig, whose aliases,
    // hooks paths or credential helpers could change what these commands do.
    env: { ...baseEnv(), GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new GitError(args, code, stderr, stdout);
  return stdout;
}

/**
 * Environment that gives one git process a GitHub token for `url`'s host,
 * through GIT_CONFIG_* so the token is never in argv or in any config file.
 * Returns no variables for non-https URLs.
 */
export function tokenEnv(url: string, token: string | undefined): Record<string, string> {
  const u = URL.parse(url);
  if (token === undefined || u === null || u.protocol !== "https:") return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.https://${u.host}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}
