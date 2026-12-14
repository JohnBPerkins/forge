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
  /** A merged PR's commit on its base branch (`merge_commit_sha`): the squash commit, for a squash merge; null if GitHub has none. */
  mergeCommit(repo: string, number: number): Promise<string | null>;
  /** A GET on the REST API, e.g. `/repos/you/site`, for the repo check. */
  getJson(path: string): Promise<{ status: number; json: unknown }>;
  /** Post a review that only comments (never approves): a body, and comments on lines of the PR's diff. */
  commentReview(repo: string, number: number, review: Review): Promise<void>;
  /**
   * The owner's review from Forge's diff viewer (Phase 4 task 6). With the
   * owner's own token it's submitted as them, which an approval needs; without
   * one it can only comment, as the App.
   */
  ownerReview(repo: string, number: number, review: OwnerReview, userToken: string | null): Promise<void>;
  /** Close a PR without merging it, as the App. */
  closePullRequest(repo: string, number: number): Promise<void>;
  /**
   * Merge a PR with a merge commit, as the owner: only ever with their own
   * token, never the App's, so the App can't merge. GitHub refuses if the
   * head is no longer `sha`.
   */
  mergePullRequest(repo: string, number: number, sha: string, userToken: string): Promise<void>;
}

/** A comment on a line or range of a PR's diff: `side` LEFT for the old version's lines, RIGHT for the new. */
export interface LineComment {
  path: string;
  line: number;
  /** The range's first line, for a comment on several lines. */
  start_line?: number;
  side: "LEFT" | "RIGHT";
  body: string;
}

export interface OwnerReview {
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  body: string;
  comments: LineComment[];
  /** The head the owner reviewed; the review is attached to it. */
  commit_id?: string;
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

  /** Every call is about one repo, `/repos/<owner>/<repo>/...`, and uses that repo's token, or the owner's when given. */
  private async call(method: string, path: string, body?: unknown, userToken?: string): Promise<{ status: number; json: unknown }> {
    const repo = /^\/repos\/([^/]+\/[^/?]+)/.exec(path)?.[1];
    if (repo === undefined) throw new GitHubError(`${path} isn't about a repo`);
    const res = await fetch(`${this.api}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${userToken ?? (await this.credentials.token(repo))}`,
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

  async ownerReview(repo: string, number: number, review: OwnerReview, userToken: string | null): Promise<void> {
    if (userToken === null && review.event !== "COMMENT") throw new GitHubError("only the owner's own GitHub sign-in can approve or request changes");
    const post = (body: string, comments: LineComment[]) =>
      this.call(
        "POST",
        `/repos/${repo}/pulls/${number}/reviews`,
        {
          event: review.event,
          body,
          ...(review.commit_id !== undefined && { commit_id: review.commit_id }),
          comments: comments.map((c) => ({ path: c.path, line: c.line, side: c.side, body: c.body, ...(c.start_line !== undefined && c.start_line < c.line && { start_line: c.start_line, start_side: c.side }) })),
        },
        userToken ?? undefined,
      );
    let r = await post(review.body, review.comments);
    // A comment GitHub won't place (a line outside the diff) goes in the review's body instead.
    if (r.status === 422 && review.comments.length > 0) r = await post(`${review.body}\n\n${review.comments.map((c) => `- \`${c.path}:${c.start_line !== undefined ? `${c.start_line}-` : ""}${c.line}\`: ${c.body}`).join("\n")}`.trim(), []);
    if (r.status !== 200) {
      const message = (r.json as { message?: unknown } | null)?.message;
      throw new GitHubError(`submitting your review on ${repo}#${number} failed: HTTP ${r.status}${typeof message === "string" ? ` ${message}` : ""}`);
    }
  }

