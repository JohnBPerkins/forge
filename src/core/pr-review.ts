/**
 * The owner's decision on a pull request, made in Forge's diff viewer
 * (Phase 4 task 6): Approve, Send back or Reject, with comments on lines.
 *
 * - Approve submits an approving review as the owner, through their own
 *   GitHub sign-in (github-user.ts), so the repo's ruleset counts it. Without
 *   that sign-in there's no approving from Forge.
 * - Send back posts the comments to the PR (as the owner when signed in,
 *   else as the App), and queues the ticket again with the note and the
 *   comments as the note the next agent reads. The next run carries on from
 *   the PR's branch, and its push updates the same PR.
 * - Reject closes the PR, with the note as a comment, and closes the ticket.
 *
 * Each marks the PR's head as reviewed, so "since your last review" starts
 * there next time.
 */
import type { GitHubUserAuth } from "../git/github-user";
import type { GitHubClient, LineComment } from "../git/github";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { loadManifest } from "./manifest";
import { markReviewed, ReviewError, type ReviewDeps } from "./review";
import { refreshPr, setPrState, standingReviews, ticketPrs, type PrRow } from "./prs";
import { getTicket, sendBack, transition, type Ticket } from "./tickets";

export interface PrReviewDeps extends ReviewDeps {
  /** The owner's GitHub sign-in, or null when this Forge has none. */
  user: GitHubUserAuth | null;
}

/** A line comment as the viewer sends it: which PR's repo it's on. */
export interface OwnerComment extends LineComment {
  repo: string;
}

export interface PrDecision {
  action: "approve" | "send_back" | "reject";
  note: string;
  comments: OwnerComment[];
  /** Each repo's head as the owner saw it, so an approval is for what they read. */
  heads?: Record<string, string>;
}

/** The note the next agent reads: the owner's note, then each comment with where it is in the run folder. */
export function reviewNote(note: string, comments: OwnerComment[], dirOf: (repo: string) => string): string {
  const parts: string[] = [];
  if (note.trim() !== "") parts.push(note.trim());
  if (comments.length > 0) {
    parts.push(
      [
        "Comments on the pull request:",
        ...comments.map((c) => {
          const at = c.start_line !== undefined && c.start_line < c.line ? `lines ${c.start_line}-${c.line}` : `line ${c.line}`;
          return `- ${dirOf(c.repo)}/${c.path}, ${at}${c.side === "LEFT" ? " of the old version" : ""}: ${c.body.trim()}`;
        }),
      ].join("\n"),
    );
  }
  return parts.join("\n\n");
}

function checkComment(c: OwnerComment, prs: PrRow[]): void {
  if (!prs.some((p) => p.repo === c.repo)) throw new ReviewError(`a comment is on ${c.repo}, which has no open pull request here`);
  if (typeof c.path !== "string" || c.path === "" || !Number.isInteger(c.line) || c.line < 1 || (c.side !== "LEFT" && c.side !== "RIGHT") || typeof c.body !== "string" || c.body.trim() === "") {
    throw new ReviewError("each comment needs a path, a line, a side and some text");
  }
  if (c.start_line !== undefined && (!Number.isInteger(c.start_line) || c.start_line < 1 || c.start_line > c.line)) throw new ReviewError("a comment's range must start before it ends");
}

function validate(d: PrDecision, prs: PrRow[]): void {
  if (!["approve", "send_back", "reject"].includes(d.action)) throw new ReviewError(`unknown action "${d.action}"`);
  for (const c of d.comments) checkComment(c, prs);
}

// --- Draft comments --------------------------------------------------------
// Kept in state.db until a decision sends them, so they survive a reload and
// show on every device the owner opens the PR on.

export interface Draft extends OwnerComment {
  id: number;
  at: string;
}

interface DraftRow {
  id: number;
  repo: string;
  path: string;
  line: number;
  start_line: number | null;
  side: "LEFT" | "RIGHT";
  body: string;
  at: string;
}

const fromRow = (r: DraftRow): Draft => ({ id: r.id, repo: r.repo, path: r.path, line: r.line, ...(r.start_line !== null && { start_line: r.start_line }), side: r.side, body: r.body, at: r.at });

/** A ticket's unsent comments, oldest first. */
export function listDrafts(db: Db, ticketId: number): Draft[] {
  return db.query<DraftRow, [number]>("SELECT id, repo, path, line, start_line, side, body, at FROM review_drafts WHERE ticket_id = ? ORDER BY id").all(ticketId).map(fromRow);
}

