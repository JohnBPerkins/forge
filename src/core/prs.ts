/** Pull requests Forge opened, and whether they're still open on GitHub. */
import type { GitHubClient, PrState } from "../git/github";
import type { Db } from "./db";
import { recordEvent, ticketEvents } from "./events";
import { hasOrigin, recordOrigins } from "./provenance";
import { allPrsMerged, getTicket, transition } from "./tickets";

export interface PrRow {
  id: number;
  ticket_id: number;
  run_id: number;
  repo: string;
  number: number;
  url: string;
  state: PrState;
  checked_at: string | null;
}

export function recordPr(db: Db, pr: { ticketId: number; runId: number; repo: string; number: number; url: string }): void {
  db.run(
    `INSERT INTO prs (ticket_id, run_id, repo, number, url, state) VALUES (?, ?, ?, ?, ?, 'open')
     ON CONFLICT (repo, number) DO UPDATE SET ticket_id = excluded.ticket_id, run_id = excluded.run_id, url = excluded.url, state = 'open'`,
    [pr.ticketId, pr.runId, pr.repo, pr.number, pr.url],
  );
}

export function ticketPrs(db: Db, ticketId: number): PrRow[] {
  return db.query<PrRow, [number]>("SELECT * FROM prs WHERE ticket_id = ? ORDER BY id").all(ticketId);
}

export function allPrs(db: Db): PrRow[] {
  return db.query<PrRow, []>("SELECT * FROM prs ORDER BY id").all();
}

/** How often `forge up` asks GitHub about open PRs. Often enough that a merge on GitHub leaves Needs you within a minute. */
export const PR_POLL_MS = 60_000;

/**
 * Ask GitHub about one open PR and record what changed: merged or closed,
 * or an approval given on GitHub. Throws if GitHub won't answer; the PR then
 * stays open and is tried again.
 */
export async function refreshPr(db: Db, github: GitHubClient, pr: PrRow, at: Date = new Date()): Promise<PrState> {
  const state = await github.pullRequestState(pr.repo, pr.number);
  const approvals = state === "open" ? (await standingReviews(github, pr.repo, pr.number).catch(() => [])).filter((r) => r.state === "APPROVED") : [];
  db.transaction(() => {
    // Another check (the poll, the app coming back, a merge from Forge) may have settled it meanwhile.
    if (db.query<{ state: PrState }, [number]>("SELECT state FROM prs WHERE id = ?").get(pr.id)?.state !== "open") return;
    if (state !== "open") {
      setPrState(db, pr, state, at);
      return;
    }
    db.run("UPDATE prs SET checked_at = ? WHERE id = ?", [at.toISOString(), pr.id]);
    const seen = new Set(ticketEvents(db, pr.ticket_id).flatMap((e) => (e.kind === "pr.approved" ? [e.data.review] : [])));
    for (const a of approvals) {
      if (!seen.has(a.review)) recordEvent(db, { kind: "pr.approved", ticketId: pr.ticket_id, data: { repo: pr.repo, number: pr.number, review: a.review, by: a.by, submitted_at: a.submitted_at } }, at);
    }
  })();
  return state;
}

/** Record that an open PR merged or closed, and settle its ticket. Call inside a transaction. */
export function setPrState(db: Db, pr: PrRow, state: Exclude<PrState, "open">, at: Date, by?: string): void {
  if (db.query<{ state: PrState }, [number]>("SELECT state FROM prs WHERE id = ?").get(pr.id)?.state !== "open") return;
  db.run("UPDATE prs SET state = ?, checked_at = ? WHERE id = ?", [state, at.toISOString(), pr.id]);
  recordEvent(db, { kind: "pr.state", ticketId: pr.ticket_id, runId: pr.run_id, data: { repo: pr.repo, number: pr.number, state, ...(by !== undefined && { by }) } }, at);
  settleMerged(db, pr.ticket_id, at);
}

/**
 * Ask GitHub about each open PR and record any that were merged or closed.
 * A PR GitHub won't answer for stays open and is tried again next time.
 *
 * For a merged PR, its merge commit (for a squash merge, the only sha on the
 * default branch) is recorded as a `pr_merge` origin for blame. If GitHub
 * won't say what it is, the state change stands and the lookup is tried again
 * on the next poll, for every merged PR that has no pr_merge row yet.
 */
