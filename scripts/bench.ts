/**
 * The benchmark (Phase 2, task 11): runs every case in the control repo's
 * `bench/` folder through Forge's real ticket flow, in real sandboxes, and
 * reports pass rate, cost and time against the stored baseline.
 *
 *   bun run bench [--model m] [--prompts ref] [--cases a,b] [--save-baseline]
 *
 * --model           the implementer model (default: each case's, else sonnet)
 * --prompts ref     use the control repo's prompts as of a git ref (default: as they are now)
 * --cases a,b       run only these cases
 * --save-baseline   write this run to ./baseline.json, to commit to the control repo as bench/baseline.json
 *
 * A case is `bench/<name>.yaml`: the repo and the commit the agent starts from,
 * the ticket, and the acceptance command, plus the repo's check command and
 * the hosts it needs. Each case gets a throwaway Forge whose project's "origin"
 * is a local copy of the repo holding only history up to that commit, so the
 * agent can't see the answer and nothing is pushed anywhere. A case passes
 * when the ticket ends done: every one of Forge's checks passed.
 *
 * Exits 1 when a case that passed in the baseline fails now. Runs on validator
 * (as the forge user, from a checkout, with the forge service stopped, since
 * its sandboxes are named like the service's): it needs sbx, the templates and
 * the Claude login. It spends model usage.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { AgentAdapter } from "../src/agents/adapter";
import { ClaudeCodeAdapter } from "../src/agents/claude-code";
import { init } from "../src/commands/init";
import { loadConfig } from "../src/core/config";
import { openState } from "../src/core/db";
import { runTicket } from "../src/core/flow";
import { forgeHome, paths } from "../src/core/paths";
import { addTicket, transition } from "../src/core/tickets";
import { git } from "../src/git/git";
import { FakeGitHubClient } from "../src/git/github";
import type { Runner } from "../src/runner/runner";
import { SbxRunner } from "../src/runner/sbx";

export interface BenchCase {
  name: string;
  /** Any git URL or path. */
  repo: string;
  /** The commit the agent starts from. */
  commit: string;
  title: string;
  body: string;
  /** Run from the folder holding the repo (as `<dir>/`), like a ticket's acceptance command. */
  accept: string;
  /** The repo's check command, as in a manifest. */
  check: string;
  /** The repo's folder name in the run folder. */
  dir: string;
  egress: string[];
  model: string | null;
  minutes: number;
  spendUsd: number;
}

export interface CaseResult {
  pass: boolean;
  /** Why it didn't pass: Forge's reason. */
  reason: string | null;
  costUsd: number | null;
  seconds: number;
}

export interface Baseline {
  recorded: string;
  model: string;
  prompts: string;
  cases: Record<string, CaseResult>;
}

const KEYS = new Set(["repo", "commit", "title", "body", "accept", "check", "dir", "egress", "model", "minutes", "spend_usd"]);

