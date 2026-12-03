/** The implement prompt: `control/prompts/implement.md`, then the ticket and the project's repos. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Manifest } from "./manifest";
import { paths } from "./paths";
import type { Ticket } from "./tickets";

export function loadPromptTemplate(home: string): string {
  return readFileSync(join(paths(home).prompts, "implement.md"), "utf8");
}

export function buildPrompt(template: string, ticket: Ticket, manifest: Manifest): string {
  const lines = [template.trimEnd(), "", `# Ticket ${ticket.id}: ${ticket.title}`, ""];
  if (ticket.body.trim() !== "") lines.push(ticket.body.trim(), "");
  lines.push("## Repositories", "");
  for (const r of manifest.repos) lines.push(`- \`${r.dir}/\` is ${r.name}. Its check command: \`${r.check}\``);
  if (ticket.accept !== null) {
    lines.push("", "## Acceptance command", "", "Forge runs this from this folder when you finish. It must pass.", "", "```sh", ticket.accept, "```");
  }
  return `${lines.join("\n")}\n`;
}
