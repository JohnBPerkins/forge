/**
 * Sign in again (Phase 4 task 1). Raising a limit or loosening a permission
 * needs the owner's passphrase within the last few minutes, on top of their
 * Tailscale identity. A grant is per login and lives in Forge's memory, so a
 * restart asks again.
 */
import type { Manifest } from "../core/manifest";

export const STEP_UP_MS = 5 * 60_000;
/** Wrong passphrases in a row before sign-in waits a minute. */
export const MAX_TRIES = 5;
const LOCKOUT_MS = 60_000;

/** A change that needs signing in again; the app asks for the passphrase and tries again. */
export class StepUpRequired extends Error {
  override name = "StepUpRequired";
  constructor(readonly what: string) {
    super(`${what} needs you to sign in again`);
  }
}

export class StepUp {
  private readonly grants = new Map<string, number>();
  private readonly misses = new Map<string, { n: number; until: number }>();

  /** When this login's grant runs out, or null without one. */
  until(login: string, now: number): number | null {
    const t = this.grants.get(login);
    return t !== undefined && t > now ? t : null;
  }

  /** Throw StepUpRequired unless this login signed in again within STEP_UP_MS. */
  require(login: string, now: number, what: string): void {
    if (this.until(login, now) === null) throw new StepUpRequired(what);
  }

  /** Check a passphrase attempt: a grant if `ok`, a miss otherwise. Null when locked out for a while. */
  attempt(login: string, ok: () => boolean, now: number): boolean | null {
    const m = this.misses.get(login);
    if (m !== undefined && m.until > now) return null;
    if (ok()) {
      this.misses.delete(login);
      this.grants.set(login, now + STEP_UP_MS);
      return true;
    }
    const n = (m?.n ?? 0) + 1;
    this.misses.set(login, { n: n >= MAX_TRIES ? 0 : n, until: n >= MAX_TRIES ? now + LOCKOUT_MS : 0 });
    return false;
  }
}

const added = (a: readonly string[], b: readonly string[]) => b.filter((x) => !a.includes(x));

/**
 * What an edit to a project's manifest raises or loosens, in words; [] when it
 * only tightens or changes nothing that matters here. A new project counts:
 * it gives agents its repos.
 */
export function loosens(before: Manifest | null, after: Manifest): string[] {
  if (before === null) return ["a new project"];
  const out: string[] = [];
  const raised = (name: string, a: number | null, b: number | null) => {
    // A cap taken away (number to none) is the biggest raise of all.
    if ((a !== null && b === null) || (a !== null && b !== null && b > a)) out.push(`raises ${name}`);
  };
  const l = (k: keyof Manifest["limits"]) => raised(k, before.limits[k], after.limits[k]);
  for (const k of ["spend_per_run_usd", "minutes_per_run", "spend_per_day_usd", "spend_per_month_usd", "spend_per_epic_usd", "child_tickets_per_epic", "ticket_depth"] as const) l(k);
  raised("max_agents", before.concurrency.max_agents, after.concurrency.max_agents);
  const repos = added(before.repos.map((r) => r.name), after.repos.map((r) => r.name));
  if (repos.length > 0) out.push(`adds repos ${repos.join(", ")}`);
  const egress = added(before.egress, after.egress);
  if (egress.length > 0) out.push(`lets sandboxes reach ${egress.join(", ")}`);
  const docs = added(before.docs, after.docs);
  if (docs.length > 0) out.push(`lets planners and reviewers read ${docs.join(", ")}`);
  const nt = added(after.never_touch, before.never_touch);
  if (nt.length > 0) out.push(`stops protecting ${nt.join(", ")} (never_touch)`);
  const anu = added(after.always_needs_you, before.always_needs_you);
  if (anu.length > 0) out.push(`stops flagging ${anu.join(", ")} (always_needs_you)`);
  if (before.github_check === "enforce" && after.github_check === "warn") out.push("lets runs go ahead when the GitHub repo check fails");
  const secrets = added(before.agent_readable_ci_secrets, after.agent_readable_ci_secrets);
  if (secrets.length > 0) out.push(`lets agents read the CI secrets ${secrets.join(", ")}`);
  for (const [name, s] of Object.entries(after.mcp)) {
    const was = before.mcp[name];
    if (was === undefined) out.push(`adds the ${name} MCP server`);
    else if (added(was.tools, s.tools).length > 0 || added(was.stages, s.stages).length > 0 || was.url !== s.url) out.push(`widens the ${name} MCP server`);
  }
  const reviews = added(after.reviews, before.reviews);
  if (reviews.length > 0) out.push(`turns off ${reviews.join(" and ")} review`);
  return out;
}
