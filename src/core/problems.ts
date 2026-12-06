/**
 * Problems (Phase 3, task 12): things that go wrong and would otherwise be
 * worked around and quietly repeat. Each is a record separate from tickets,
 * grouped by a signature (the kind, the project, and the shape of what went
 * wrong, with numbers, hashes, durations and temp paths taken out), so a
 * repeat adds an occurrence instead of a duplicate. A resolved problem
 * reopens when its signature comes back.
 *
 * Captured where they happen: a failed check, an agent's reported blocker, a
 * limit hit, a reviewer's rejection, the owner's send-back with a note, a
 * merge conflict with an epic's branch, a stuck or interrupted run, and a
 * read-only job that reports to problems. The owner notes others by hand.
 */
import type { Db } from "./db";
import { recordEvent } from "./events";

export type ProblemStatus = "open" | "watching" | "resolved" | "wont_fix";
export const PROBLEM_STATUSES: readonly ProblemStatus[] = ["open", "watching", "resolved", "wont_fix"];

export type ProblemKind = "check" | "blocker" | "limit" | "review" | "sent_back" | "conflict" | "stuck" | "interrupted" | "job" | "noted" | "setup";

export interface Problem {
  id: number;
  signature: string;
  kind: ProblemKind;
  project: string;
  title: string;
  status: ProblemStatus;
  first_seen: string;
  last_seen: string;
  count: number;
  note: string | null;
}

export interface Occurrence {
  id: number;
  problem_id: number;
  at: string;
  ticket_id: number | null;
  run_id: number | null;
  detail: string;
}

export class ProblemError extends Error {
  override name = "ProblemError";
}

const MAX_DETAIL = 4000;

/** The shape of a message: what stays the same when the same thing goes wrong again. */
export function shape(text: string): string {
  return text
    .toLowerCase()
    .replace(/(?:\/private)?\/(?:tmp|var\/folders)\/\S*/g, "<tmp>")
    .replace(/\b[0-9a-f]{7,64}\b/g, "<hash>")
    .replace(/\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|min|minutes)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** The test a check's output says failed, so one test failing again is one problem. Null when it doesn't say. */
export function failingTest(output: string): string | null {
  for (const line of output.split("\n")) {
    const m = /^\s*(?:\(fail\)|✗|×|FAIL|--- FAIL:|not ok \d+ -?)\s+(.+?)(?:\s+\[[\d.]+\s*m?s\])?\s*$/.exec(line);
    if (m !== null) return m[1]!.trim();
  }
  return null;
}

export interface Report {
  kind: ProblemKind;
  project: string;
  title: string;
  /** What makes two occurrences the same problem, beyond the kind and project. Shaped before use. */
  key: string;
  ticketId?: number | null;
  runId?: number | null;
  detail?: string;
}

/** Record an occurrence: a new problem, or one more of an existing one (reopening it if it was resolved). */
export function reportProblem(db: Db, r: Report, at: Date = new Date()): Problem {
  const signature = `${r.kind}|${r.project}|${shape(r.key)}`;
  const now = at.toISOString();
  return db.transaction(() => {
    const existing = db.query<Problem, [string]>("SELECT * FROM problems WHERE signature = ?").get(signature);
    let p: Problem;
    if (existing === null) {
      p = db
        .query<Problem, [string, string, string, string, string, string]>(
          "INSERT INTO problems (signature, kind, project, title, status, first_seen, last_seen) VALUES (?, ?, ?, ?, 'open', ?, ?) RETURNING *",
        )
        .get(signature, r.kind, r.project, r.title.slice(0, 200), now, now) as Problem;
    } else {
      const reopen = existing.status === "resolved";
      p = db
        .query<Problem, [string, number]>(`UPDATE problems SET count = count + 1, last_seen = ?, status = ${reopen ? "'open'" : "status"}, note = ${reopen ? "NULL" : "note"} WHERE id = ? RETURNING *`)
        .get(now, existing.id) as Problem;
      if (reopen) recordEvent(db, { kind: "problem.reopened", data: { problem: p.id, title: p.title } }, at);
    }
    db.run("INSERT INTO problem_occurrences (problem_id, at, ticket_id, run_id, detail) VALUES (?, ?, ?, ?, ?)", [p.id, now, r.ticketId ?? null, r.runId ?? null, (r.detail ?? "").slice(0, MAX_DETAIL)]);
    if (r.ticketId !== undefined && r.ticketId !== null) {
      recordEvent(db, { kind: "problem", ticketId: r.ticketId, ...(r.runId != null && { runId: r.runId }), data: { problem: p.id, title: p.title, count: p.count } }, at);
    }
    return p;
  })();
}

/** Something the owner noticed: a problem of its own, or one more of one they noted before. */
export function noteProblem(db: Db, project: string, title: string, detail: string, at: Date = new Date()): Problem {
  if (title.trim() === "" || title.includes("\n")) throw new ProblemError("title: one line of text");
  return reportProblem(db, { kind: "noted", project, title: title.trim(), key: title, detail }, at);
}

/** Set a problem's status; won't fix needs a reason. */
export function setProblemStatus(db: Db, id: number, status: ProblemStatus, note: string | null, by: string, at: Date = new Date()): Problem {
  if (!PROBLEM_STATUSES.includes(status)) throw new ProblemError(`status: one of ${PROBLEM_STATUSES.join(", ")}`);
  if (status === "wont_fix" && (note === null || note.trim() === "")) throw new ProblemError("won't fix needs a reason");
  const p = db.query<Problem, [string, string | null, number]>("UPDATE problems SET status = ?, note = ? WHERE id = ? RETURNING *").get(status, note?.trim() || null, id);
  if (p === null) throw new ProblemError(`problem ${id} not found`);
  recordEvent(db, { kind: "problem.status", data: { problem: id, status, by, note: p.note } }, at);
  return p;
}

export function listProblems(db: Db): Problem[] {
  return db.query<Problem, []>("SELECT * FROM problems ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'watching' THEN 1 ELSE 2 END, last_seen DESC").all();
}

export function occurrences(db: Db, problemId: number): Occurrence[] {
  return db.query<Occurrence, [number]>("SELECT * FROM problem_occurrences WHERE problem_id = ? ORDER BY id DESC LIMIT 50").all(problemId);
}
