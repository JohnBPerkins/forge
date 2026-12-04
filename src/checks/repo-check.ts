/**
 * The GitHub repo check: what each repo must have before Forge runs agents
 * on it, read with Forge's own token.
 *
 * - A ruleset on the default branch requiring a review and status checks,
 *   which Forge's token can't bypass. Forge only pushes `agent/*` branches,
 *   but this is what stops a stolen or misused token merging to main.
 * - CODEOWNERS covering the manifest's `always_needs_you` paths, with code
 *   owner review required, so those PRs can't merge without the owner.
 * - No workflow on `pull_request_target`, which runs with secrets on code
 *   from a PR.
 * - No secrets in workflows that run on agent branches: a PR or push from
 *   `agent/*` runs the agent's code in CI, which could send them anywhere.
 *
 * Only repos on github.com are checked; `file://` repos (tests, local
 * experiments) have nothing to check.
 */
import type { Manifest, RepoSpec } from "../core/manifest";
import { TokenError } from "../git/credentials";
import type { GitHubClient } from "../git/github";

export interface RepoProblem {
  /** What's missing or wrong. */
  what: string;
  /** How to fix it, in a sentence. */
  fix: string;
}

export interface RepoCheck {
  repo: string;
  ok: boolean;
  problems: RepoProblem[];
}

const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
/** `secrets.X`. GITHUB_TOKEN is left out: every workflow gets it anyway. */
const SECRET_REF = /secrets\.([A-Za-z_][A-Za-z0-9_]*)/g;

export const isGitHubRepo = (r: RepoSpec): boolean => URL.parse(r.url)?.host === "github.com";

interface Rule {
  type?: string;
  ruleset_id?: number;
  parameters?: { required_approving_review_count?: number; require_code_owner_review?: boolean; required_status_checks?: { context?: string }[] };
}

function decode(json: unknown): string | null {
  const c = json as { content?: unknown; encoding?: unknown } | null;
  return c !== null && typeof c.content === "string" && c.encoding === "base64" ? Buffer.from(c.content, "base64").toString("utf8") : null;
}

