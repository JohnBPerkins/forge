/**
 * Stages as data (Phase 3, task 1). Each piece of work passes through some of
 * these: intake turns an idea into a spec, the planner turns a spec into child
 * tickets, the plan reviewer checks the plan, the implementer writes the code,
 * and the code reviewer reads it once Forge's checks pass.
 *
 * A stage names its prompt file in the control repo, the manifest role whose
 * model it uses, and whether it may write. Forge discards anything a
 * read-only stage commits: its run folder is never fetched, checked or pushed.
 */
import type { Manifest } from "./manifest";

// Run rows store these names; Phase 1 runs are all "implement".
export const STAGE_NAMES = ["intake", "plan", "plan_review", "implement", "code_review", "job", "brief"] as const;
export type StageName = (typeof STAGE_NAMES)[number];

/** The manifest's `agents` keys: which model a stage runs on. */
export type AgentRole = keyof Manifest["agents"];

export interface Stage {
  name: StageName;
  /** File name under the control repo's `prompts/`. */
  prompt: string;
  role: AgentRole;
  access: "read-only" | "read-write";
}

export const STAGES: Record<StageName, Stage> = {
  intake: { name: "intake", prompt: "intake.md", role: "planner", access: "read-only" },
  plan: { name: "plan", prompt: "plan.md", role: "planner", access: "read-only" },
  plan_review: { name: "plan_review", prompt: "plan-review.md", role: "reviewer", access: "read-only" },
  implement: { name: "implement", prompt: "implement.md", role: "implementer", access: "read-write" },
  code_review: { name: "code_review", prompt: "code-review.md", role: "reviewer", access: "read-only" },
  // A read-only job (task 11): the job's own instructions follow this prompt.
  job: { name: "job", prompt: "job.md", role: "implementer", access: "read-only" },
  // A change's brief for the owner (Phase 4 task 5), when code review isn't there to write it.
  brief: { name: "brief", prompt: "brief.md", role: "reviewer", access: "read-only" },
};

export function isStageName(s: string): s is StageName {
  return (STAGE_NAMES as readonly string[]).includes(s);
}

/** The tool and model a stage runs on, from the manifest. */
export function agentFor(stage: StageName, manifest: Manifest): Manifest["agents"]["implementer"] {
  return manifest.agents[STAGES[stage].role];
}
