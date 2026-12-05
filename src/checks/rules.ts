/**
 * Architecture rules as a check (Phase 3, task 13). A repo keeps rules a
 * machine checks in `.forge/rules/`: ast-grep rule files, for banned calls,
 * `any`, size limits and import boundaries between folders.
 *
 * - The rules come from the repo's default branch in Forge's trusted copy,
 *   never from the agent's branch, so an agent can't relax a rule to get its
 *   work through. `.forge/rules/` is also an always-needs-you path, so a
 *   change to the rules themselves waits for the owner.
 * - They run in the check sandbox (ast-grep is pinned in the check template),
 *   once over the commit the agent started from and once over its branch.
 *   Violations already in the starting commit are the baseline; only new ones
 *   fail, each named by its rule, file and line.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "../git/git";
import type { WorkspaceRepo } from "../git/workspace";
import type { Sandbox } from "../runner/runner";
import type { CheckResult } from "./types";

export const RULES_DIR = ".forge/rules";
/** Where the check folder holds each repo's rules and its starting commit, beside the repos. */
export const RULES_HOME = ".forge-rules";
export const BASE_HOME = ".forge-base";

export interface Violation {
  rule: string;
  file: string;
  line: number;
  message: string;
  /** The matched code, which keys a violation across line moves. */
  text: string;
}

/**
 * Put a repo's rules, from its default branch, into the check folder with an
 * ast-grep config, and a checkout of the commit the agent started from.
 * False when the default branch has no rules.
 */
export async function prepareRules(checkRoot: string, repo: WorkspaceRepo): Promise<boolean> {
  const files = (await git(repo.trusted, ["ls-tree", "-r", "--name-only", `refs/heads/${repo.defaultBranch}`, "--", RULES_DIR]))
    .split("\n")
    .filter((f) => /\.ya?ml$/.test(f));
  if (files.length === 0) return false;
  const home = join(checkRoot, RULES_HOME, repo.dir);
  for (const f of files) {
    const dest = join(home, "rules", f.slice(RULES_DIR.length + 1));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, await git(repo.trusted, ["show", `refs/heads/${repo.defaultBranch}:${f}`]));
  }
  writeFileSync(join(home, "sgconfig.yml"), "ruleDirs:\n  - rules\n");
  const base = join(checkRoot, BASE_HOME, repo.dir);
  await git(checkRoot, ["clone", "--quiet", "--no-hardlinks", "--no-checkout", repo.trusted, base]);
  await git(base, ["checkout", "--quiet", "--detach", repo.baseSha]);
  return true;
}

/** ast-grep's `--json=stream` output, one match per line. Lines it can't read are skipped. */
export function parseMatches(out: string): Violation[] {
  const v: Violation[] = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const m = JSON.parse(line) as { ruleId?: string; file?: string; range?: { start?: { line?: number } }; message?: string; text?: string };
      if (typeof m.ruleId !== "string" || typeof m.file !== "string") continue;
      v.push({ rule: m.ruleId, file: m.file.replace(/^\.\//, ""), line: (m.range?.start?.line ?? 0) + 1, message: m.message ?? "", text: (m.text ?? "").trim() });
    } catch {
      // not a match line
    }
  }
  return v;
}

/** Violations on the branch that the starting commit didn't have (by rule, file and matched code, so moved lines don't count as new). */
export function newViolations(base: Violation[], branch: Violation[]): Violation[] {
  const key = (v: Violation) => `${v.rule}\u0000${v.file}\u0000${v.text}`;
  const left = new Map<string, number>();
  for (const v of base) left.set(key(v), (left.get(key(v)) ?? 0) + 1);
  return branch.filter((v) => {
    const n = left.get(key(v)) ?? 0;
    if (n > 0) {
      left.set(key(v), n - 1);
      return false;
    }
    return true;
  });
}

/** The rules check for one repo whose rules were prepared. */
export async function rulesCheck(box: Sandbox, dir: string): Promise<CheckResult> {
  const started = performance.now();
  let base: Violation[];
  let branch: Violation[];
  try {
    [base, branch] = await Promise.all([scanIn(box, `${BASE_HOME}/${dir}`, dir), scanIn(box, dir, dir)]);
  } catch (e) {
    if (!(e instanceof RulesError)) throw e;
    return { name: "rules", repo: dir, ok: false, summary: "the rules couldn't run", ms: Math.round(performance.now() - started), detail: e.message };
  }
  const found = newViolations(base, branch);
  const ms = Math.round(performance.now() - started);
  if (found.length === 0) return { name: "rules", repo: dir, ok: true, summary: base.length === 0 ? "no violations" : `no new violations (${base.length} already there)`, ms };
  return {
    name: "rules",
    repo: dir,
    ok: false,
    summary: `${found.length} new ${found.length === 1 ? "violation" : "violations"} of .forge/rules`,
    ms,
    detail: found.map((v) => `${v.rule} ${dir}/${v.file}:${v.line} ${v.message}`.trimEnd()).join("\n"),
  };
}

/**
 * Scan the checkout at `cwd` (a path in the check folder) with repo `dir`'s
 * rules, run from inside it so a rule's `files` globs and the reported paths
 * are the repo's own.
 */
async function scanIn(box: Sandbox, cwd: string, dir: string): Promise<Violation[]> {
  const up = "../".repeat(cwd.split("/").length);
  const h = box.exec(["sh", "-c", `ast-grep scan --config "${up}${RULES_HOME}/$1/sgconfig.yml" --json=stream .`, "rules", dir], { cwd });
  let out = "";
  const err: string[] = [];
  for await (const l of h.lines) {
    if (l.stream === "stdout") out += `${l.line}\n`;
    else err.push(l.line);
  }
  const code = await h.exited;
  const found = parseMatches(out);
  // ast-grep exits 1 when error-level rules match. Anything else, or 1 with nothing to show,
  // means the rules didn't run (a broken rule file, say): that fails the check rather than passing it.
  if (code > 1 || (code === 1 && found.length === 0)) throw new RulesError(`ast-grep couldn't run the rules in ${cwd} (exit ${code}): ${err.slice(-5).join(" ").trim()}`);
  return found;
}

export class RulesError extends Error {
  override name = "RulesError";
}
