/** Opening pull requests. Behind an interface so tests use a fake. */

export interface PullRequestInput {
  /** `owner/repo`. */
  repo: string;
  /** Branch with the changes, e.g. `agent/42`. */
  head: string;
  /** Branch to merge into, e.g. `main`. */
  base: string;
  title: string;
  body: string;
}

export interface PullRequest {
  number: number;
  url: string;
}

export interface GitHubClient {
  /** Open a PR, or return the open one for the same head if there already is one. */
  createPullRequest(input: PullRequestInput): Promise<PullRequest>;
}

export class GitHubError extends Error {
  override name = "GitHubError";
}

export class FetchGitHubClient implements GitHubClient {
  constructor(
    private readonly token: string,
    private readonly api = "https://api.github.com",
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const res = await fetch(`${this.api}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "forge",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  async createPullRequest(input: PullRequestInput): Promise<PullRequest> {
    const [owner] = input.repo.split("/");
    const created = await this.call("POST", `/repos/${input.repo}/pulls`, {
      title: input.title,
      head: input.head,
      base: input.base,
      body: input.body,
    });
    if (created.status === 201) return toPr(created.json);

    if (created.status === 422) {
      const q = new URLSearchParams({ head: `${owner}:${input.head}`, base: input.base, state: "open" });
      const open = await this.call("GET", `/repos/${input.repo}/pulls?${q}`);
      if (open.status === 200 && Array.isArray(open.json) && open.json.length > 0) return toPr(open.json[0]);
    }
    const message = (created.json as { message?: unknown } | null)?.message;
    throw new GitHubError(`opening a PR on ${input.repo} failed: HTTP ${created.status}${typeof message === "string" ? ` ${message}` : ""}`);
  }
}

function toPr(json: unknown): PullRequest {
  const pr = json as { number?: unknown; html_url?: unknown };
  if (typeof pr.number !== "number" || typeof pr.html_url !== "string") {
    throw new GitHubError("GitHub returned a pull request without a number or URL");
  }
  return { number: pr.number, url: pr.html_url };
}

/** Records requests and hands out PR numbers, for tests. */
export class FakeGitHubClient implements GitHubClient {
  readonly requests: PullRequestInput[] = [];

  async createPullRequest(input: PullRequestInput): Promise<PullRequest> {
    this.requests.push(input);
    const number = this.requests.length;
    return { number, url: `https://github.com/${input.repo}/pull/${number}` };
  }
}