/** Whether a CODEOWNERS pattern covers a manifest path (a folder ending in `/`, or a glob). */
export function codeownersCovers(pattern: string, path: string): boolean {
  const p = pattern.replace(/^\//, "");
  const target = path.replace(/^\//, "");
  if (p === "*" || p === "**" || p === "/") return true;
  const base = p.replace(/\/\*\*$/, "/").replace(/\/\*$/, "/");
  if (base.endsWith("/")) return target.startsWith(base);
  return p === target || p === target.replace(/\/$/, "") || new Bun.Glob(p).match(target);
}

/** The branches a workflow's push or pull_request trigger covers, or null when it covers every branch. */
function triggerBranches(spec: unknown): string[] | null {
  if (spec === null || typeof spec !== "object") return null;
  const s = spec as { branches?: unknown; "branches-ignore"?: unknown; tags?: unknown; "tags-ignore"?: unknown };
  if (Array.isArray(s.branches)) return s.branches.map(String);
  // A push filtered only by tags runs on no branch pushes.
  if ((s.tags !== undefined || s["tags-ignore"] !== undefined) && s["branches-ignore"] === undefined) return [];
  if (Array.isArray(s["branches-ignore"])) return (s["branches-ignore"] as unknown[]).map(String).some((b) => new Bun.Glob(b).match("agent/1")) ? [] : null;
  return null;
}

/** Problems with one workflow file's text. */
export function workflowProblems(file: string, text: string, readable: readonly string[] = []): RepoProblem[] {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch {
    return [{ what: `${file} isn't valid YAML, so Forge can't tell what it runs`, fix: "Fix the file." }];
  }
  const d = doc as Record<string, unknown> | null;
  // YAML 1.1 reads a bare `on:` key as true.
  const on = d?.on ?? d?.true;
  const triggers: Record<string, unknown> =
    typeof on === "string" ? { [on]: null } : Array.isArray(on) ? Object.fromEntries(on.map((t) => [String(t), null])) : ((on as Record<string, unknown>) ?? {});
  const out: RepoProblem[] = [];
  if ("pull_request_target" in triggers) {
    out.push({
      what: `${file} runs on pull_request_target, which runs with the repo's secrets and write token on a PR's code`,
      fix: "Use pull_request instead, or remove the workflow.",
    });
  }
  const onAgent = (key: string) => {
    if (!(key in triggers)) return false;
    const branches = triggerBranches(triggers[key]);
    // For pull_request, `branches` filters the base branch: agent PRs target main, so they match unless main is excluded.
    if (key === "pull_request") return branches === null || branches.some((b) => new Bun.Glob(b).match("main"));
    return branches === null || branches.some((b) => new Bun.Glob(b).match("agent/1"));
  };
  // `secrets[...]` names its secret at run time, so it can't be allowed by name.
  const used = [...new Set([...text.matchAll(SECRET_REF)].map((m) => m[1] as string))].filter((n) => n !== "GITHUB_TOKEN");
  const risky = [...used.filter((n) => !readable.includes(n)), ...(/secrets\[/.test(text) ? ["secrets[…]"] : [])];
  if ((onAgent("pull_request") || onAgent("push")) && risky.length > 0) {
    out.push({
      what: `${file} uses secrets (${risky.join(", ")}) and runs on agent branches, so an agent's code could read them`,
      fix: "Move the secrets into an environment with required reviewers, or don't run that workflow for agent/* branches. If a secret is harmless when leaked, list it in the manifest's agent_readable_ci_secrets.",
    });
  }
  return out;
}

export async function checkRepo(
  github: GitHubClient,
  repo: RepoSpec,
  manifest: Pick<Manifest, "always_needs_you"> & Partial<Pick<Manifest, "agent_readable_ci_secrets">>,
): Promise<RepoCheck> {
  const problems: RepoProblem[] = [];
  const done = () => ({ repo: repo.name, ok: problems.length === 0, problems });

  let info: { status: number; json: unknown };
  try {
    info = await github.getJson(`/repos/${repo.name}`);
  } catch (e) {
    if (!(e instanceof TokenError)) throw e;
    problems.push({ what: `Forge has no token for ${repo.name}: ${e.message}`, fix: "Install Forge's GitHub App on this repo, or check secrets/ on the server." });
    return done();
  }
  const branch = (info.json as { default_branch?: unknown } | null)?.default_branch;
  if (info.status !== 200 || typeof branch !== "string") {
    problems.push({ what: `Forge's token can't read ${repo.name} (HTTP ${info.status})`, fix: "Give the token access to this repo." });
    return done();
  }

  const rules = await github.getJson(`/repos/${repo.name}/rules/branches/${encodeURIComponent(branch)}`);
  const upgrade = (rules.json as { message?: unknown } | null)?.message;
  if (rules.status === 403 && typeof upgrade === "string" && /upgrade|make this repository public/i.test(upgrade)) {
    problems.push({
      what: `GitHub doesn't offer rulesets on ${repo.name}: it's private on a plan without them`,
      fix: "Make the repo public, move it to GitHub Pro or a Team plan, or set github_check: warn in the manifest to run without that protection.",
    });
    return done();
  }
  const list = rules.status === 200 && Array.isArray(rules.json) ? (rules.json as Rule[]) : [];
  const pr = list.find((r) => r.type === "pull_request");
  const fixRuleset = `In ${repo.name}'s Settings → Rules → Rulesets, add a ruleset targeting ${branch}`;
  if (pr === undefined || (pr.parameters?.required_approving_review_count ?? 0) < 1) {
    problems.push({ what: `${branch} doesn't require an approving review before merging`, fix: `${fixRuleset} with "Require a pull request before merging" and at least 1 approval.` });
  }
  // The rule alone proves nothing: with no checks named in it, a red PR still merges.
  if (!list.some((r) => r.type === "required_status_checks" && (r.parameters?.required_status_checks ?? []).length > 0)) {
    problems.push({ what: `${branch} doesn't require status checks to pass`, fix: `${fixRuleset} with "Require status checks to pass", naming your CI job.` });
  }
  for (const id of new Set(list.map((r) => r.ruleset_id).filter((x): x is number => typeof x === "number"))) {
    const rs = await github.getJson(`/repos/${repo.name}/rulesets/${id}`);
    const j = rs.json as { name?: unknown; current_user_can_bypass?: unknown } | null;
    if (rs.status !== 200 || typeof j?.current_user_can_bypass !== "string") {
      // Unknown counts as a failure: a token that can't read the ruleset might be able to bypass it.
      problems.push({ what: `Forge can't tell whether its token can bypass ruleset ${id} (HTTP ${rs.status})`, fix: "Check that Forge's token or GitHub App can read the repo." });
    } else if (j.current_user_can_bypass !== "never") {
      problems.push({ what: `Forge's token can bypass the ruleset "${String(j.name)}" (${j.current_user_can_bypass})`, fix: "Remove the token's owner or app from the ruleset's bypass list." });
    }
  }

  if (manifest.always_needs_you.length > 0) {
    if (pr !== undefined && pr.parameters?.require_code_owner_review !== true) {
      problems.push({ what: `${branch} doesn't require code owner review, so CODEOWNERS can't hold back always_needs_you changes`, fix: `Turn on "Require review from Code Owners" in the ruleset for ${branch}.` });
    }
    let owners: string | null = null;
    for (const path of CODEOWNERS_PATHS) {
      const f = await github.getJson(`/repos/${repo.name}/contents/${path}?ref=${encodeURIComponent(branch)}`);
      if (f.status === 200) {
        owners = decode(f.json);
        break;
      }
    }
    const patterns = (owners ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("#"))
      .map((l) => l.split(/\s+/)[0] ?? "");
    const uncovered = manifest.always_needs_you.filter((p) => !patterns.some((pat) => codeownersCovers(pat, p)));
    if (uncovered.length > 0) {
      problems.push({
        what: `CODEOWNERS doesn't cover ${uncovered.join(", ")} (from always_needs_you)`,
        fix: `Add a line for each to .github/CODEOWNERS naming you, e.g. "${uncovered[0]} @you".`,
      });
    }
  }

  const dir = await github.getJson(`/repos/${repo.name}/contents/.github/workflows?ref=${encodeURIComponent(branch)}`);
  const files = dir.status === 200 && Array.isArray(dir.json) ? (dir.json as { name?: unknown; path?: unknown }[]) : [];
  for (const f of files) {
    if (typeof f.path !== "string" || !/\.ya?ml$/.test(f.path)) continue;
    const got = await github.getJson(`/repos/${repo.name}/contents/${f.path}?ref=${encodeURIComponent(branch)}`);
    const text = got.status === 200 ? decode(got.json) : null;
    if (text === null) problems.push({ what: `Forge couldn't read ${f.path}`, fix: "Give the token Contents: read on this repo." });
    else problems.push(...workflowProblems(f.path, text, manifest.agent_readable_ci_secrets ?? []));
  }
  return done();
}

/** Every github.com repo in a manifest. */
export async function checkProject(github: GitHubClient, manifest: Manifest): Promise<RepoCheck[]> {
  const out: RepoCheck[] = [];
  for (const r of manifest.repos.filter(isGitHubRepo)) out.push(await checkRepo(github, r, manifest));
  return out;
}
