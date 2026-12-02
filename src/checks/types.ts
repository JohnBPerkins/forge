export type CheckName = "ci-guard" | "secret-scan" | "check" | "accept";

export interface CheckResult {
  name: CheckName;
  /** The repo folder the check ran on; absent for the ticket's acceptance command. */
  repo?: string;
  ok: boolean;
  /** One line for the PR body or the reason a ticket waits for you. */
  summary: string;
  /** Longer output (e.g. the last lines of a failing command). */
  detail?: string;
}
