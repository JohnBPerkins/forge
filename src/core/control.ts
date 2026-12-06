/**
 * The control repo on GitHub (`control: github:<owner>/<repo>`). Forge keeps
 * a clone of it in ./control and pulls new commits, but moves to a commit
 * only after every manifest and the implement prompt in it are valid. An
 * invalid commit is refused with the reasons logged, and the last good copy
 * stays in use. Runs load their manifest and prompt when they start, so a
 * change applies to new runs only.
 *
 * The token used to pull is read-only (Phase 4 task 9): `secrets/control-token`
 * if it exists, else, with the GitHub App, an installation token minted with
 * Contents: read only. Never a token that can write: a public control repo
 * with neither is pulled without one.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { git, tokenEnv } from "../git/git";
import type { Config } from "./config";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { ManifestError, parseManifest } from "./manifest";
import { paths } from "./paths";
import { STAGES } from "./stages";
import { JobError, parseJob } from "./jobs";

export class ControlError extends Error {}

/** How often `forge up` pulls the control repo. */
export const CONTROL_POLL_MS = 60_000;

/** The control repo's clone URL, or null in local mode. */
export function controlUrl(config: Pick<Config, "control">): string | null {
  return config.control === "local" ? null : `https://github.com/${config.control.slice("github:".length)}.git`;
}

/** secrets/control-token, the owner's read-only token for the control repo, if there is one. */
export function controlToken(home: string): string | undefined {
  const f = join(paths(home).secrets, "control-token");
  return existsSync(f) && (statSync(f).mode & 0o077) === 0 ? readFileSync(f, "utf8").trim() : undefined;
}

// The control repo is the owner's, but its hooks and config still never run.
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=always"];

/** Problems with the control files at `commit`, read from git without checking them out. */
export async function controlProblems(dir: string, commit: string): Promise<string[]> {
  const files = (await git(dir, [...SAFE, "ls-tree", "-r", "--name-only", commit, "--", "projects", "prompts", "jobs"])).split("\n").filter((f) => f !== "");
  const problems: string[] = [];
  for (const f of files.filter((f) => /^projects\/[^/]+\.yaml$/.test(f))) {
    try {
      parseManifest(await git(dir, [...SAFE, "show", `${commit}:${f}`]), f);
    } catch (e) {
      if (e instanceof ManifestError) problems.push(...e.problems.map((p) => `${f}: ${p}`));
      else throw e;
    }
  }
  // Jobs (task 11): each file valid, its prompt there.
  for (const f of files.filter((f) => /^jobs\/[^/]+\.yaml$/.test(f))) {
    try {
      const job = parseJob(f.slice("jobs/".length, -".yaml".length), await git(dir, [...SAFE, "show", `${commit}:${f}`]));
      if (!files.includes(`prompts/${job.prompt}`)) problems.push(`${f}: "prompt": prompts/${job.prompt} doesn't exist`);
    } catch (e) {
      if (e instanceof JobError) problems.push(...e.problems.map((p) => `${f}: ${p}`));
      else throw e;
    }
  }
  // implement.md has been required since Phase 1; the other stages' prompts are
  // optional (Forge has built-in ones), but one that's there must say something.
  if (!files.includes("prompts/implement.md")) problems.push("prompts/implement.md: missing");
  for (const s of Object.values(STAGES)) {
    const f = `prompts/${s.prompt}`;
    if (files.includes(f) && (await git(dir, [...SAFE, "show", `${commit}:${f}`])).trim() === "") problems.push(`${f}: empty`);
  }
  return problems;
}

const GOOD = "refs/forge/good";

export type SyncResult = { state: "unchanged"; commit: string } | { state: "updated"; from: string | null; commit: string } | { state: "rejected"; commit: string; problems: string[] };

/**
 * Pull the control repo and move ./control to the new commit if it's valid.
 * `url` is the clone URL (tests use a local one).
 */
export async function syncControl(db: Db, home: string, url: string, token: string | undefined, at: Date = new Date()): Promise<SyncResult> {
  const dir = paths(home).control;
  const env = tokenEnv(url, token);
  if (!existsSync(join(dir, ".git"))) {
    await git(home, [...SAFE, "clone", "--quiet", "--no-checkout", url, dir], env);
  } else {
    const origin = (await git(dir, ["remote", "get-url", "origin"]).catch(() => "")).trim();
    if (origin !== url) {
      throw new ControlError(`${dir} isn't a clone of ${url} (its origin is ${origin || "not set"}). Move it aside and Forge will clone the control repo there.`);
    }
  }
  await git(dir, [...SAFE, "fetch", "--quiet", "origin", "HEAD"], env);
  const next = (await git(dir, ["rev-parse", "FETCH_HEAD"])).trim();
  // The last commit Forge checked and moved to; a fresh clone has none.
  const current = (await git(dir, ["rev-parse", "--verify", "--quiet", GOOD]).catch(() => "")).trim() || null;
  if (next === current) return { state: "unchanged", commit: next };

  const problems = await controlProblems(dir, next);
  if (problems.length > 0) {
    const last = db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'control.rejected' ORDER BY id DESC LIMIT 1").get();
    // Log a bad commit once, not on every poll.
    if (last === null || (JSON.parse(last.data) as { commit?: string }).commit !== next) {
      recordEvent(db, { kind: "control.rejected", data: { commit: next, problems, keeping: current } }, at);
    }
    return { state: "rejected", commit: next, problems };
  }
  await git(dir, [...SAFE, "reset", "--hard", "--quiet", next]);
  await git(dir, ["update-ref", GOOD, next]);
  recordEvent(db, { kind: "control.updated", data: { from: current, to: next } }, at);
  return { state: "updated", from: current, commit: next };
}
