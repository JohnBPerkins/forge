/**
 * Making a repo for a project that came from an idea (Phase 4 task 9), with
 * the owner's own GitHub sign-in (github-user.ts): an App can't create repos
 * in a personal account on its own token.
 *
 * 1. Generate it from config.yaml's template, under the owner's account.
 * 2. Wait for GitHub to finish copying the template's default branch.
 * 3. Add it to the App's installation, if that covers selected repos only,
 *    so Forge can mint tokens for it.
 * 4. Add the ruleset Forge's repo check asks for: on the default branch, a
 *    pull request with an approval and the template's CI jobs passing, no
 *    force pushes or deletion; only the repo's admins may bypass it, for
 *    their own pull requests.
 *
 * The App needs Administration: write for the user token to do this. Forge's
 * per-repo tokens never carry it (credentials.ts).
 */

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class NewRepoError extends Error {
  override name = "NewRepoError";
}

export interface NewRepoInput {
  /** The owner's user access token. */
  token: string;
  /** The owner's login: the new repo's owner. */
  owner: string;
  appId: number;
  template: string;
  name: string;
  private: boolean;
  description: string;
  /** CI job names the ruleset requires. */
  statusChecks: string[];
}

export interface NewRepo {
  full_name: string;
  url: string;
  default_branch: string;
}

/** The ruleset a new repo gets; Forge's repo check passes on it. */
export function forgeRuleset(statusChecks: string[]) {
  return {
    name: "Forge: review and checks before merging",
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    // As docs/validator.md's ruleset: the repo's admins (you) may merge your own PRs; Forge's App never bypasses it.
    bypass_actors: [{ actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "pull_request" }],
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "pull_request",
        parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: false },
      },
      { type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, required_status_checks: statusChecks.map((context) => ({ context })) } },
    ],
  };
}

export async function createRepo(input: NewRepoInput, opts: { fetchImpl?: Fetch; api?: string; sleep?: (ms: number) => Promise<void> } = {}): Promise<NewRepo> {
  const api = opts.api ?? "https://api.github.com";
  const f = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await f(`${api}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${input.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "forge",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  };
  const why = (r: { status: number; json: Record<string, unknown> | null }) => `HTTP ${r.status}${typeof r.json?.message === "string" ? ` ${r.json.message}` : ""}`;

  const made = await call("POST", `/repos/${input.template}/generate`, { owner: input.owner, name: input.name, private: input.private, description: input.description, include_all_branches: false });
  if (made.status !== 201 || typeof made.json?.full_name !== "string" || typeof made.json.id !== "number") {
    throw new NewRepoError(`GitHub didn't make ${input.owner}/${input.name} from ${input.template}: ${why(made)}`);
  }
  const full = made.json.full_name;
  const id = made.json.id;
  const branch = typeof made.json.default_branch === "string" ? made.json.default_branch : "main";

  // GitHub copies the template in the background.
  let ready = false;
  for (let i = 0; i < 30 && !ready; i++) {
    ready = (await call("GET", `/repos/${full}/branches/${encodeURIComponent(branch)}`)).status === 200;
    if (!ready) await sleep(1000);
  }
  if (!ready) throw new NewRepoError(`${full} was made, but its ${branch} branch didn't appear within 30 seconds; try again from its project page`);

  const insts = await call("GET", "/user/installations");
  const inst = ((insts.json?.installations ?? []) as { id: number; app_id: number; repository_selection: string }[]).find((x) => x.app_id === input.appId);
  if (inst === undefined) throw new NewRepoError(`Forge's GitHub App isn't installed on your account (${why(insts)}); install it, then add ${full} to it`);
  if (inst.repository_selection !== "all") {
    const added = await call("PUT", `/user/installations/${inst.id}/repositories/${id}`);
    if (added.status !== 204 && added.status !== 304) throw new NewRepoError(`${full} was made, but adding it to Forge's GitHub App failed: ${why(added)}`);
  }

  const rules = await call("POST", `/repos/${full}/rulesets`, forgeRuleset(input.statusChecks));
  if (rules.status !== 201) throw new NewRepoError(`${full} was made, but its ruleset wasn't: ${why(rules)}. Add it in the repo's Settings → Rules before Forge works on it`);
  return { full_name: full, url: `https://github.com/${full}.git`, default_branch: branch };
}
