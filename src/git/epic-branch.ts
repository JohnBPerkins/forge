/**
 * An epic's branch (Phase 3, task 8): `agent/epic-<id>` in each repo its
 * children change. A child starts from it, and once the child's checks and
 * review pass, Forge merges the child's branch into it in its trusted copy
 * and pushes it, never forced. A merge that would conflict is caught by a
 * dry run (`git merge-tree`) before anything is written or pushed. Children
 * that finish together merge one at a time, so they don't race to push.
 *
 * Needs git 2.38 or later, for `merge-tree --write-tree`.
 */
import { git, GitError, tokenEnv } from "./git";
import { assertAgentBranch, epicBranch, pushBranch } from "./push";
import type { WorkspaceRepo } from "./workspace";

export type MergeOutcome = { ok: true; sha: string; created: boolean } | { ok: false; conflicts: string[] };

// Forge's own repo, but no hooks run in it all the same.
const SAFE = ["-c", "core.hooksPath=/dev/null"];

async function isAncestor(repo: WorkspaceRepo, a: string, b: string): Promise<boolean> {
  try {
    await git(repo.trusted, ["merge-base", "--is-ancestor", a, b]);
    return true;
  } catch (e) {
    if (e instanceof GitError && e.code === 1) return false;
    throw e;
  }
}

/**
 * Dry-run the merge of `child` into `tip`: the merged tree, or the files that
 * conflict. Writes objects but moves no branch.
 */
export async function dryMerge(repo: WorkspaceRepo, tip: string, child: string): Promise<{ tree: string } | { conflicts: string[] }> {
  try {
    return { tree: (await git(repo.trusted, ["merge-tree", "--write-tree", "--name-only", "--no-messages", tip, child])).trim() };
  } catch (e) {
    // Exit 1 is a conflict: the tree's id, then the conflicted files.
    if (e instanceof GitError && e.code === 1) return { conflicts: e.stdout.trim().split("\n").slice(1).filter((l) => l !== "") };
    throw e;
  }
}

/** Each epic branch's merge in progress, by repo and epic. */
const merging = new Map<string, Promise<void>>();

/**
 * Run `f` after any merge into the same epic branch that's already running.
 * Forge is one process, so this keeps two children that finish together from
 * racing to push the branch.
 */
function oneAtATime<T>(key: string, f: () => Promise<T>): Promise<T> {
  const result = (merging.get(key) ?? Promise.resolve()).then(f);
  const settled = result.then(
    () => {},
    () => {},
  );
  merging.set(key, settled);
  void settled.then(() => {
    if (merging.get(key) === settled) merging.delete(key);
  });
  return result;
}

/**
 * Merge a child's branch, already in the trusted copy, into its epic's branch
 * as origin has it now, and push the epic's branch. The branch is created,
 * at the commit the child started from, by the first child to finish. Merges
 * into one epic branch run one at a time; as a backstop (a change pushed from
 * elsewhere), it tries once more if the branch moves between the fetch and
 * the push.
 */
export function mergeIntoEpic(repo: WorkspaceRepo, childBranch: string, epicId: number, token: string | undefined): Promise<MergeOutcome> {
  return oneAtATime(`${repo.url} ${epicId}`, () => merge(repo, childBranch, epicId, token));
}

async function merge(repo: WorkspaceRepo, childBranch: string, epicId: number, token: string | undefined): Promise<MergeOutcome> {
  const epic = epicBranch(epicId);
  const epicRef = assertAgentBranch(epic);
  const childRef = assertAgentBranch(childBranch);
  const env = tokenEnv(repo.url, token);
  for (let attempt = 1; ; attempt++) {
    const remote = (await git(repo.trusted, [...SAFE, "ls-remote", repo.url, epicRef], env)).trim();
    if (remote !== "") await git(repo.trusted, [...SAFE, "fetch", "--quiet", repo.url, `+${epicRef}:${epicRef}`], env);
    const tip = remote === "" ? repo.baseSha : (await git(repo.trusted, ["rev-parse", epicRef])).trim();
    const child = (await git(repo.trusted, ["rev-parse", childRef])).trim();

    let next = child;
    if (!(await isAncestor(repo, tip, child))) {
      const merged = await dryMerge(repo, tip, child);
      if ("conflicts" in merged) return { ok: false, conflicts: merged.conflicts };
      next = (await git(repo.trusted, ["commit-tree", merged.tree, "-p", tip, "-p", child, "-m", `Merge ${childBranch} into ${epic}`])).trim();
    }
    await git(repo.trusted, ["update-ref", epicRef, next]);
    try {
      await pushBranch(repo, epic, token, { force: false });
      return { ok: true, sha: next, created: remote === "" };
    } catch (e) {
      if (attempt >= 2) throw e;
    }
  }
}
