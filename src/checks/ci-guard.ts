/** AGENTS.md rule 5: a run whose commits touch `.github/workflows/` fails. */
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

export async function ciGuard(repo: WorkspaceRepo, branch: string): Promise<CheckResult> {
  const touched = (await touchedPaths(repo, `refs/heads/${branch}`)).filter((p) =>
    p.toLowerCase().startsWith(WORKFLOWS),
  );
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
