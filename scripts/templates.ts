/**
 * Builds Forge's sandbox templates (templates/, named in src/runner/templates.ts)
 * with docker, and saves each as `<name>-<hash>.tar`:
 *
 *   bun run templates [--out dir] [--load] [--gzip]
 *
 * --out   where the tars go (default: the templates folder Forge reads, ~/.forge-templates)
 * --load  also load them into sbx (`sbx template load`), as CI and a dev checkout need
 * --gzip  also write `<name>-<hash>.tar.gz`, as the release attaches
 *
 * Needs docker with buildx. Builds for linux/amd64, validator's platform.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defaultTemplatesDir } from "../src/core/paths";
import { TEMPLATES, templateFile } from "../src/runner/templates";

function run(argv: string[]): void {
  console.log(`$ ${argv.join(" ")}`);
  const p = Bun.spawnSync(argv, { stdout: "inherit", stderr: "inherit" });
  if (p.exitCode !== 0) throw new Error(`${argv[0]} exited ${p.exitCode}`);
}

const { values } = parseArgs({ args: process.argv.slice(2), options: { out: { type: "string" }, load: { type: "boolean" }, gzip: { type: "boolean" } } });
const out = values.out ?? defaultTemplatesDir();
Bun.spawnSync(["mkdir", "-p", out]);
for (const t of Object.values(TEMPLATES)) {
  const ctx = mkdtempSync(join(tmpdir(), `${t.name}-`));
  try {
    for (const [f, text] of Object.entries(t.files)) writeFileSync(join(ctx, f), text);
    run(["docker", "buildx", "build", "--platform", "linux/amd64", "--load", "-f", join(ctx, t.dockerfile), "-t", t.ref, ctx]);
  } finally {
    rmSync(ctx, { recursive: true, force: true });
  }
  const tar = join(out, templateFile(t));
  run(["docker", "image", "save", t.ref, "-o", tar]);
  if (values.gzip === true) run(["sh", "-c", 'gzip -6 -c "$1" > "$1.gz"', "sh", tar]);
  if (values.load === true) run(["sbx", "template", "load", tar]);
  console.log(`templates: ${t.ref} in ${tar}`);
}