export async function refreshPrs(db: Db, github: GitHubClient, at: Date = new Date()): Promise<{ changed: number; errors: string[] }> {
  const open = db.query<PrRow, []>("SELECT * FROM prs WHERE state = 'open' ORDER BY id").all();
  let changed = 0;
  const errors: string[] = [];
  for (const pr of open) {
    try {
      if ((await refreshPr(db, github, pr, at)) !== "open") changed++;
    } catch (e) {
      errors.push(`${pr.repo}#${pr.number}: ${(e as Error).message}`);
    }
  }
  // Tickets whose PRs had merged before Forge settled them on a merge.
  const unsettled = db
    .query<{ id: number }, []>("SELECT DISTINCT ticket_id AS id FROM prs p JOIN tickets t ON t.id = p.ticket_id WHERE p.state = 'merged' AND t.state IN ('queued', 'needs_you', 'failed', 'parked')")
    .all();
  for (const { id } of unsettled) db.transaction(() => settleMerged(db, id, at))();
  const merged = db.query<PrRow, []>("SELECT * FROM prs WHERE state = 'merged' ORDER BY id").all();
  for (const pr of merged) {
    if (hasOrigin(db, { repo: pr.repo, ticketId: pr.ticket_id, runId: pr.run_id, kind: "pr_merge" })) continue;
    try {
      const sha = await github.mergeCommit(pr.repo, pr.number);
      // Not known yet: asked again next time.
      if (sha === null) continue;
      // An epic's PR is recorded against the epic ticket, so its merge commit maps to the epic.
      recordOrigins(db, { repo: pr.repo, shas: [sha], ticketId: pr.ticket_id, runId: pr.run_id, kind: "pr_merge" }, at);
    } catch (e) {
      errors.push(`${pr.repo}#${pr.number}: merge commit: ${(e as Error).message}`);
    }
  }
  return { changed, errors };
}

/**
 * A ticket whose PRs have all merged on GitHub is done, whatever it was
 * waiting on: the owner took its work. One that's running is left alone.
 */
function settleMerged(db: Db, ticketId: number, at: Date): void {
  const t = getTicket(db, ticketId);
  if (t === null || !["queued", "needs_you", "failed", "parked"].includes(t.state) || !allPrsMerged(db, ticketId)) return;
  transition(db, ticketId, "done", "its pull request was merged on GitHub", at);
}

/** Where one reviewer stands on a PR, from their latest review that counts. */
export interface StandingReview {
  /** GitHub's review id, so each approval is recorded once. */
  review: number;
  by: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED";
  submitted_at: string;
  /** The head the review was given on. */
  commit_id: string | null;
}

/**
 * Each reviewer's latest approving, change-requesting or dismissed review on
 * GitHub. Comments don't change where a reviewer stands. Throws if GitHub
 * won't answer.
 */
export async function standingReviews(github: GitHubClient, repo: string, number: number): Promise<StandingReview[]> {
  const r = await github.getJson(`/repos/${repo}/pulls/${number}/reviews?per_page=100`);
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`reading the reviews on ${repo}#${number} failed: HTTP ${r.status}`);
  const latest = new Map<string, StandingReview>();
  for (const x of r.json as { id?: unknown; state?: unknown; submitted_at?: unknown; commit_id?: unknown; user?: { login?: unknown } | null }[]) {
    if (typeof x.id !== "number" || typeof x.user?.login !== "string" || typeof x.submitted_at !== "string") continue;
    if (x.state !== "APPROVED" && x.state !== "CHANGES_REQUESTED" && x.state !== "DISMISSED") continue;
    // In the same form as Forge's own times, so the two compare.
    latest.set(x.user.login, { review: x.id, by: x.user.login, state: x.state, submitted_at: new Date(x.submitted_at).toISOString(), commit_id: typeof x.commit_id === "string" ? x.commit_id : null });
  }
  return [...latest.values()];
}
