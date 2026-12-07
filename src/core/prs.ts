/** Pull requests Forge opened, and whether they're still open on GitHub. */
import type { GitHubClient, PrState } from "../git/github";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { hasOrigin, recordOrigins } from "./provenance";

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

/** How often `forge up` asks GitHub about open PRs. */
export const PR_POLL_MS = 5 * 60_000;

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
    let state: PrState;
    try {
      state = await github.pullRequestState(pr.repo, pr.number);
    } catch (e) {
      errors.push(`${pr.repo}#${pr.number}: ${(e as Error).message}`);
      continue;
    }
    db.transaction(() => {
      db.run("UPDATE prs SET state = ?, checked_at = ? WHERE id = ?", [state, at.toISOString(), pr.id]);
      if (state !== "open") {
        changed++;
        recordEvent(db, { kind: "pr.state", ticketId: pr.ticket_id, runId: pr.run_id, data: { repo: pr.repo, number: pr.number, state } }, at);
      }
    })();
  }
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