/** Parse `bench/<name>.yaml`. Throws naming the file and every problem. */
export function parseCase(name: string, text: string): BenchCase {
  const d = Bun.YAML.parse(text) as Record<string, unknown> | null;
  const problems: string[] = [];
  if (d === null || typeof d !== "object" || Array.isArray(d)) throw new Error(`bench/${name}.yaml must be a mapping`);
  for (const k of Object.keys(d)) if (!KEYS.has(k)) problems.push(`"${k}": unknown field`);
  const str = (k: string, required = true): string => {
    const v = d[k];
    if (v === undefined && !required) return "";
    if (typeof v !== "string" || v.trim() === "") problems.push(`"${k}": must be text`);
    return typeof v === "string" ? v : "";
  };
  const repo = str("repo");
  const commit = str("commit");
  if (commit !== "" && !/^[0-9a-f]{7,40}$/.test(commit)) problems.push(`"commit": must be a commit hash`);
  const egress = d.egress ?? [];
  if (!Array.isArray(egress) || egress.some((h) => typeof h !== "string")) problems.push(`"egress": must be a list of hosts`);
  const num = (k: string, dflt: number): number => {
    const v = d[k] ?? dflt;
    if (typeof v !== "number" || !(v > 0)) problems.push(`"${k}": must be a positive number`);
    return typeof v === "number" ? v : dflt;
  };
  const c: BenchCase = {
    name,
    repo,
    commit,
    title: str("title"),
    body: str("body", false),
    accept: str("accept"),
    check: (d.check as string | undefined) ?? "true",
    dir: (d.dir as string | undefined) ?? repo.replace(/\.git$/, "").split("/").at(-1) ?? "repo",
    egress: egress as string[],
    model: typeof d.model === "string" ? d.model : null,
    minutes: num("minutes", 30),
    spendUsd: num("spend_usd", 5),
  };
  if (problems.length > 0) throw new Error(`bench/${name}.yaml:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  return c;
}

/** Every case in a bench folder, by name. */
export function loadCases(dir: string): BenchCase[] {
  if (!existsSync(dir)) throw new Error(`${dir} doesn't exist; cases go in the control repo's bench/ folder`);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => parseCase(f.slice(0, -".yaml".length), readFileSync(join(dir, f), "utf8")));
}

export interface RunDeps {
  runner: (home: string) => Runner;
  agent: AgentAdapter;
  /** The prompt template to use. */
  prompt: string;
  model: string | null;
}

/** Run one case through Forge's flow in a throwaway Forge. */
export async function runCase(c: BenchCase, deps: RunDeps): Promise<CaseResult> {
  const root = join(tmpdir(), `forge-bench-${process.pid}-${c.name}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  try {
    const home = join(root, ".forge");
    const quiet = { out: () => {}, err: () => {} };
    await init(quiet, { FORGE_HOME: home });
    writeFileSync(join(paths(home).prompts, "implement.md"), deps.prompt);

    // An origin holding only the history up to the starting commit, on main.
    const src = join(root, "src");
    const origin = join(root, "origin.git");
    await git(root, ["clone", "--quiet", "--no-checkout", c.repo, src]);
    await git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await git(src, ["push", "--quiet", origin, `${c.commit}:refs/heads/main`]);

    const model = deps.model ?? c.model ?? "sonnet";
    writeFileSync(
      join(paths(home).projects, "bench.yaml"),
      // JSON is YAML, and quotes commands whatever they contain.
      JSON.stringify({
        project: "bench",
        repos: [{ name: `bench/${c.dir}`, url: `file://${origin}`, check: c.check }],
        agents: { implementer: `claude-code/${model}` },
        limits: { spend_per_run_usd: c.spendUsd, minutes_per_run: c.minutes },
        concurrency: { max_agents: 1 },
        permissions: { push: "agent/*" },
        egress: c.egress,
      }),
    );
    const db = openState(home);
    try {
      const t = addTicket(db, { project: "bench", title: c.title, body: c.body, accept: c.accept });
      transition(db, t.id, "running");
      const started = Date.now();
      const outcome = await runTicket(
        { db, home, config: loadConfig(home), runner: deps.runner(home), agent: deps.agent, github: new FakeGitHubClient() },
        t.id,
      );
      const seconds = Math.round((Date.now() - started) / 1000);
      const cost = db
        .query<{ usd: number | null; reported: number | null }, [number]>(
          "SELECT (SELECT SUM(api_cost_usd) FROM spend WHERE run_id = ?1) AS usd, (SELECT reported_cost_usd FROM runs WHERE id = ?1) AS reported",
        )
        .get(outcome.runId);
      return { pass: outcome.state === "done", reason: outcome.reason, costUsd: cost?.usd ?? cost?.reported ?? null, seconds };
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export interface Comparison {
  lines: string[];
  /** Cases that passed in the baseline and fail now. */
  regressions: string[];
}

const usd = (n: number | null) => (n === null ? "?" : `$${n.toFixed(2)}`);
const total = (rs: CaseResult[], f: (r: CaseResult) => number | null) => rs.reduce((s, r) => s + (f(r) ?? 0), 0);

/** This run against the baseline: per case, then totals. */
export function compare(now: Record<string, CaseResult>, base: Baseline | null): Comparison {
  const lines: string[] = [];
  const regressions: string[] = [];
  for (const [name, r] of Object.entries(now)) {
    const b = base?.cases[name];
    if (b?.pass === true && !r.pass) regressions.push(name);
    const was = b === undefined ? "" : `  (baseline: ${b.pass ? "pass" : "fail"}, ${usd(b.costUsd)}, ${b.seconds}s)`;
    lines.push(`${r.pass ? "pass" : "FAIL"}  ${name}  ${usd(r.costUsd)}  ${r.seconds}s${was}${r.pass ? "" : `\n      ${r.reason ?? ""}`}`);
  }
  const rs = Object.values(now);
  const passed = rs.filter((r) => r.pass).length;
  lines.push("", `pass rate ${passed}/${rs.length}, cost ${usd(total(rs, (r) => r.costUsd))}, time ${total(rs, (r) => r.seconds)}s`);
  if (base !== null) {
    const bs = Object.keys(now)
      .map((n) => base.cases[n])
      .filter((r): r is CaseResult => r !== undefined);
    lines.push(
      `baseline  ${bs.filter((r) => r.pass).length}/${bs.length}, cost ${usd(total(bs, (r) => r.costUsd))}, time ${total(bs, (r) => r.seconds)}s  (${base.model}, prompts ${base.prompts}, ${base.recorded.slice(0, 10)})`,
    );
  }
  if (regressions.length > 0) lines.push(`REGRESSION: ${regressions.join(", ")} passed in the baseline and fail now`);
  return { lines, regressions };
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { model: { type: "string" }, prompts: { type: "string" }, cases: { type: "string" }, "save-baseline": { type: "boolean" } },
  });
  const control = paths(forgeHome()).control;
  const benchDir = join(control, "bench");
  let cases = loadCases(benchDir);
  if (values.cases !== undefined) {
    const want = new Set(values.cases.split(","));
    cases = cases.filter((c) => want.has(c.name));
  }
  if (cases.length === 0) throw new Error(`no cases to run in ${benchDir}`);
  const prompt =
    values.prompts === undefined
      ? readFileSync(join(control, "prompts", "implement.md"), "utf8")
      : await git(control, ["show", `${values.prompts}:prompts/implement.md`]);

  const preflight = new SbxRunner([forgeHome()]);
  await preflight.preflight();
  const now: Record<string, CaseResult> = {};
  for (const c of cases) {
    console.log(`bench: ${c.name}…`);
    now[c.name] = await runCase(c, { runner: (home) => new SbxRunner([home]), agent: new ClaudeCodeAdapter(), prompt, model: values.model ?? null });
  }
  const baselineFile = join(benchDir, "baseline.json");
  const base = existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, "utf8")) as Baseline) : null;
  const { lines, regressions } = compare(now, base);
  console.log(lines.join("\n"));
  if (values["save-baseline"] === true) {
    const saved: Baseline = { recorded: new Date().toISOString(), model: values.model ?? "each case's", prompts: values.prompts ?? "working tree", cases: now };
    // Not into the control folder itself: forge up keeps that in step with the control repo.
    writeFileSync("baseline.json", `${JSON.stringify(saved, null, 2)}\n`);
    console.log("bench: wrote ./baseline.json; commit it to the control repo as bench/baseline.json");
  }
  return regressions.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
