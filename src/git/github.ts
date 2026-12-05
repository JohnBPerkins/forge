/** Opening pull requests. Behind an interface so tests use a fake. */
import type { Credentials } from "./credentials";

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

export type PrState = "open" | "merged" | "closed";

export interface GitHubClient {
  /** Open a PR, or return the open one for the same head if there already is one. */
  createPullRequest(input: PullRequestInput): Promise<PullRequest>;
  /** Whether a PR is open, merged, or closed without merging. */
  pullRequestState(repo: string, number: number): Promise<PrState>;
  /** A GET on the REST API, e.g. `/repos/you/site`, for the repo check. */
  getJson(path: string): Promise<{ status: number; json: unknown }>;
  /** Post a review that only comments (never approves): a body, and comments on lines of the PR's diff. */
  commentReview(repo: string, number: number, review: Review): Promise<void>;
}

export interface Review {
  body: string;
  /** `path` within the repo; `line` in the PR's new version of the file. */
  comments: { path: string; line: number; body: string }[];
}

export class GitHubError extends Error {
  override name = "GitHubError";
}

export class FetchGitHubClient implements GitHubClient {
  constructor(
    private readonly credentials: Credentials,
    private readonly api = "https://api.github.com",
  ) {}

  /** Every call is about one repo, `/repos/<owner>/<repo>/...`, and uses that repo's token. */
  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const repo = /^\/repos\/([^/]+\/[^/?]+)/.exec(path)?.[1];
    if (repo === undefined) throw new GitHubError(`${path} isn't about a repo`);
    const res = await fetch(`${this.api}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await this.credentials.token(repo)}`,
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

  getJson(path: string): Promise<{ status: number; json: unknown }> {
    return this.call("GET", path);
  }

  async commentReview(repo: string, number: number, review: Review): Promise<void> {
    const post = (body: string, comments: Review["comments"]) =>
      this.call("POST", `/repos/${repo}/pulls/${number}/reviews`, { event: "COMMENT", body, comments: comments.map((c) => ({ path: c.path, line: c.line, side: "RIGHT", body: c.body })) });
    let r = await post(review.body, review.comments);
    // GitHub refuses a comment on a line outside the diff; then every comment goes in the review's body instead.
    if (r.status === 422 && review.comments.length > 0) r = await post(`${review.body}\n\n${review.comments.map((c) => `- \`${c.path}:${c.line}\`: ${c.body}`).join("\n")}`, []);
    if (r.status !== 200) throw new GitHubError(`posting a review on ${repo}#${number} failed: HTTP ${r.status}`);
  }

  async pullRequestState(repo: string, number: number): Promise<PrState> {
    const r = await this.call("GET", `/repos/${repo}/pulls/${number}`);
    const pr = r.json as { state?: unknown; merged?: unknown } | null;
    if (r.status !== 200 || pr === null) throw new GitHubError(`reading ${repo}#${number} failed: HTTP ${r.status}`);
    return pr.merged === true ? "merged" : pr.state === "closed" ? "closed" : "open";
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
  /** PR states by `repo#number`; anything not listed is open. */
  readonly states = new Map<string, PrState>();
  /** Answers for getJson by path; anything not listed is a 404. */
  readonly responses = new Map<string, unknown>();
  readonly reviews: { repo: string; number: number; review: Review }[] = [];

  async commentReview(repo: string, number: number, review: Review): Promise<void> {
    this.reviews.push({ repo, number, review });
  }

  async getJson(path: string): Promise<{ status: number; json: unknown }> {
    return this.responses.has(path) ? { status: 200, json: this.responses.get(path) } : { status: 404, json: { message: "Not Found" } };
  }

  async pullRequestState(repo: string, number: number): Promise<PrState> {
    return this.states.get(`${repo}#${number}`) ?? "open";
  }

  async createPullRequest(input: PullRequestInput): Promise<PullRequest> {
    this.requests.push(input);
    const number = this.requests.length;
    return { number, url: `https://github.com/${input.repo}/pull/${number}` };
  }
}
