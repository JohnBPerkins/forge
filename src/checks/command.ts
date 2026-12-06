/**
 * The repo `check` commands, its architecture rules (src/checks/rules.ts), and
 * the ticket's acceptance command.
 *
 * They run code the agent wrote, so they never run on the host: Forge checks
 * out the agent's commits from the trusted copies into a fresh folder, starts a
 * new sandbox with no agent and no secrets in it, runs each command itself and
 * reads the exit code. Nothing the agent left uncommitted is present.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "../git/git";
import type { Commit, Workspace } from "../git/workspace";
import { sandboxName, type Instance, type Runner, type Sandbox } from "../runner/runner";
import { prepareRules, rulesCheck } from "./rules";
import type { CheckResult } from "./types";

const TAIL_LINES = 40;

export interface CommandCheckInput {
  runner: Runner;
  ws: Workspace;
  commits: Map<string, Commit[]>;
  egress: string[];
  /** The ticket's acceptance command, run from the folder holding every repo. */
  accept: string | null;
  cpus: number;
  memoryGb: number;
  /** Per command. */
  timeoutMs: number;
  /** Told when the check sandbox starts and stops, for the audit log. */
  onSandbox?: (kind: "sandbox.start" | "sandbox.stop", name: string) => void;
  /** Which Forge on this machine, for the sandbox's name. */
  instance?: Instance;
}

/** Runs each changed repo's check, then the acceptance command, stopping at the first failure. */
export async function commandChecks(input: CommandCheckInput, onResult: (r: CheckResult) => void): Promise<CheckResult[]> {
  const { ws } = input;
  const root = `${ws.root}-check`;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });

  for (const repo of ws.repos) {
    const changed = (input.commits.get(repo.dir) ?? []).length > 0;
    const ref = changed ? ws.branch : repo.defaultBranch;
    await git(root, ["clone", "--quiet", "--no-hardlinks", "--branch", ref, repo.trusted, join(root, repo.dir)]);
  }
  // Architecture rules (task 13), from each changed repo's default branch, with the commit it started from.
  const ruled = new Set<string>();
  for (const repo of ws.repos) {
    if ((input.commits.get(repo.dir) ?? []).length > 0 && (await prepareRules(root, repo))) ruled.add(repo.dir);
  }

  const name = sandboxName(input.instance ?? "production", "check", ws.runId);
  const results: CheckResult[] = [];
  const done = (r: CheckResult) => {
    results.push(r);
    onResult(r);
    return r.ok;
  };
  try {
    const box = await input.runner.start({
      name,
      mount: root,
      egress: input.egress,
      cpus: input.cpus,
      memoryGb: input.memoryGb,
      env: {},
    });
    input.onSandbox?.("sandbox.start", name);
    for (const repo of ws.repos) {
      if ((input.commits.get(repo.dir) ?? []).length === 0) continue;
      if (ruled.has(repo.dir) && !done(await rulesCheck(box, repo.dir))) return results;
      if (!done(await runOne(box, "check", repo.check, repo.dir, input.timeoutMs, repo.dir))) return results;
    }
    if (input.accept !== null) done(await runOne(box, "accept", input.accept, ".", input.timeoutMs));
    return results;
  } finally {
    await input.runner.stop(name);
    input.onSandbox?.("sandbox.stop", name);
    rmSync(root, { recursive: true, force: true });
  }
}

async function runOne(
  box: Sandbox,
  check: "check" | "accept",
  command: string,
  cwd: string,
  timeoutMs: number,
  repo?: string,
): Promise<CheckResult> {
  const started = performance.now();
  const h = box.exec(["sh", "-c", command], { cwd });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    h.kill();
  }, timeoutMs);
  const tail: string[] = [];
  for await (const l of h.lines) {
    tail.push(l.line);
    if (tail.length > TAIL_LINES) tail.shift();
  }
  const code = await h.exited;
  clearTimeout(timer);

  const ok = code === 0 && !timedOut;
  // The command can be a long script, so the line says only how it went; the manifest or ticket holds the command.
  const summary = ok ? "passed" : timedOut ? `timed out after ${Math.round(timeoutMs / 60000)} min` : `failed (exit ${code})`;
  const ms = Math.round(performance.now() - started);
  return { name: check, ...(repo !== undefined && { repo }), ok, summary, ms, ...(!ok && { detail: tail.join("\n") }) };
}
