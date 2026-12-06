/**
 * Event triggers for jobs (Phase 4 task 8), found by polling, since Forge has
 * no public webhook endpoint. Every five minutes, for each project with a job
 * that runs `on` an event:
 *
 * - merge: its repos' default branches moved (with `min_lines`, by at least
 *   that many changed lines);
 * - ci_failure: a check failed on a default branch's latest commit, once per commit;
 * - problem_repeats: a problem in the project reached `repeats` occurrences,
 *   once per problem.
 *
 * What was last seen is kept in state.db's settings, so the first poll after
 * a job is added only takes a reading, and a restart doesn't fire again.
 */
import type { GitHubClient } from "../git/github";
import type { Db } from "./db";
import { fireJob, jobPaused, loadJobs, type Job } from "./jobs";
import { loadManifest } from "./manifest";
import { getSetting, setSetting } from "./settings";

const get = async (github: GitHubClient, path: string): Promise<Record<string, unknown> | null> => {
  const r = await github.getJson(path);
  return r.status === 200 && typeof r.json === "object" && r.json !== null ? (r.json as Record<string, unknown>) : null;
};

/** A repo's default branch and its latest commit, or null if GitHub won't say. */
async function head(github: GitHubClient, repo: string): Promise<{ branch: string; sha: string } | null> {
  const info = await get(github, `/repos/${repo}`);
  const branch = typeof info?.default_branch === "string" ? info.default_branch : null;
  if (branch === null) return null;
  const b = await get(github, `/repos/${repo}/branches/${encodeURIComponent(branch)}`);
  const sha = (b?.commit as { sha?: unknown } | undefined)?.sha;
  return typeof sha === "string" ? { branch, sha } : null;
}

/** Lines added and removed between two commits. */
async function changedLines(github: GitHubClient, repo: string, from: string, to: string): Promise<number> {
  const c = await get(github, `/repos/${repo}/compare/${from}...${to}`);
  const files = Array.isArray(c?.files) ? (c.files as { additions?: number; deletions?: number }[]) : [];
  return files.reduce((n, f) => n + (f.additions ?? 0) + (f.deletions ?? 0), 0);
}

async function ciFailed(github: GitHubClient, repo: string, sha: string): Promise<boolean> {
  const r = await get(github, `/repos/${repo}/commits/${sha}/check-runs`);
  const runs = Array.isArray(r?.check_runs) ? (r.check_runs as { conclusion?: string | null }[]) : [];
  return runs.some((x) => x.conclusion === "failure" || x.conclusion === "timed_out");
}

export interface Fired {
  job: string;
  ticket: number;
  why: string;
}

/** Poll once and fire the jobs whose events happened. Returns what fired. */
export async function pollTriggers(db: Db, home: string, github: GitHubClient, now: Date = new Date()): Promise<Fired[]> {
  const jobs = loadJobs(home).jobs.filter((j) => j.on !== null && !jobPaused(db, j.name));
  const fired: Fired[] = [];
  const fire = (job: Job, why: string) => {
    const t = fireJob(db, home, job, now, why);
    if (!("skipped" in t)) fired.push({ job: job.name, ticket: t.id, why });
  };

  for (const project of new Set(jobs.map((j) => j.project))) {
    const mine = jobs.filter((j) => j.project === project);
    const watchesRepos = mine.some((j) => j.on!.kind === "merge" || j.on!.kind === "ci_failure");
    if (watchesRepos) {
      let repos: string[];
      try {
        repos = loadManifest(home, project).repos.map((r) => r.name);
      } catch {
        continue;
      }
      for (const repo of repos) {
        const h = await head(github, repo).catch(() => null);
        if (h === null) continue;
        const key = `trigger.head.${repo}`;
        const seen = getSetting(db, key);
        if (seen !== null && seen !== h.sha) {
          const lines = await changedLines(github, repo, seen, h.sha).catch(() => 0);
          for (const j of mine) if (j.on!.kind === "merge" && lines >= j.on!.minLines) fire(j, `a merge to ${repo}'s ${h.branch} (${lines} changed lines)`);
        }
        setSetting(db, key, h.sha, now);
        const ciKey = `trigger.ci.${repo}`;
        if (mine.some((j) => j.on!.kind === "ci_failure") && getSetting(db, ciKey) !== h.sha && (await ciFailed(github, repo, h.sha).catch(() => false))) {
          setSetting(db, ciKey, h.sha, now);
          for (const j of mine) if (j.on!.kind === "ci_failure") fire(j, `CI failing on ${repo}'s ${h.branch} (${h.sha.slice(0, 7)})`);
        }
      }
    }
    for (const j of mine) {
      if (j.on!.kind !== "problem_repeats") continue;
      const key = `trigger.problems.${j.name}`;
      const done = new Set(JSON.parse(getSetting(db, key) ?? "[]") as number[]);
      const due = db
        .query<{ id: number; title: string; count: number }, [string, number]>("SELECT id, title, count FROM problems WHERE project = ? AND status = 'open' AND count >= ? ORDER BY id")
        .all(project, j.on!.repeats)
        .filter((p) => !done.has(p.id));
      for (const p of due) {
        fire(j, `problem #${p.id} came back ${p.count} times: ${p.title}`);
        done.add(p.id);
      }
      setSetting(db, key, JSON.stringify([...done]), now);
    }
  }
  return fired;
}
