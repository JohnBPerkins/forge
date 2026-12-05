/**
 * Pushing an agent's branch. Only Forge pushes, only from its trusted copy,
 * and only to `agent/<ticket-id>` or an epic's `agent/epic-<epic-id>`
 * (AGENTS.md rules 1 and 3). Both names are built by Forge from ids, never
 * taken from an agent.
 */
import { git, tokenEnv } from "./git";
import type { WorkspaceRepo } from "./workspace";

export class PushRefusedError extends Error {
  override name = "PushRefusedError";
}

const AGENT_REF = /^(?:refs\/heads\/)?(agent\/(?:epic-)?[1-9][0-9]*)$/;

/** The full ref for an `agent/<ticket-id>` or `agent/epic-<epic-id>` branch. Throws for anything else, `main` included. */
export function assertAgentBranch(branch: string): string {
  const m = AGENT_REF.exec(branch);
  if (m === null) throw new PushRefusedError(`refusing to push "${branch}": Forge only pushes agent/<ticket-id> and agent/epic-<epic-id> branches`);
  return `refs/heads/${m[1]}`;
}

/** An epic's branch name, which its children merge into (Phase 3, task 8). */
export function epicBranch(epicId: number): string {
  return `agent/epic-${epicId}`;
}

/**
 * Push `branch` from the trusted copy to the repo's URL. The branch belongs to
 * Forge, so a retried ticket overwrites it.
 */
export async function pushBranch(repo: WorkspaceRepo, branch: string, token: string | undefined, opts: { force: boolean } = { force: true }): Promise<void> {
  const ref = assertAgentBranch(branch);
  await git(
    repo.trusted,
    // An epic's branch is shared by its children, so it's never forced: a push that would drop another child's merge fails.
    ["-c", "core.hooksPath=/dev/null", "push", "--quiet", "--porcelain", repo.url, `${opts.force ? "+" : ""}${ref}:${ref}`],
    tokenEnv(repo.url, token),
  );
}