  async closePullRequest(repo: string, number: number): Promise<void> {
    const r = await this.call("PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" });
    if (r.status !== 200) throw new GitHubError(`closing ${repo}#${number} failed: HTTP ${r.status}`);
  }

  async mergePullRequest(repo: string, number: number, sha: string, userToken: string): Promise<void> {
    if (userToken === "") throw new GitHubError("only the owner's own GitHub sign-in can merge");
    const r = await this.call("PUT", `/repos/${repo}/pulls/${number}/merge`, { merge_method: "merge", sha }, userToken);
    if (r.status !== 200) {
      const message = (r.json as { message?: unknown } | null)?.message;
      throw new GitHubError(`merging ${repo}#${number} failed: HTTP ${r.status}${typeof message === "string" ? ` ${message}` : ""}`);
    }
  }

  async pullRequestState(repo: string, number: number): Promise<PrState> {
    const r = await this.call("GET", `/repos/${repo}/pulls/${number}`);
    const pr = r.json as { state?: unknown; merged?: unknown } | null;
    if (r.status !== 200 || pr === null) throw new GitHubError(`reading ${repo}#${number} failed: HTTP ${r.status}`);
    return pr.merged === true ? "merged" : pr.state === "closed" ? "closed" : "open";
  }

  async mergeCommit(repo: string, number: number): Promise<string | null> {
    const r = await this.call("GET", `/repos/${repo}/pulls/${number}`);
    const pr = r.json as { merge_commit_sha?: unknown } | null;
    if (r.status !== 200 || pr === null) throw new GitHubError(`reading ${repo}#${number}'s merge commit failed: HTTP ${r.status}`);
    return typeof pr.merge_commit_sha === "string" && pr.merge_commit_sha !== "" ? pr.merge_commit_sha : null;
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
  readonly ownerReviews: { repo: string; number: number; review: OwnerReview; as: "owner" | "app" }[] = [];
  readonly closed: string[] = [];
  /** Merge commits by `repo#number`; anything not listed has none. */
  readonly mergeCommits = new Map<string, string>();
  /** Errors mergeCommit throws by `repo#number`, to stand for GitHub failing. */
  readonly mergeCommitErrors = new Map<string, Error>();

  async commentReview(repo: string, number: number, review: Review): Promise<void> {
    this.reviews.push({ repo, number, review });
  }

  async ownerReview(repo: string, number: number, review: OwnerReview, userToken: string | null): Promise<void> {
    if (userToken === null && review.event !== "COMMENT") throw new GitHubError("only the owner's own GitHub sign-in can approve or request changes");
    this.ownerReviews.push({ repo, number, review, as: userToken === null ? "app" : "owner" });
  }

  async closePullRequest(repo: string, number: number): Promise<void> {
    this.closed.push(`${repo}#${number}`);
    this.states.set(`${repo}#${number}`, "closed");
  }

  readonly merged: { repo: string; number: number; sha: string }[] = [];

  async mergePullRequest(repo: string, number: number, sha: string, userToken: string): Promise<void> {
    if (userToken === "") throw new GitHubError("only the owner's own GitHub sign-in can merge");
    this.merged.push({ repo, number, sha });
    this.states.set(`${repo}#${number}`, "merged");
  }

  async getJson(path: string): Promise<{ status: number; json: unknown }> {
    return this.responses.has(path) ? { status: 200, json: this.responses.get(path) } : { status: 404, json: { message: "Not Found" } };
  }

  async mergeCommit(repo: string, number: number): Promise<string | null> {
    const error = this.mergeCommitErrors.get(`${repo}#${number}`);
    if (error !== undefined) throw error;
    return this.mergeCommits.get(`${repo}#${number}`) ?? null;
  }

  async pullRequestState(repo: string, number: number): Promise<PrState> {
    return this.states.get(`${repo}#${number}`) ?? "open";
  }

  async createPullRequest(input: PullRequestInput): Promise<PullRequest> {
    // As GitHub does: the open PR for the same head, if there is one.
    const earlier = this.requests.findIndex((r, i) => r.repo === input.repo && r.head === input.head && (this.states.get(`${r.repo}#${i + 1}`) ?? "open") === "open");
    this.requests.push(input);
    const number = earlier >= 0 ? earlier + 1 : this.requests.length;
    return { number, url: `https://github.com/${input.repo}/pull/${number}` };
  }
}
