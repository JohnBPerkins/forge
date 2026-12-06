import { duration } from "../core/format";

export type CheckName = "ci-guard" | "paths" | "secret-scan" | "rules" | "check" | "accept";

export interface CheckResult {
  name: CheckName;
  /** The repo folder the check ran on; absent for the ticket's acceptance command. */
  repo?: string;
  ok: boolean;
  /** One line for the PR body or the reason a ticket waits for you. */
  summary: string;
  /** Longer output (e.g. the last lines of a failing command). */
  detail?: string;
  /** How long it took. */
  ms?: number;
  /** Paths that make the PR wait for the owner: always_needs_you paths, or workflows a CI-approved ticket changed. */
  needsReview?: string[];
  /** The repo's commits change CI, which the owner allowed: its push needs the CI credential (Phase 4 task 17). */
  ci?: boolean;
}

/** One line per check, for the PR body, the audit log and the app: name, result, time. */
export function checkLine(c: CheckResult): string {
  return `${c.name}${c.repo !== undefined ? ` (${c.repo})` : ""}: ${c.summary}${c.ms !== undefined ? ` · ${duration(c.ms)}` : ""}`;
}
