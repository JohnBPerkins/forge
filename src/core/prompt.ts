/** A stage's prompt: `control/prompts/<file>`, then the ticket and the project's repos. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Manifest } from "./manifest";
import { paths } from "./paths";
import { STAGES, type StageName } from "./stages";
import { STAGE_PROMPTS } from "./templates";
import { specOf, type Ticket } from "./tickets";

/**
 * The control repo's prompt for a stage. `implement.md` must exist, as it has
 * since Phase 1; the other stages fall back to Forge's built-in prompt, so a
 * control repo made before Phase 3 keeps working.
 */
export function loadPromptTemplate(home: string, stage: StageName = "implement"): string {
  const file = join(paths(home).prompts, STAGES[stage].prompt);
  if (stage !== "implement" && !existsSync(file)) return STAGE_PROMPTS[stage];
  return readFileSync(file, "utf8");
}

/** The stages whose agents may stop for an owner step (Phase 4 task 15). Reviews and intake answer with what they have. */
export const OWNER_STEP_STAGES: readonly StageName[] = ["plan", "implement", "job"];

/** How to ask the owner for a step: Forge's own text, so it's there whatever the control repo's prompt says. */
export function ownerStepHelp(stage: StageName): string {
  const keep =
    stage === "implement"
      ? "Commit what you have first: the next run starts from your commits, with the owner's answer in its prompt."
      : "The owner's answer comes back in the next run's prompt.";
  return [
    "## If you need the owner to do something",
    "",
    "If you can't go on without something only a person can do outside this sandbox, such as running commands on a machine (validator, say), changing a setting on GitHub or trying something on a phone, stop and ask for it: write `.forge/result.json` with the outcome `needs_input` and an `owner_step`:",
    "",
    "```json",
    '"owner_step": {',
    '  "where": "validator",',
    '  "do": "The exact commands or clicks, in markdown.",',
    '  "paste_back": "What to paste back, such as the output of the last command."',
    "}",
    "```",
    "",
    `${keep} Ask for one step at a time, and only for what you can't do here. Never ask for a credential, key or token.`,
    "",
  ].join("\n");
}

/**
 * How to shape a plan so the epic lands soon: Forge's own text, so it's there
 * whatever the control repo's prompt says. `agents` is the project's
 * `max_agents`.
 */
export function wideningHelp(stage: "plan" | "plan_review", agents: number): string {
  const rules = [
    "- Each wave waits for the whole wave before it: a run, Forge's checks and a code review, often 15 to 30 minutes. Tickets in the same wave run side by side.",
    `- This project runs up to ${agents} ${agents === 1 ? "ticket" : "tickets"} at once.`,
    "- A ticket depends on another only if it needs that ticket's code to build on: a type, a function or a table it calls or changes. Doing things in a sensible order is not a reason; neither is touching the same feature.",
    "- Two tickets that share any path never run at the same time, even if neither depends on the other. Split the work by file, so tickets that could run together don't list the same file.",
    "- Documentation goes in one last ticket that depends on the tickets it describes. No other ticket lists docs files, so docs never hold the others up.",
    "- A shared type, schema or migration that several tickets need goes in one small first ticket, so everything else can start in the second wave.",
    "- Aim for a plan whose waves are few and full: eight tickets should usually be two or three waves, not a line of eight.",
  ];
  if (stage === "plan") return ["## Plan wide, not long", "", "The owner wants the epic finished soon, and tickets that can run at the same time are what make it fast.", "", ...rules, "", "Forge works out the plan's waves from your `depends_on` and `paths`, and the plan reviewer sends back a plan that's longer than it needs to be.", ""].join("\n");
  return [
    "## Check the plan's shape",
    "",
    "The owner wants epics to land soon, so a plan should be as wide as the work allows. Forge's count of the plan's waves follows the plan. The planner was told:",
    "",
    ...rules,
    "",
    "Reject a plan that is needlessly serial: a dependency that isn't needed, tickets that share a file only because each updates the same docs or index file, or work that could be split by file to run side by side. Say which dependencies or shared paths to drop, and how many waves the plan could be.",
    "",
  ].join("\n");
}

export function buildPrompt(template: string, ticket: Ticket, manifest: Manifest, stage: StageName = "implement"): string {
  const lines = [template.trimEnd(), "", `# Ticket ${ticket.id}: ${ticket.title}`, ""];
  // An epic is planned from its spec; the idea it came from follows for context.
  const spec = specOf(ticket);
  if (spec !== null) lines.push(spec.body.trim(), "", "## The idea it came from", "", ticket.body.trim(), "");
  else if (ticket.body.trim() !== "") lines.push(ticket.body.trim(), "");
  if (ticket.note !== null && ticket.note.trim() !== "") {
    // From the owner's Send back, a reviewer's comments when it went back on its own, or the owner's answer to a step.
    lines.push("## Note on the last attempt", "", "An earlier attempt at this ticket ended with this note. Read it before you start.", "", ticket.note.trim(), "");
  }
  if (OWNER_STEP_STAGES.includes(stage)) lines.push(ownerStepHelp(stage));
  if (stage === "plan" || stage === "plan_review") lines.push(wideningHelp(stage, manifest.concurrency.max_agents));
  if (stage === "implement" && ticket.ci !== null) {
    // Forge's own words, so they override a control repo prompt that forbids it.
    lines.push(
      "## You may change CI on this ticket",
      "",
      `The owner allowed this ticket to change files under \`.github/workflows/\`, so the rule against it doesn't apply here. Their reason: ${ticket.ci}`,
      "",
      "Change only what the ticket needs there. The owner reviews every workflow change before it merges.",
      "",
    );
  }
  lines.push("## Repositories", "");
  for (const r of manifest.repos) lines.push(`- \`${r.dir}/\` is ${r.name}. Its check command: \`${r.check}\``);
  if (ticket.accept !== null) {
    lines.push("", "## Acceptance command", "", "Forge runs this from this folder when you finish. It must pass.", "", "```sh", ticket.accept, "```");
  }
  return `${lines.join("\n")}\n`;
}
