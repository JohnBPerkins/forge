/**
 * A run's repos, on the host.
 *
 * Each repo exists twice:
 * - a trusted bare copy under `<home>/repos/<run-id>/`, which only Forge touches
 *   and which is never mounted; checks, the secret scan and the push work from it;
 * - a working copy under `<runs_dir>/<run-id>/`, which is mounted into the sandbox.
 *
 * The agent controls everything in its working copy, `.git/` included, so Forge
 * never runs git there with the agent's config or hooks: before reading the
 * agent's commits it puts back the config it wrote and removes the hooks, then
 * fetches the agent's branch into the trusted copy.
 */
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoSpec } from "../core/manifest";
import { paths } from "../core/paths";
import { tokenForUrl, type Credentials } from "./credentials";
import { git, tokenEnv } from "./git";

export interface WorkspaceRepo {
  name: string;
  dir: string;
  url: string;
  check: string;
  /** Forge's bare copy, never mounted. */
  trusted: string;
  /** The agent's working copy, inside the run folder. */
  workspace: string;
  /** The branch the PR targets, e.g. `main`. */
  defaultBranch: string;
  /** The branch the agent's branch starts from: an epic's branch, or the default branch. */
  baseBranch: string;
  /** Commit the agent's branch starts from. */
  baseSha: string;
}

export interface Workspace {
  runId: number;
  ticketId: number;
  /** `agent/<ticket-id>`: built by Forge, never taken from the agent. */
  branch: string;
  /** The run folder: the only path mounted into the sandbox. */
  root: string;
  repos: WorkspaceRepo[];
}

export interface Commit {
  sha: string;
  subject: string;
}

export interface WorkspaceInput {
  home: string;
  runsDir: string;
  runId: number;
  ticketId: number;
  repos: RepoSpec[];
  /** GitHub tokens for cloning private repos. Used by the clone into the trusted copy only. */
  credentials?: Credentials;
  /** Start from this branch where a repo has it (an epic's branch), else from the default branch. */
  baseBranch?: string;
  /**
   * Resume an interrupted run (task 10): per repo folder, Forge's copy holding
   * that run's agent branch, and the commit it started from. The working copy
   * starts from the agent's last commit instead.
   */
  resume?: Map<string, { trusted: string; baseSha: string }>;
  /**
   * Continue an open PR the owner sent back (Phase 4 task 6): where the repo
   * has `agent/<ticket-id>`, which only Forge pushes after its checks, the
   * working copy starts from it, and the base is where it meets the base
   * branch, so the checks cover every commit in the PR.
   */
  continuePr?: boolean;
}

export function agentBranch(ticketId: number): string {
  return `agent/${ticketId}`;
}

/** Git config Forge writes into each working copy, and puts back after the run. */
function workspaceConfig(url: string, branch: string): string {
  return `[core]
\trepositoryformatversion = 0
\tfilemode = true
\tbare = false
\tlogallrefupdates = true
[remote "origin"]
\turl = ${url}
\tfetch = +refs/heads/*:refs/remotes/origin/*
[branch "${branch}"]
\tremote = origin
\tmerge = refs/heads/${branch}
[user]
\tname = Forge agent
\temail = agent@forge.localhost
[commit]
\tgpgsign = false
`;
}

