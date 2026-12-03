/**
 * Pushing an agent's branch. Only Forge pushes, only from its trusted copy,
 * and only to `agent/<ticket-id>` (AGENTS.md rules 1 and 3).
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../core/paths";
import { git, tokenEnv } from "./git";
import type { WorkspaceRepo } from "./workspace";

export class PushRefusedError extends Error {
  override name = "PushRefusedError";
}

const AGENT_REF = /^(?:refs\/heads\/)?(agent\/[1-9][0-9]*)$/;

/** The full ref for an `agent/<ticket-id>` branch. Throws for anything else, `main` included. */
export function assertAgentBranch(branch: string): string {
  const m = AGENT_REF.exec(branch);
  if (m === null) throw new PushRefusedError(`refusing to push "${branch}": Forge only pushes agent/<ticket-id> branches`);
  return `refs/heads/${m[1]}`;
}

export class TokenError extends Error {
  override name = "TokenError";
}

/** Read `secrets/github-token`. It must be a regular file readable only by its owner, and that owner must be us. */
export function readToken(home: string): string {
  const file = join(paths(home).secrets, "github-token");
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) throw new TokenError(`${file} not found; put a fine-grained GitHub token there with mode 600`);
  if (!st.isFile()) throw new TokenError(`${file} must be a regular file`);
  if ((st.mode & 0o077) !== 0) throw new TokenError(`${file} must be mode 600 (it is ${(st.mode & 0o777).toString(8)})`);
  if (process.getuid !== undefined && st.uid !== process.getuid()) throw new TokenError(`${file} must be owned by the user running Forge`);
  const token = readFileSync(file, "utf8").trim();
  if (token === "") throw new TokenError(`${file} is empty`);
  return token;
}

/**
 * Push `branch` from the trusted copy to the repo's URL. The branch belongs to
 * Forge, so a retried ticket overwrites it.
 */
export async function pushBranch(repo: WorkspaceRepo, branch: string, token: string | undefined): Promise<void> {
  const ref = assertAgentBranch(branch);
  await git(
    repo.trusted,
    ["-c", "core.hooksPath=/dev/null", "push", "--quiet", "--porcelain", repo.url, `+${ref}:${ref}`],
    tokenEnv(repo.url, token),
  );
}
