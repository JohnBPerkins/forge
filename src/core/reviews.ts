/**
 * Review stages (Phase 3, task 6), on the reviewer's model, read-only:
 *
 * - plan review reads the planner's plan before the owner sees it;
 * - code review reads a change once Forge's checks pass, before anything is
 *   pushed, and its comments are posted on the PR.
 *
 * A rejection sends the work back to its stage once, with the reviewer's
 * comments as the note; a second rejection, until the owner sends it back
 * themselves, leaves it waiting for the owner.
 */
import type { Db } from "./db";
import { recordEvent } from "./events";
import { renderShape } from "./plan-shape";
import type { PlannedEpic, PlannedTicket, ReviewResult } from "./result";
import { transition, type Ticket } from "./tickets";
import { reportProblem } from "./problems";
import { git } from "../git/git";
import type { Commit, Workspace } from "../git/workspace";
import type { Review } from "../git/github";

/** How many times a rejected plan or change goes back on its own before the owner decides. */
export const AUTO_RETURNS = 1;
/** Longest diff a code reviewer reads in its prompt. */
export const MAX_DIFF_CHARS = 200_000;

/** Times this ticket's work went back on its own after `stage`'s rejection, since the owner last sent it back. */
export function autoReturns(db: Db, ticketId: number, stage: "plan_review" | "code_review"): number {
  const since = db.query<{ id: number | null }, [number]>("SELECT MAX(id) AS id FROM events WHERE ticket_id = ? AND kind = 'ticket.sent_back'").get(ticketId)?.id ?? 0;
  return (
    db
      .query<{ n: number }, [number, number, string]>("SELECT COUNT(*) AS n FROM events WHERE ticket_id = ? AND id > ? AND kind = 'review.returned' AND json_extract(data, '$.stage') = ?")
      .get(ticketId, since, stage)?.n ?? 0
  );
}

/** A reviewer's verdict and comments, as a note for the next attempt. */
export function reviewNote(who: string, r: ReviewResult): string {
  const lines = [`${who} asked for changes: ${r.summary}`];
  for (const c of r.comments) lines.push(`- ${c.file === null ? "" : `${c.file}${c.line === null ? "" : `:${c.line}`}: `}${c.text}`);
  return lines.join("\n");
}

/**
 * After a rejection: send the ticket back to its stage (it's queued again, with
 * the reviewer's comments as its note), or, if it already went back once, leave
 * it for the owner. Returns the reason the ticket now carries and its state.
 */
export function returnOrWait(db: Db, ticket: Ticket, stage: "plan_review" | "code_review", r: ReviewResult): { state: "queued" | "needs_you"; reason: string } {
  const who = stage === "plan_review" ? "The plan reviewer" : "The code reviewer";
  reportProblem(db, {
    kind: "review",
    project: ticket.project,
    title: `${who} rejected work in ${ticket.project}: ${r.summary.split("\n")[0]!.slice(0, 120)}`,
    key: `${stage} ${r.summary}`,
    ticketId: ticket.id,
    detail: reviewNote(who, r),
  });
  if (autoReturns(db, ticket.id, stage) < AUTO_RETURNS) {
    const reason = `${who.toLowerCase()} asked for changes; trying again with its comments`;
    db.transaction(() => {
      recordEvent(db, { kind: "review.returned", ticketId: ticket.id, data: { stage, summary: r.summary } });
      db.run("UPDATE tickets SET note = ? WHERE id = ?", [reviewNote(who, r), ticket.id]);
      transition(db, ticket.id, "queued", reason);
    })();
    return { state: "queued", reason };
  }
  const reason = `${who.toLowerCase()} rejected it again: ${r.summary}`;
  transition(db, ticket.id, "needs_you", reason);
  return { state: "needs_you", reason };
}

/** A plan as the plan reviewer reads it. */
export function renderPlan(plan: PlannedTicket[]): string {
  const lines = ["## The plan", ""];
  plan.forEach((c, i) => {
    lines.push(`${i + 1}. **${c.title}** (\`${c.key}\`)`);
    if (c.body.trim() !== "") lines.push(...c.body.trim().split("\n").map((l) => `   ${l}`));
    lines.push(`   Paths: ${c.paths.map((p) => `\`${p}\``).join(", ")}`);
    lines.push(`   Acceptance: ${c.accept === null ? "none" : `\`${c.accept}\``}`);
    if (c.depends_on.length > 0) lines.push(`   After: ${c.depends_on.join(", ")}`);
    // Plans made before owner steps have no field.
    if ((c.owner_step ?? null) !== null) lines.push(`   Owner step: ${c.owner_step}`);
    for (const h of c.hosts ?? []) lines.push(`   Network: ${h.host} (${h.why})`);
    if ((c.ci ?? null) !== null) lines.push(`   Changes CI: ${c.ci}`);
  });
  return `${lines.join("\n")}\n\n${renderShape(plan)}`;
}

/** A split as the plan reviewer reads it: each epic's spec and what it waits for. */
export function renderSplit(split: PlannedEpic[]): string {
  const lines = ["## The plan: split into epics", "", "The spec is too big for one epic, so the planner split it into these. Each is planned on its own once the ones it comes after have merged.", ""];
  split.forEach((e, i) => {
    lines.push(`${i + 1}. **${e.title}** (\`${e.key}\`)`);
    lines.push(...e.body.trim().split("\n").map((l) => `   ${l}`));
    if (e.depends_on.length > 0) lines.push(`   After: ${e.depends_on.join(", ")}`);
  });
  return `${lines.join("\n")}\n`;
}

/** The change as the code reviewer reads it: each changed repo's diff, paths from the run folder. */
export async function renderChange(ws: Workspace, commits: Map<string, Commit[]>): Promise<string> {
  const parts: string[] = [];
  for (const repo of ws.repos) {
    if ((commits.get(repo.dir) ?? []).length === 0) continue;
    parts.push(await git(repo.trusted, ["diff", `--src-prefix=a/${repo.dir}/`, `--dst-prefix=b/${repo.dir}/`, `${repo.baseSha}..refs/heads/${ws.branch}`]));
  }
  let diff = parts.join("\n");
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n… (cut at ${MAX_DIFF_CHARS} characters; read the files for the rest)`;
  return `## The change\n\n\`\`\`diff\n${diff.trimEnd()}\n\`\`\`\n`;
}

/** The code reviewer's comments as a GitHub review on one repo's PR: inline where they name a line in that repo. */
export function prReview(dir: string, r: ReviewResult, note: string | null): Review {
  const mine = r.comments.filter((c) => c.file !== null && c.file.startsWith(`${dir}/`));
  const inline = mine.filter((c) => c.line !== null).map((c) => ({ path: c.file!.slice(dir.length + 1), line: c.line!, body: c.text }));
  const general = [...r.comments.filter((c) => c.file === null), ...mine.filter((c) => c.line === null)].map((c) => `- ${c.file === null ? "" : `\`${c.file}\`: `}${c.text}`);
  const body = [`**Forge's code review** (${r.verdict === "approve" ? "approved" : r.verdict ?? "no verdict"}): ${r.summary}`, ...(note === null ? [] : [note]), ...general].join("\n\n");
  return { body, comments: inline };
}
