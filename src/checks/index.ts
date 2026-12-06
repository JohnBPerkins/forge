/**
 * Forge's own checks on an agent's commits, in order, stopping at the first
 * failure: CI-file guard, path policy, secret scan, each changed repo's check
 * command, the ticket's acceptance command. Each result is written to the audit log.
 */
import type { Db } from "../core/db";
import { recordEvent } from "../core/events";
import { ciGuard } from "./ci-guard";
import { pathPolicy, type PathPolicy } from "./path-policy";
import { commandChecks, type CommandCheckInput } from "./command";
import { secretScan } from "./secret-scan";
import { RULES_DIR } from "./rules";
import type { CheckResult } from "./types";

export { checkLine, type CheckResult } from "./types";

export interface ChecksInput extends CommandCheckInput {
  db: Db;
  ticketId: number;
  /** The manifest's never_touch and always_needs_you paths. */
  paths?: PathPolicy;
  /** gitleaks binary; tests can point it elsewhere. */
  gitleaks?: string;
  /** The owner approved this ticket to change CI (Phase 4 task 17). */
  ciAllowed?: boolean;
}

export interface ChecksOutcome {
  ok: boolean;
  results: CheckResult[];
}

/** Every always_needs_you path the commits touch, as `<repo>/<path>`. */
export function needsReview(o: ChecksOutcome): string[] {
  return o.results.flatMap((r) => (r.needsReview ?? []).map((p) => `${r.repo}/${p}`));
}

/** The repos whose commits change CI with the owner's leave: their push needs the CI credential. */
export function ciRepos(o: ChecksOutcome): string[] {
  return o.results.filter((r) => r.name === "ci-guard" && r.ci === true && r.repo !== undefined).map((r) => r.repo!);
}

export async function runChecks(input: ChecksInput): Promise<ChecksOutcome> {
  const results: CheckResult[] = [];
  const record = (r: CheckResult) => {
    results.push(r);
    recordEvent(input.db, { kind: "check", ticketId: input.ticketId, runId: input.ws.runId, data: { ...r } });
  };
  const changed = input.ws.repos.filter((r) => (input.commits.get(r.dir) ?? []).length > 0);
  const onSandbox = (kind: string, name: string) =>
    recordEvent(input.db, { kind, ticketId: input.ticketId, runId: input.ws.runId, data: { name } });

  const timed = async (check: Promise<CheckResult>, started = performance.now()): Promise<CheckResult> => {
    const r = await check;
    return { ...r, ms: Math.round(performance.now() - started) };
  };
  for (const repo of changed) {
    const r = await timed(ciGuard(repo, input.ws.branch, input.ciAllowed === true));
    record(r);
    if (!r.ok) return { ok: false, results };
  }
  for (const repo of changed) {
    // A repo's architecture rules are always the owner's to change (task 13).
    const policy = input.paths ?? { never_touch: [], always_needs_you: [] };
    const r = await timed(pathPolicy(repo, input.ws.branch, { ...policy, always_needs_you: [...policy.always_needs_you, `${RULES_DIR}/`] }));
    record(r);
    if (!r.ok) return { ok: false, results };
  }
  for (const repo of changed) {
    const r = await timed(secretScan(repo, input.ws.branch, input.gitleaks));
    record(r);
    if (!r.ok) return { ok: false, results };
  }
  const cmd = await commandChecks({ onSandbox, ...input }, record);
  return { ok: cmd.every((r) => r.ok), results };
}
