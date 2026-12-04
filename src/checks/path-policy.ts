/**
 * Path policy from the manifest. Commits touching a `never_touch` path fail
 * the checks. Commits touching an `always_needs_you` path still get a PR, but
 * it's marked as needing the owner's review and is never eligible for
 * auto-merge.
 *
 * A pattern ending in `/` is a folder and covers everything under it;
 * anything else is a glob (`*`, `**`). Each pattern is tried against the
 * path in its repo and against `<repo folder>/<path>`, so `auth/` covers
 * every repo and `api/auth/` only the `api` repo. Matching ignores case, as
 * the CI-file guard does.
 */
import type { WorkspaceRepo } from "../git/workspace";
import { touchedPaths } from "./ci-guard";
import type { CheckResult } from "./types";

export interface PathPolicy {
  never_touch: string[];
  always_needs_you: string[];
}

export function matchesAny(patterns: readonly string[], path: string, dir: string): string[] {
  const candidates = [path.toLowerCase(), `${dir}/${path}`.toLowerCase()];
  return patterns.filter((raw) => {
    const p = raw.toLowerCase();
    return candidates.some((c) => (p.endsWith("/") ? c.startsWith(p) : new Bun.Glob(p).match(c)));
  });
}

/** The policy check for one repo's commits: fails on never_touch, passes but flags always_needs_you. */
export async function pathPolicy(repo: WorkspaceRepo, branch: string, policy: PathPolicy): Promise<CheckResult> {
  const touched = (await touchedPaths(repo, `refs/heads/${branch}`)).sort();
  const forbidden = touched.filter((p) => matchesAny(policy.never_touch, p, repo.dir).length > 0);
  if (forbidden.length > 0) {
    return { name: "paths", repo: repo.dir, ok: false, summary: `commits touch never_touch paths: ${forbidden.join(", ")}`, detail: forbidden.join("\n") };
  }
  const sensitive = touched.filter((p) => matchesAny(policy.always_needs_you, p, repo.dir).length > 0);
  if (sensitive.length > 0) {
    return { name: "paths", repo: repo.dir, ok: true, needsReview: sensitive, summary: `needs your review: touches ${sensitive.join(", ")}` };
  }
  return { name: "paths", repo: repo.dir, ok: true, summary: "no protected paths touched" };
}