/** Keep a comment until the review is sent. It must be on a line of one of the ticket's open PRs. */
export function addDraft(db: Db, ticketId: number, c: OwnerComment, at: Date = new Date()): Draft {
  checkComment(c, ticketPrs(db, ticketId).filter((p) => p.state === "open"));
  const start = c.start_line !== undefined && c.start_line < c.line ? c.start_line : null;
  const row = db
    .query<DraftRow, [number, string, string, number, number | null, string, string, string]>(
      "INSERT INTO review_drafts (ticket_id, repo, path, line, start_line, side, body, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, repo, path, line, start_line, side, body, at",
    )
    .get(ticketId, c.repo, c.path, c.line, start, c.side, c.body.trim(), at.toISOString())!;
  return fromRow(row);
}

/** Drop one unsent comment. */
export function removeDraft(db: Db, ticketId: number, id: number): void {
  db.run("DELETE FROM review_drafts WHERE ticket_id = ? AND id = ?", [ticketId, id]);
}

/** Carry out the owner's decision on a ticket's open PRs. */
export async function decidePr(deps: PrReviewDeps, ticketId: number, d: PrDecision, login: string): Promise<Ticket> {
  const { db } = deps;
  const t = getTicket(db, ticketId);
  if (t === null) throw new ReviewError(`no ticket ${ticketId}`);
  const prs = ticketPrs(db, ticketId).filter((p) => p.state === "open");
  if (t.state !== "done" || prs.length === 0) throw new ReviewError(`ticket ${ticketId} has no open pull request waiting for you`);
  validate(d, prs);
  if (d.action === "send_back" && t.type === "epic") throw new ReviewError("an epic's pull request holds its tickets' work; send back the ticket that needs changing, or reject it");
  // GitHub's word, not what Forge last saw: a PR merged there since must not be sent back or closed.
  for (const pr of prs) {
    const state = await refreshPr(db, deps.github, pr, deps.now?.() ?? new Date()).catch((e: unknown) => {
      throw new ReviewError(`couldn't check ${pr.repo}#${pr.number} on GitHub, so nothing was done: ${(e as Error).message}`);
    });
    if (state !== "open") throw new ReviewError(`${pr.repo}#${pr.number} was already ${state} on GitHub, so there's nothing to decide here`);
  }

  const token = deps.user === null ? null : await deps.user.token(deps.now?.() ?? new Date());
  if (d.action === "approve" && token === null) {
    throw new ReviewError("approving needs your own GitHub sign-in, so the approval counts as yours: connect it in Settings → Access");
  }
  const event = d.action === "approve" ? "APPROVE" : d.action === "send_back" && token !== null ? "REQUEST_CHANGES" : "COMMENT";
  const body = d.note.trim() !== "" ? d.note.trim() : d.action === "approve" ? "Approved in Forge." : d.action === "send_back" ? "Sent back to the agent from Forge." : "Rejected in Forge.";

  for (const pr of prs) {
    const comments: LineComment[] = d.comments
      .filter((c) => c.repo === pr.repo)
      .map((c) => ({ path: c.path, line: c.line, ...(c.start_line !== undefined && { start_line: c.start_line }), side: c.side, body: c.body }));
    const commit = d.heads?.[pr.repo];
    await deps.github.ownerReview(pr.repo, pr.number, { event, body, comments, ...(commit !== undefined && { commit_id: commit }) }, token);
  }
  // Posted, so no longer drafts: cleared now, so a step below that fails can't send them twice.
  for (const c of d.comments as Partial<Draft>[]) if (typeof c.id === "number") removeDraft(db, ticketId, c.id);
  await markReviewed(deps, ticketId).catch(() => {});
  recordEvent(db, { kind: "pr.reviewed", ticketId, data: { action: d.action, by: login, as: token === null ? "app" : "owner", comments: d.comments.length, prs: prs.map((p) => `${p.repo}#${p.number}`) } });

  if (d.action === "approve") return getTicket(db, ticketId)!;
  if (d.action === "send_back") {
    let repos: { name: string; dir: string }[] = [];
    try {
      repos = loadManifest(deps.home, t.project).repos;
    } catch {}
    return sendBack(db, ticketId, reviewNote(d.note, d.comments, (repo) => repos.find((r) => r.name === repo)?.dir ?? repo.split("/")[1]!));
  }
  for (const pr of prs) await deps.github.closePullRequest(pr.repo, pr.number);
  // The ticket first: a done ticket moves only while its PR is open.
  const closed = transition(db, ticketId, "closed", `Rejected by ${login}`);
  for (const pr of prs) db.run("UPDATE prs SET state = 'closed' WHERE id = ?", [pr.id]);
  return closed;
}

