/** Running git on the host. Only for repos Forge owns; never inside an agent's workspace. */

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly code: number,
    readonly stderr: string,
  ) {
    super(`git ${args.join(" ")} exited ${code}: ${stderr.trim()}`);
    this.name = "GitError";
  }
}

/** Identity and settings for commits Forge makes itself, independent of the user's git config. */
const FORGE_COMMIT_CONFIG = ["-c", "user.name=Forge", "-c", "user.email=forge@localhost", "-c", "commit.gpgsign=false"];

/** Run git in `cwd` and return stdout. Throws GitError on a non-zero exit. */
export async function git(cwd: string, args: string[]): Promise<string> {
  const full = [...FORGE_COMMIT_CONFIG, ...args];
  const proc = Bun.spawn(["git", ...full], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new GitError(args, code, stderr);
  return stdout;
}
