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

export function buildPrompt(template: string, ticket: Ticket, manifest: Manifest): string {
  const lines = [template.trimEnd(), "", `# Ticket ${ticket.id}: ${ticket.title}`, ""];
  // An epic is planned from its spec; the idea it came from follows for context.
  const spec = specOf(ticket);
  if (spec !== null) lines.push(spec.body.trim(), "", "## The idea it came from", "", ticket.body.trim(), "");
  else if (ticket.body.trim() !== "") lines.push(ticket.body.trim(), "");
  if (ticket.note !== null && ticket.note.trim() !== "") {
    // From the owner's Send back, or a reviewer's comments when it went back on its own.
    lines.push("## Note on the last attempt", "", "An earlier attempt at this ticket was sent back with this note. Read it before you start.", "", ticket.note.trim(), "");
  }
  lines.push("## Repositories", "");
  for (const r of manifest.repos) lines.push(`- \`${r.dir}/\` is ${r.name}. Its check command: \`${r.check}\``);
  if (ticket.accept !== null) {
    lines.push("", "## Acceptance command", "", "Forge runs this from this folder when you finish. It must pass.", "", "```sh", ticket.accept, "```");
  }
  return `${lines.join("\n")}\n`;
}
