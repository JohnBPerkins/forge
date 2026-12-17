/**
 * Which ticket and run produced each commit Forge pushed or merged, for
 * Forge-aware blame: a sha maps to its ticket, run, epic, brief and spec.
 */
import type { Db } from "./db";

/** agent: a commit an agent made, once Forge pushed it. epic_merge: a child merged into its epic's branch. pr_merge: a PR's commit on the default branch. */
export type OriginKind = "agent" | "epic_merge" | "pr_merge";

export interface OriginInput {
  /** `owner/repo`. */
  repo: string;
  shas: readonly string[];
  ticketId: number;
  runId: number | null;
  kind: OriginKind;
}

export interface Origin {
  repo: string;
  sha: string;
  ticket: number;
  run: number | null;
  kind: OriginKind;
  at: string;
  /** The ticket's epic (its parent), if it has one. */
  epic: number | null;
  /** The ticket's latest run with a `brief` event, if any. */
  briefRunId: number | null;
  /** The ticket whose spec or plan applies: the ticket itself, or its epic when only the epic has one. */
  specTicketId: number;
  /** For an epic's ticket (a merged epic PR), its children, whose work these lines hold. */
  children: number[];
}

/** Record where commits came from; a sha already recorded with the same kind keeps its first origin. */
export function recordOrigins(db: Db, o: OriginInput, at: Date = new Date()): void {
  if (o.shas.length === 0) return;
  const insert = db.prepare("INSERT OR IGNORE INTO commit_origins (repo, sha, ticket_id, run_id, kind, at) VALUES (?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    for (const sha of o.shas) insert.run(o.repo, sha, o.ticketId, o.runId, o.kind, at.toISOString());
  })();
}

/** Whether a commit of this kind is recorded for a ticket's run in a repo: for a merged PR, whether its merge commit is. */
export function hasOrigin(db: Db, o: { repo: string; ticketId: number; runId: number | null; kind: OriginKind }): boolean {
  return db.query("SELECT 1 FROM commit_origins WHERE repo = ? AND ticket_id = ? AND run_id IS ? AND kind = ? LIMIT 1").get(o.repo, o.ticketId, o.runId, o.kind) !== null;
}

/** Where a commit came from, or null when Forge has no record of it. */
export function originOf(db: Db, repo: string, sha: string): Origin | null {
  return originsOf(db, repo, [sha]).get(sha) ?? null;
}

/** The most specific first, when one sha has several origins (a fast-forward epic merge is also the agent's commit). */
const PRIORITY: Record<OriginKind, number> = { agent: 0, epic_merge: 1, pr_merge: 2 };

interface Row {
  sha: string;
  ticket_id: number;
  run_id: number | null;
  kind: OriginKind;
  at: string;
}

interface TicketInfo {
  epic: number | null;
  briefRunId: number | null;
  specTicketId: number;
  children: number[];
}

/** originOf for many shas at once, for blame: only the shas Forge knows are in the map. */
export function originsOf(db: Db, repo: string, shas: readonly string[]): Map<string, Origin> {
  const out = new Map<string, Origin>();
  const unique = [...new Set(shas)];
  const rows: Row[] = [];
  // SQLite limits a statement's parameters; 500 at a time keeps well under it.
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    rows.push(
      ...db
        .query<Row, string[]>(`SELECT sha, ticket_id, run_id, kind, at FROM commit_origins WHERE repo = ? AND sha IN (${chunk.map(() => "?").join(", ")})`)
        .all(repo, ...chunk),
    );
  }
  const best = new Map<string, Row>();
  for (const r of rows) {
    const had = best.get(r.sha);
    if (had === undefined || PRIORITY[r.kind] < PRIORITY[had.kind]) best.set(r.sha, r);
  }
  const tickets = new Map<number, TicketInfo>();
  for (const [sha, r] of best) {
    let info = tickets.get(r.ticket_id);
    if (info === undefined) {
      info = ticketInfo(db, r.ticket_id);
      tickets.set(r.ticket_id, info);
    }
    out.set(sha, { repo, sha, ticket: r.ticket_id, run: r.run_id, kind: r.kind, at: r.at, ...info });
  }
  return out;
}

function ticketInfo(db: Db, ticketId: number): TicketInfo {
  const t = db.query<{ parent_id: number | null; spec: string | null; plan: string | null }, [number]>("SELECT parent_id, spec, plan FROM tickets WHERE id = ?").get(ticketId);
  const epic = t?.parent_id ?? null;
  const brief = db
    .query<{ run_id: number }, [number]>("SELECT run_id FROM events WHERE ticket_id = ? AND kind = 'brief' AND run_id IS NOT NULL ORDER BY id DESC LIMIT 1")
    .get(ticketId);
  const own = t != null && (t.spec !== null || t.plan !== null);
  const children = db.query<{ id: number }, [number]>("SELECT id FROM tickets WHERE parent_id = ? ORDER BY id").all(ticketId).map((c) => c.id);
  return { epic, briefRunId: brief?.run_id ?? null, specTicketId: own || epic === null ? ticketId : epic, children };
}

/**
 * A run's head in each repo it pushed: the last of its agent commits, which
 * are recorded oldest first. Empty for a run that pushed nothing.
 */
export function runHeads(db: Db, runId: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of db.query<{ repo: string; sha: string }, [number]>("SELECT repo, sha FROM commit_origins WHERE run_id = ? AND kind = 'agent' ORDER BY rowid").all(runId)) out[r.repo] = r.sha;
  return out;
}
