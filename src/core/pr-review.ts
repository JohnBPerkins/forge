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
import type { LineComment } from "../git/github";
import { recordEvent } from "./events";
import { loadManifest } from "./manifest";
import { markReviewed, ReviewError, type ReviewDeps } from "./review";
import { ticketPrs, type PrRow } from "./prs";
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

function validate(d: PrDecision, prs: PrRow[]): void {
  if (!["approve", "send_back", "reject"].includes(d.action)) throw new ReviewError(`unknown action "${d.action}"`);
  for (const c of d.comments) {
    if (!prs.some((p) => p.repo === c.repo)) throw new ReviewError(`a comment is on ${c.repo}, which has no open pull request here`);
    if (typeof c.path !== "string" || c.path === "" || !Number.isInteger(c.line) || c.line < 1 || (c.side !== "LEFT" && c.side !== "RIGHT") || typeof c.body !== "string" || c.body.trim() === "") {
      throw new ReviewError("each comment needs a path, a line, a side and some text");
    }
    if (c.start_line !== undefined && (!Number.isInteger(c.start_line) || c.start_line < 1 || c.start_line > c.line)) throw new ReviewError("a comment's range must start before it ends");
  }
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

  const token = deps.user === null ? null : await deps.user.token(deps.now?.() ?? new Date());
  if (d.action === "approve" && token === null) {
    throw new ReviewError("approving needs your own GitHub sign-in, so the approval counts as yours: connect it in Settings → Access");
  }
  const event = d.action === "approve" ? "APPROVE" : d.action === "send_back" && token !== null ? "REQUEST_CHANGES" : "COMMENT";
  const body = d.note.trim() !== "" ? d.note.trim() : d.action === "approve" ? "Approved in Forge." : d.action === "send_back" ? "Sent back to the agent from Forge." : "Rejected in Forge.";

  for (const pr of prs) {
    const comments = d.comments.filter((c) => c.repo === pr.repo).map(({ repo: _r, ...c }) => c);
    const commit = d.heads?.[pr.repo];
    await deps.github.ownerReview(pr.repo, pr.number, { event, body, comments, ...(commit !== undefined && { commit_id: commit }) }, token);
  }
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
