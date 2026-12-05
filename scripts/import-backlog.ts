/**
 * Import a backlog file (docs/backlog.md) into a project's backlog in Forge
 * (Phase 3, task 3), once, so the file can be retired.
 *
 *   bun run import-backlog [--file docs/backlog.md] [--project forge] [--dry-run]
 *
 * Every "## " section becomes a parked item, its heading the title and its
 * text the body, except the "Picked up" record. Each row of a table under a
 * section (the deferred table) becomes its own item, with why it waits and
 * when to revisit as its "why it matters". Run as the user Forge runs as, on
 * the machine with its state.db; it only adds rows.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { addToBacklog } from "../src/core/backlog";
import { openState } from "../src/core/db";
import { loadManifest } from "../src/core/manifest";
import { forgeHome } from "../src/core/paths";

export interface Imported {
  text: string;
  why: string | null;
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

/** The items a backlog file holds. */
export function parseBacklog(md: string): Imported[] {
  const out: Imported[] = [];
  const sections = md.split(/^## /m).slice(1);
  for (const s of sections) {
    const [heading = "", ...lines] = s.split("\n");
    if (/^picked up/i.test(heading)) continue;
    const title = heading.replace(/^\d+\.\s*/, "").trim();
    const table = lines.filter((l) => l.trim().startsWith("|"));
    if (table.length > 2) {
      // Header, separator, then one item per row.
      const head = cells(table[0]!);
      for (const row of table.slice(2)) {
        const [item = "", ...rest] = cells(row);
        const why = rest.map((c, i) => `${head[i + 1] ?? ""}: ${c}`.trim()).join(". ");
        out.push({ text: item, why: why === "" ? null : `${why}.` });
      }
      continue;
    }
    out.push({ text: `${title}\n\n${lines.join("\n").trim()}`, why: null });
  }
  return out.filter((i) => i.text.trim() !== "");
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { file: { type: "string" }, project: { type: "string" }, "dry-run": { type: "boolean" } } });
  const file = values.file ?? "docs/backlog.md";
  const project = values.project ?? "forge";
  const items = parseBacklog(readFileSync(file, "utf8"));
  for (const i of items) console.log(`${values["dry-run"] === true ? "would add" : "adding"}: ${i.text.split("\n")[0]}`);
  if (values["dry-run"] === true) return 0;
  const home = forgeHome();
  loadManifest(home, project);
  const db = openState(home);
  try {
    for (const i of items) addToBacklog(db, project, i.text, { why: i.why });
  } finally {
    db.close();
  }
  console.log(`import-backlog: ${items.length} items in ${project}'s backlog`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
