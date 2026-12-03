/** Shared test fixtures: local bare "origins", run workspaces and a scripted agent's commits. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoSpec } from "../src/core/manifest";
import { git } from "../src/git/git";
import { prepareWorkspace, type Workspace } from "../src/git/workspace";
import { tempDir } from "./helpers";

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
