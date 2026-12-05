/**
 * Builds Forge's release binaries into dist/release/ with a SHA256SUMS file:
 * `bun run release [--check-tag vX.Y.Z]`. CI runs it on a version tag (see
 * .github/workflows/release.yml); it also runs locally.
 *
 * `--check-tag` refuses to build unless the tag matches package.json's
 * version, so a release's binaries always report the version it's named for.
 * `--templates` also builds the sandbox templates (needs docker) as
 * `<name>-<hash>.tar.gz`, which an installed `forge up` fetches from its own
 * release.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { TEMPLATES, templateFile } from "../src/runner/templates";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

/** Validator is Linux on x64; the Mac builds are for running Forge locally. */
export const TARGETS = [
  { target: "bun-linux-x64", name: "forge-linux-x64" },
  { target: "bun-linux-arm64", name: "forge-linux-arm64" },
  { target: "bun-darwin-arm64", name: "forge-darwin-arm64" },
  { target: "bun-darwin-x64", name: "forge-darwin-x64" },
] as const;

export const sha256 = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

/** SHA256SUMS lines, in the format `sha256sum -c` reads. */
export function sumsFile(entries: { name: string; sha: string }[]): string {
  return entries.map((e) => `${e.sha}  ${e.name}\n`).join("");
}

async function main(argv: string[]): Promise<number> {
  const at = argv.indexOf("--check-tag");
  if (at >= 0) {
    const tag = argv[at + 1];
    if (tag !== `v${pkg.version}`) {
      console.error(`release: tag ${tag ?? "(none)"} doesn't match package.json's version ${pkg.version}; bump the version, or tag v${pkg.version}`);
      return 1;
    }
  }
  const out = join(import.meta.dir, "..", "dist", "release");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const built: { name: string; sha: string }[] = [];
  for (const t of TARGETS) {
    const file = join(out, t.name);
    const p = Bun.spawnSync(["bun", "build", "--compile", "--minify", `--target=${t.target}`, "./src/cli.ts", "--outfile", file], {
      cwd: join(import.meta.dir, ".."),
      stdout: "inherit",
      stderr: "inherit",
    });
    if (p.exitCode !== 0) {
      console.error(`release: building ${t.name} failed`);
      return 1;
    }
    built.push({ name: t.name, sha: sha256(file) });
  }
  if (argv.includes("--templates")) {
    const p = Bun.spawnSync(["bun", join(import.meta.dir, "templates.ts"), "--out", out, "--gzip"], { stdout: "inherit", stderr: "inherit" });
    if (p.exitCode !== 0) {
      console.error("release: building the sandbox templates failed");
      return 1;
    }
    for (const t of Object.values(TEMPLATES)) {
      rmSync(join(out, templateFile(t)));
      const gz = `${templateFile(t)}.gz`;
      built.push({ name: gz, sha: sha256(join(out, gz)) });
    }
  }
  writeFileSync(join(out, "SHA256SUMS"), sumsFile(built));
  console.log(`release: forge ${pkg.version}, ${built.length} files and SHA256SUMS in dist/release`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
