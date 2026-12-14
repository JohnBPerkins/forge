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

/** Only Forge's own settings: no ~/.gitconfig or /etc/gitconfig, whose aliases, hooks paths or credential helpers could change what commands do. */
function gitEnv(env: Record<string, string>): Record<string, string | undefined> {
  return { ...baseEnv(), GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env };
}

/** Run git in `cwd` and return stdout. Throws GitError on a non-zero exit. */
export async function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const full = [...FORGE_COMMIT_CONFIG, ...args];
  const proc = Bun.spawn(["git", ...full], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: gitEnv(env),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new GitError(args, code, stderr, stdout);
  return stdout;
}

export interface BoundedOptions {
  env?: Record<string, string>;
  /** Kill git after this long and report `timedOut`. */
  timeoutMs?: number;
  /** Keep at most this many bytes of stdout, then kill git and report `cut`. */
  maxBytes?: number;
  /** Written to git's stdin, which is otherwise closed (cat-file --batch takes its blob ids this way). */
  stdin?: string;
}

export interface BoundedResult {
  stdout: Uint8Array;
  stderr: string;
  /** The exit code, or null when Forge killed it. */
  code: number | null;
  timedOut: boolean;
  /** stdout reached maxBytes; what's kept is its start. */
  cut: boolean;
}

/**
 * Run git in `cwd` with a time limit and a cap on its output, for commands
 * whose cost depends on what's in a repo (grep, blame, reading a blob). Never
 * throws for a non-zero exit: the caller reads `code`.
 */
export async function gitBounded(cwd: string, args: string[], opts: BoundedOptions = {}): Promise<BoundedResult> {
  const proc = Bun.spawn(["git", ...FORGE_COMMIT_CONFIG, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin), env: gitEnv(opts.env ?? {}) });
  let timedOut = false;
  let cut = false;
  const timer = opts.timeoutMs === undefined ? null : setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, opts.timeoutMs);
  const max = opts.maxBytes ?? Number.POSITIVE_INFINITY;
  const out = proc.stdout.getReader();
  const err = proc.stderr.getReader();
  const chunks: Uint8Array[] = [];
  const errChunks: Uint8Array[] = [];
  let size = 0;
  const readOut = async () => {
    for (;;) {
      const { done, value } = await out.read();
      if (done) return;
      if (size + value.length > max) {
        chunks.push(value.subarray(0, max - size));
        size = max;
        cut = true;
        proc.kill("SIGKILL");
        return;
      }
      chunks.push(value);
      size += value.length;
    }
  };
  const readErr = async () => {
    for (;;) {
      const { done, value } = await err.read();
      if (done) return;
      errChunks.push(value);
    }
  };
  const reading = Promise.all([readOut(), readErr()]).catch(() => {});
  try {
    const exit = await proc.exited;
    const killed = timedOut || cut;
    // A killed git's children may still hold the pipes open: keep what's been read and stop.
    if (killed) await Promise.all([out.cancel(), err.cancel()]).catch(() => {});
    else await reading;
    return { stdout: Buffer.concat(chunks), stderr: Buffer.concat(errChunks).toString("utf8"), code: killed ? null : exit, timedOut, cut };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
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
