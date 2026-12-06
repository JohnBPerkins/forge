/**
 * AGENTS.md rule 5: a run whose commits touch `.github/workflows/` fails,
 * unless the owner approved its ticket to change CI (Phase 4 task 17). Then the
 * change passes but is flagged, so its PR waits for the owner, on its own.
 */
import { git } from "../git/git";
import type { WorkspaceRepo } from "../git/workspace";
import type { CheckResult } from "./types";

const WORKFLOWS = ".github/workflows/";

/**
 * Every path any commit in `base..ref` touched, including both sides of renames.
 * `-m` diffs merge commits against each parent; without it git lists no files
 * for a merge, so a workflow file added in a merge commit would go unseen.
 */
export async function touchedPaths(repo: WorkspaceRepo, ref: string): Promise<string[]> {
  const out = await git(repo.trusted, ["log", "-m", "--no-renames", "--name-only", "--format=", `${repo.baseSha}..${ref}`]);
  return [...new Set(out.split("\n").filter((l) => l !== ""))];
}

export const touchesCi = (paths: readonly string[]): string[] => paths.filter((p) => p.toLowerCase().startsWith(WORKFLOWS));

export async function ciGuard(repo: WorkspaceRepo, branch: string, allowed = false): Promise<CheckResult> {
  const touched = touchesCi(await touchedPaths(repo, `refs/heads/${branch}`));
  if (touched.length > 0 && allowed) {
    return { name: "ci-guard", repo: repo.dir, ok: true, summary: `changes ${WORKFLOWS}, which you allowed for this ticket; needs your review`, detail: touched.join("\n"), needsReview: touched, ci: true };
  }
  return touched.length === 0
    ? { name: "ci-guard", repo: repo.dir, ok: true, summary: "no changes to .github/workflows/" }
    : {
        name: "ci-guard",
        repo: repo.dir,
        ok: false,
        summary: `commits touch ${WORKFLOWS}: agents can't change CI`,
        detail: touched.join("\n"),
      };
}
