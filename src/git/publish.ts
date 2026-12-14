/**
 * The last step of a run: push each changed repo's `agent/<ticket-id>` branch
 * and open its PR. Only ever called after every check passed.
 */
import { checkLine, ciRepos, needsReview, type ChecksOutcome } from "../checks/index";
import type { Db } from "../core/db";
import { recordEvent } from "../core/events";
import { recordPr } from "../core/prs";
import { ticketArtifacts } from "../core/artifacts";
import type { Brief, ImplementResult } from "../core/result";
import type { Ticket } from "../core/tickets";
import { tokenForUrl, type Credentials } from "./credentials";
import type { GitHubClient, PullRequest } from "./github";
import { git } from "./git";
import { pushBranch } from "./push";
import type { Commit, Workspace, WorkspaceRepo } from "./workspace";

export interface PublishInput {
  db: Db;
  ticket: Ticket;
  ws: Workspace;
  commits: Map<string, Commit[]>;
  result: ImplementResult;
  checks: ChecksOutcome;
  /** Spend for this run in USD, or null when it isn't known. */
  spendUsd: number | null;
  credentials?: Credentials | undefined;
  /** For a repo whose commits change CI with the owner's leave; nothing else uses it (credentials.ts). */
  ciCredentials?: Credentials | undefined;
  github: GitHubClient;
  /** The owner's brief (Phase 4 task 5), at the top of the PR body. */
  brief?: Brief | null;
  /** Called once a repo's branch is pushed, before its PR is opened: Forge records the pushed commits' origins here. */
  onPushed?: (repo: WorkspaceRepo) => void;
}

export interface Published {
  repo: string;
  pr: PullRequest;
}

export async function publish(input: PublishInput): Promise<Published[]> {
  const { db, ticket, ws } = input;
  if (!input.checks.ok) throw new Error("refusing to publish: not every check passed");
  const changed = ws.repos.filter((r) => (input.commits.get(r.dir) ?? []).length > 0);
  if (changed.length === 0) throw new Error("refusing to publish: no commits");

  const ci = ciRepos(input.checks);
  if (ci.length > 0 && input.ciCredentials === undefined) throw new Error("this ticket changes CI, which needs the CI credential (secrets/ci-token), and Forge has none");
  const out: Published[] = [];
  for (const repo of changed) {
    const changesCi = ci.includes(repo.dir);
    await pushBranch(repo, ws.branch, await tokenForUrl(changesCi ? input.ciCredentials : input.credentials, repo.url));
    recordEvent(db, { kind: "push", ticketId: ticket.id, runId: ws.runId, data: { repo: repo.name, branch: ws.branch, ...(changesCi && { ci: true }) } });
    input.onPushed?.(repo);

    const pr = await input.github.createPullRequest({
      repo: repo.name,
      head: ws.branch,
      base: repo.defaultBranch,
      title: ticket.title,
      body: prBody({
        ...input,
        commits: input.commits.get(repo.dir) ?? [],
        others: changed.filter((r) => r !== repo).map((r) => r.name),
        artifacts: ticketArtifacts(db, ticket.id),
      }),
    });
    // Its size, for the focus queue's review-time estimate (Phase 4 task 4).
    const lines = await diffSize(repo.trusted, repo.baseSha, ws.branch);
    db.transaction(() => {
      recordPr(db, { ticketId: ticket.id, runId: ws.runId, repo: repo.name, number: pr.number, url: pr.url });
      recordEvent(db, { kind: "pr", ticketId: ticket.id, runId: ws.runId, data: { repo: repo.name, number: pr.number, url: pr.url, ...(lines !== null && { lines }) } });
    })();
    out.push({ repo: repo.name, pr });
  }
  return out;
}

/** Lines added plus removed between the base and the branch, or null if git can't say. */
export async function diffSize(trusted: string, base: string, branch: string): Promise<number | null> {
  try {
    const stat = await git(trusted, ["diff", "--shortstat", `${base}..refs/heads/${branch}`]);
    const n = (re: RegExp) => Number(re.exec(stat)?.[1] ?? 0);
    return n(/(\d+) insertion/) + n(/(\d+) deletion/);
  } catch {
    return null;
  }
}

export interface PrBodyInput {
  ticket: Ticket;
  ws: Workspace;
  result: ImplementResult;
  checks: ChecksOutcome;
  spendUsd: number | null;
  commits: Commit[];
  /** Other repos changed by the same ticket. */
  others: string[];
  /** What the ticket's agents published (Phase 4 task 7), opened in Forge. */
  artifacts?: { title: string; type: string; version: number }[];
  brief?: Brief | null;
}

/** A brief as PR markdown; the app shows the same four parts. */
export function briefMarkdown(b: Brief): string[] {
  return ["## Brief", "", `**What changed.** ${b.changed}`, "", `**What could break.** ${b.risks}`, "", `**What to check.** ${b.check}`, "", `**Recommendation.** ${b.recommendation}`, ""];
}

export function prBody(i: PrBodyInput): string {
  const review = needsReview(i.checks);
  const lines: string[] = [];
  if (review.length > 0) {
    lines.push(
      "> [!IMPORTANT]",
      `> **Needs your review.** This changes paths the manifest lists under \`always_needs_you\`: ${review.map((p) => `\`${p}\``).join(", ")}. Never merge it automatically.`,
      "",
    );
  }
  lines.push(i.result.summary, "");
  if (i.brief != null) lines.push(...briefMarkdown(i.brief));
  if (i.result.notes !== undefined && i.result.notes.trim() !== "") {
    lines.push("## Notes from the agent", "", i.result.notes.trim(), "");
  }
  lines.push("## Checks Forge ran", "");
  for (const c of i.checks.results) {
    lines.push(`- ${c.ok ? "✅" : "❌"} **${c.name}**${checkLine(c).slice(c.name.length)}`);
  }
  if ((i.artifacts ?? []).length > 0) {
    lines.push("", "## Published by the agent", "", ...i.artifacts!.map((a) => `- ${a.title} (${a.type}${a.version > 1 ? `, version ${a.version}` : ""}): open ticket #${i.ticket.id} in Forge`));
  }
  lines.push("", "## Commits", "");
  for (const c of i.commits) lines.push(`- ${c.sha.slice(0, 12)} ${c.subject}`);
  if (i.others.length > 0) {
    lines.push("", `This ticket also changes ${i.others.map((r) => `\`${r}\``).join(", ")} on \`${i.ws.branch}\`.`);
  }
  lines.push(
    "",
    "---",
    `Ticket ${i.ticket.id} (${i.ticket.project}) · run ${i.ws.runId} · spend ${i.spendUsd === null ? "not recorded" : `$${i.spendUsd.toFixed(2)}`}`,
    "",
    "Opened by Forge. The agent worked in a sandbox with no push access; Forge ran the checks above on its commits and pushed them.",
  );
  return lines.join("\n");
}