/** Clone every repo into a trusted copy and a working copy on `agent/<ticket-id>`. */
export async function prepareWorkspace(input: WorkspaceInput): Promise<Workspace> {
  const branch = agentBranch(input.ticketId);
  const root = join(input.runsDir, String(input.runId));
  const trustedRoot = join(paths(input.home).repos, String(input.runId));
  mkdirSync(root, { recursive: true, mode: 0o755 });
  mkdirSync(trustedRoot, { recursive: true, mode: 0o700 });

  const repos: WorkspaceRepo[] = [];
  for (const spec of input.repos) {
    const trusted = join(trustedRoot, `${spec.dir}.git`);
    const workspace = join(root, spec.dir);

    await git(trustedRoot, ["clone", "--quiet", "--bare", spec.url, trusted], tokenEnv(spec.url, await tokenForUrl(input.credentials, spec.url)));
    const defaultBranch = (await git(trusted, ["symbolic-ref", "--short", "HEAD"])).trim();
    // A bare clone has every branch, so an epic's branch is there if the repo has one yet.
    const fromEpic = input.baseBranch !== undefined && (await git(trusted, ["for-each-ref", "--format=%(refname)", `refs/heads/${input.baseBranch}`])).trim() !== "";
    const baseBranch = fromEpic ? input.baseBranch! : defaultBranch;
    let baseSha = (await git(trusted, ["rev-parse", `refs/heads/${baseBranch}`])).trim();
    let start = baseSha;
    const resume = input.resume?.get(spec.dir);
    if (resume !== undefined) {
      // From Forge's own copy of the interrupted run, where its commits were already collected safely.
      await git(trusted, ["-c", "core.hooksPath=/dev/null", "fetch", "--quiet", resume.trusted, `+refs/heads/${branch}:refs/heads/${branch}`]);
      start = (await git(trusted, ["rev-parse", `refs/heads/${branch}`])).trim();
      baseSha = resume.baseSha;
    } else if (input.continuePr === true && (await git(trusted, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`])).trim() !== "") {
      start = (await git(trusted, ["rev-parse", `refs/heads/${branch}`])).trim();
      baseSha = (await git(trusted, ["merge-base", baseSha, start])).trim();
    }

    // --no-hardlinks: the agent must not be able to change the trusted copy's objects in place.
    await git(root, ["clone", "--quiet", "--no-hardlinks", trusted, workspace]);
    await git(workspace, ["checkout", "--quiet", "-b", branch, start]);
    resetGitDir(workspace, spec.url, branch);

    repos.push({ ...spec, trusted, workspace, defaultBranch, baseBranch, baseSha });
  }
  return { runId: input.runId, ticketId: input.ticketId, branch, root, repos };
}

export class WorkspaceError extends Error {
  override name = "WorkspaceError";
}

/**
 * Put a working copy's `.git` back into a state Forge controls: its own config
 * (credential-free remote, no aliases, hooks or filters), no hooks folder, and
 * none of the files that point git at other folders.
 */
function resetGitDir(workspace: string, url: string, branch: string): void {
  const dotGit = join(workspace, ".git");
  const st = lstatSync(dotGit, { throwIfNoEntry: false });
  if (st === undefined || !st.isDirectory()) {
    throw new WorkspaceError(`${dotGit} is not a directory; the agent replaced it`);
  }
  for (const p of ["config", "hooks", "commondir", "objects/info/alternates", "info/attributes"]) {
    rmSync(join(dotGit, p), { recursive: true, force: true });
  }
  writeFileSync(join(dotGit, "config"), workspaceConfig(url, branch), { flag: "wx" });
}

/**
 * After the sandbox is gone: reset each working copy's `.git`, fetch
 * `agent/<ticket-id>` into the trusted copy, and list the new commits, oldest
 * first. A repo where the branch is missing has no commits.
 */
export async function collectCommits(ws: Workspace): Promise<Map<string, Commit[]>> {
  const out = new Map<string, Commit[]>();
  for (const repo of ws.repos) {
    resetGitDir(repo.workspace, repo.url, ws.branch);
    const ref = `refs/heads/${ws.branch}`;
    const exists = (await git(repo.workspace, ["for-each-ref", "--format=%(refname)", ref])).trim() === ref;
    if (!exists) {
      out.set(repo.dir, []);
      continue;
    }
    await git(repo.trusted, [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "protocol.file.allow=always",
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      repo.workspace,
      `+${ref}:${ref}`,
    ]);
    const log = await git(repo.trusted, ["log", "--reverse", "--format=%H%x00%s", `${repo.baseSha}..${ref}`]);
    out.set(
      repo.dir,
      log
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => {
          const [sha, subject] = l.split("\0");
          return { sha: sha as string, subject: subject ?? "" };
        }),
    );
  }
  return out;
}
