/** Shared test fixtures: local bare "origins", run workspaces and a scripted agent's commits. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { init } from "../src/commands/init";
import { loadConfig } from "../src/core/config";
import { openState } from "../src/core/db";
import type { RepoSpec } from "../src/core/manifest";
import { paths } from "../src/core/paths";
import { addTicket, transition } from "../src/core/tickets";
import { git } from "../src/git/git";
import { prepareWorkspace, type Workspace } from "../src/git/workspace";
import { capture, tempDir } from "./helpers";

/** A bare repo at `<root>/origin/<name>.git` with one commit on main. */
export async function makeOrigin(root: string, name: string): Promise<string> {
  const seed = join(root, "seed", name);
  mkdirSync(seed, { recursive: true });
  await git(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), `# ${name}\n`);
  await git(seed, ["add", "README.md"]);
  await git(seed, ["commit", "--quiet", "-m", "initial"]);
  const bare = join(root, "origin", `${name}.git`);
  mkdirSync(join(root, "origin"), { recursive: true });
  await git(root, ["clone", "--quiet", "--bare", seed, bare]);
  return bare;
}

/** A prepared run workspace (run 7, ticket 42) over fresh origins, one per name. */
export async function makeWorkspace(names = ["site"], check = "true") {
  const root = tempDir();
  const home = join(root, ".forge");
  const runsDir = join(root, ".forge-runs");
  const repos: RepoSpec[] = [];
  for (const n of names) {
    const bare = await makeOrigin(root, n);
    repos.push({ name: `you/${n}`, dir: n, url: `file://${bare}`, check });
  }
  const ws = await prepareWorkspace({ home, runsDir, runId: 7, ticketId: 42, repos });
  return { root, home, runsDir, ws };
}

/** What an agent does inside the sandbox: write each file and commit it. */
export async function agentCommits(ws: Workspace, dir: string, files: Record<string, string>): Promise<void> {
  const repo = ws.repos.find((r) => r.dir === dir);
  if (repo === undefined) throw new Error(`no repo ${dir}`);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(repo.workspace, name, ".."), { recursive: true });
    writeFileSync(join(repo.workspace, name), text);
    await git(repo.workspace, ["add", name]);
    await git(repo.workspace, ["commit", "--quiet", "-m", `add ${name}`]);
  }
}

/**
 * A fake AWS key pair that secret scanners flag, built at runtime so this
 * repo's own scans never see a literal one.
 */
export function plantedAwsKey(): string {
  const pick = (chars: string, n: number) =>
    Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  const id = ["AK", "IA", pick("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", 16)].join("");
  const secret = pick("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/+", 40);
  return `aws_access_key_id = ${id}\naws_secret_access_key = ${secret}\n`;
}

export interface ToyOptions {
  minutes?: number;
  accept?: string;
  project?: string;
  egress?: string[];
  model?: string;
  /** The planner's and reviewer's models; unset, they default to the implementer's. */
  planner?: string;
  reviewer?: string;
  /** More lines under `limits:`, e.g. "  spend_per_day_usd: 5\n". */
  limitsExtra?: string;
  /** More manifest lines, appended as written. */
  manifestExtra?: string;
}

/** A Forge home with a "toy" project over a local origin, and one claimed ticket. */
export async function makeToyForge(opts: ToyOptions = {}) {
  const root = tempDir();
  const home = join(root, ".forge");
  await init(capture(), { FORGE_HOME: home });
  // A free port, so a test's forge up never collides with a real Forge.
  const config = paths(home).config;
  writeFileSync(config, readFileSync(config, "utf8").replace("admin_port: 7420", "admin_port: 0"));
  const origin = await makeOrigin(root, "site");
  writeFileSync(
    join(paths(home).projects, "toy.yaml"),
    `project: toy
repos:
  - name: you/site
    url: file://${origin}
    check: test -f hello.txt
agents:
  implementer: claude-code/${opts.model ?? "sonnet"}
${opts.planner === undefined ? "" : `  planner: claude-code/${opts.planner}\n`}${opts.reviewer === undefined ? "" : `  reviewer: claude-code/${opts.reviewer}\n`}limits:
  spend_per_run_usd: 1
  minutes_per_run: ${opts.minutes ?? 1}
${opts.limitsExtra ?? ""}concurrency:
  max_agents: 1
permissions:
  push: "agent/*"
egress: [${(opts.egress ?? ["github.com"]).join(", ")}]
${opts.manifestExtra ?? ""}`,
  );
  const db = openState(home);
  const t = addTicket(db, {
    project: opts.project ?? "toy",
    title: "Say hello",
    body: "Add hello.txt containing hello.",
    accept: opts.accept ?? 'test "$(cat site/hello.txt)" = hello',
  });
  transition(db, t.id, "running");
  return { root, home, origin, db, ticketId: t.id, config: loadConfig(home) };
}