// --- Merging ---------------------------------------------------------------
// The owner's Merge button. Forge checks what the ruleset asks for itself,
// because the owner's admin bypass would let an API merge skip it.

export interface MergeReadiness {
  ready: boolean;
  /** Why not, or what was checked. */
  why: string;
  /** Each PR's head (`repo#number`) as checked, so the merge is of exactly that. */
  heads: Record<string, string>;
}

const CHECK_OK = ["success", "neutral", "skipped"];

/** Whether the PRs may be merged: open, not a draft, no conflicts, approved at their head with no one asking for changes, and every check on GitHub passed. */
export async function mergeReadiness(github: GitHubClient, prs: PrRow[]): Promise<MergeReadiness> {
  const heads: Record<string, string> = {};
  const not: string[] = [];
  const read = async (path: string) => {
    const r = await github.getJson(path);
    if (r.status !== 200 || r.json === null) throw new ReviewError(`couldn't read ${path} on GitHub: HTTP ${r.status}`);
    return r.json;
  };
  for (const pr of prs) {
    const name = `#${pr.number}`;
    const p = (await read(`/repos/${pr.repo}/pulls/${pr.number}`)) as { state?: unknown; merged?: unknown; draft?: unknown; mergeable?: unknown; head?: { sha?: unknown } };
    if (p.merged === true || p.state === "closed") {
      not.push(`${name} is already ${p.merged === true ? "merged" : "closed"}`);
      continue;
    }
    if (typeof p.head?.sha !== "string") throw new ReviewError(`GitHub didn't say what ${pr.repo}#${pr.number}'s head is`);
    const sha = p.head.sha;
    heads[`${pr.repo}#${pr.number}`] = sha;
    if (p.draft === true) not.push(`${name} is a draft`);
    if (p.mergeable === false) not.push(`${name} conflicts with its base branch`);
    else if (p.mergeable !== true) not.push(`GitHub is still working out whether ${name} merges cleanly`);
    const reviews = await standingReviews(github, pr.repo, pr.number).catch((e: unknown) => {
      throw new ReviewError((e as Error).message);
    });
    const changes = reviews.filter((r) => r.state === "CHANGES_REQUESTED").map((r) => r.by);
    if (changes.length > 0) not.push(`${changes.join(", ")} asked for changes on ${name}`);
    else if (!reviews.some((r) => r.state === "APPROVED" && r.commit_id === sha)) not.push(`${name} isn't approved at its latest commit`);
    const runs = ((await read(`/repos/${pr.repo}/commits/${sha}/check-runs?per_page=100`)) as { check_runs?: { name?: unknown; status?: unknown; conclusion?: unknown }[] }).check_runs ?? [];
    const failed = runs.filter((r) => r.status === "completed" && !CHECK_OK.includes(String(r.conclusion))).map((r) => String(r.name));
    const pending = runs.filter((r) => r.status !== "completed").map((r) => String(r.name));
    if (runs.length === 0) not.push(`no checks have reported on ${name} yet`);
    else if (failed.length > 0) not.push(`${failed.join(", ")} failed on ${name}`);
    else if (pending.length > 0) not.push(`waiting for ${pending.join(", ")} on ${name}`);
  }
  return { ready: not.length === 0, why: not.length === 0 ? "approved, and every check passed" : not.join("; "), heads };
}

/** Merge a ticket's open PRs with merge commits, as the owner, once they're ready. Each leaves Needs you as it merges. */
export async function mergePrs(deps: PrReviewDeps, ticketId: number, login: string): Promise<Ticket> {
  const { db } = deps;
  const t = getTicket(db, ticketId);
  if (t === null) throw new ReviewError(`no ticket ${ticketId}`);
  const prs = ticketPrs(db, ticketId).filter((p) => p.state === "open");
  if (t.state !== "done" || prs.length === 0) throw new ReviewError(`ticket ${ticketId} has no open pull request waiting for you`);
  const now = () => deps.now?.() ?? new Date();
  const token = deps.user === null ? null : await deps.user.token(now());
  if (token === null) throw new ReviewError("merging needs your own GitHub sign-in, so the merge is yours: connect it in Settings → Access");
  const r = await mergeReadiness(deps.github, prs);
  if (!r.ready) throw new ReviewError(`not merged: ${r.why}`);
  for (const pr of prs) {
    await deps.github.mergePullRequest(pr.repo, pr.number, r.heads[`${pr.repo}#${pr.number}`]!, token).catch((e: unknown) => {
      throw new ReviewError((e as Error).message);
    });
    db.transaction(() => setPrState(db, pr, "merged", now(), login))();
  }
  return getTicket(db, ticketId)!;
}
