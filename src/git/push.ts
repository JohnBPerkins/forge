/**
 * Pushing an agent's branch. Only Forge pushes, only from its trusted copy,
 * and only to `agent/<ticket-id>` (AGENTS.md rules 1 and 3).
 */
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
