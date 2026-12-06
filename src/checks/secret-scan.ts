/**
 * Secret scan of the agent's commits with gitleaks, on the trusted copy.
 *
 * The scan ignores anything the agent could use to switch it off: a
 * `.gitleaks.toml` or `.gitleaksignore` in the repo, `gitleaks:allow`
 * comments, and GITLEAKS_* variables. A missing gitleaks or a different
 * version fails the check rather than skipping it.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceRepo } from "../git/workspace";
import type { CheckResult } from "./types";

export const GITLEAKS_VERSION = "8.30.1";

/**
 * gitleaks' default rules, plus Claude subscription tokens, which the defaults
 * miss (8.30.1 only knows API keys). A subscription login puts these tokens
 * inside the agent's sandbox, so an agent could commit one.
 */
const CONFIG = `[extend]
useDefault = true

[[rules]]
id = "anthropic-oauth-token"
description = "Claude subscription (OAuth) access or refresh token"
regex = "sk-ant-o(?:at|rt)01-[A-Za-z0-9_-]{20,}"
keywords = ["sk-ant-oat01", "sk-ant-ort01"]
`;

/** Exit code we ask gitleaks to use for leaks, so it can't be confused with its own errors (1). */
const LEAKS_EXIT = 42;

interface Finding {
  RuleID: string;
  File: string;
  StartLine: number;
  Commit: string;
}

async function run(argv: string[], cwd: string, input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GITLEAKS_")));
  let proc;
  try {
    proc = Bun.spawn(argv, { cwd, env, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return { code: -1, stdout: "", stderr: (e as Error).message };
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** Why the gitleaks binary can't be used, or null when it's the pinned version. */
export async function gitleaksProblem(gitleaks = "gitleaks"): Promise<{ summary: string; detail?: string } | null> {
  const version = await run([gitleaks, "version"], tmpdir());
  if (version.code !== 0) return { summary: `gitleaks ${GITLEAKS_VERSION} is not installed`, detail: version.stderr.trim() };
  if (version.stdout.trim().replace(/^v/, "") !== GITLEAKS_VERSION) {
    return { summary: `gitleaks is ${version.stdout.trim()}, Forge needs ${GITLEAKS_VERSION}` };
  }
  return null;
}

export async function secretScan(repo: WorkspaceRepo, branch: string, gitleaks = "gitleaks"): Promise<CheckResult> {
  const fail = (summary: string, detail?: string): CheckResult => ({
    name: "secret-scan",
    repo: repo.dir,
    ok: false,
    summary,
    ...(detail !== undefined && { detail }),
  });

  const problem = await gitleaksProblem(gitleaks);
  if (problem !== null) return fail(problem.summary, problem.detail);

  // A private folder for the config, report and (empty) ignore file, used as the cwd too.
  const dir = mkdtempSync(join(tmpdir(), "forge-gitleaks-"));
  try {
    const config = join(dir, "gitleaks.toml");
    const report = join(dir, "report.json");
    writeFileSync(config, CONFIG);
    const r = await run(
      [
        gitleaks,
        "git",
        "--no-banner",
        "--redact",
        "--ignore-gitleaks-allow",
        "--config",
        config,
        "--gitleaks-ignore-path",
        dir,
        "--report-format",
        "json",
        "--report-path",
        report,
        "--exit-code",
        String(LEAKS_EXIT),
        // -m: show merge commits' changes too; without it a file added in a merge is never scanned.
        `--log-opts=-m ${repo.baseSha}..refs/heads/${branch}`,
        repo.trusted,
      ],
      dir,
    );
    if (r.code === 0) return { name: "secret-scan", repo: repo.dir, ok: true, summary: "no secrets found" };
    if (r.code !== LEAKS_EXIT) return fail(`gitleaks failed (exit ${r.code})`, r.stderr.trim());

    const findings = JSON.parse(readFileSync(report, "utf8")) as Finding[];
    return fail(
      `${findings.length} possible secret${findings.length === 1 ? "" : "s"} in the agent's commits`,
      findings.map((f) => `${f.File}:${f.StartLine} ${f.RuleID} (commit ${f.Commit.slice(0, 12)})`).join("\n"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Scan text the owner or an agent hands Forge (an owner step's answer, say)
 * with the same rules as commits. Returns what was found, or null when it's
 * clean; a missing or wrong gitleaks is an error, never a pass.
 */
export async function scanText(text: string, gitleaks = "gitleaks"): Promise<string[] | null> {
  const problem = await gitleaksProblem(gitleaks);
  if (problem !== null) throw new Error(problem.summary);
  const dir = mkdtempSync(join(tmpdir(), "forge-gitleaks-"));
  try {
    const config = join(dir, "gitleaks.toml");
    const report = join(dir, "report.json");
    writeFileSync(config, CONFIG);
    const r = await run(
      [gitleaks, "stdin", "--no-banner", "--redact", "--ignore-gitleaks-allow", "--config", config, "--report-format", "json", "--report-path", report, "--exit-code", String(LEAKS_EXIT)],
      dir,
      text,
    );
    if (r.code === 0) return null;
    if (r.code !== LEAKS_EXIT) throw new Error(`gitleaks failed (exit ${r.code}): ${r.stderr.trim()}`);
    const findings = JSON.parse(readFileSync(report, "utf8")) as Finding[];
    return findings.map((f) => `line ${f.StartLine}: ${f.RuleID}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
