import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../core/config";
import { forgeHome, paths, type Env } from "../core/paths";
import { STAGES } from "../core/stages";
import { CONFIG_YAML, EXAMPLE_MANIFEST, STAGE_PROMPTS } from "../core/templates";
import { git } from "../git/git";
import type { Io } from "../cli";

/**
 * Create the control folder, config.yaml and the control repo.
 * Anything that already exists is left as it is, so running it again changes nothing.
 */
export async function init(io: Io, env: Env): Promise<number> {
  const p = paths(forgeHome(env));
  const report = (created: boolean, what: string) => io.out(`${created ? "created" : "kept   "} ${what}`);

  report(ensureDir(p.home), p.home);
  report(ensureDir(p.secrets), p.secrets);

  const newConfig = !existsSync(p.config);
  if (newConfig) writeFileSync(p.config, CONFIG_YAML, { mode: 0o600 });
  report(newConfig, p.config);

  let runsDir: string;
  let local = true;
  try {
    const config = loadConfig(p.home);
    runsDir = config.runs_dir;
    local = config.control === "local";
  } catch (e) {
    if (e instanceof ConfigError) {
      io.err(`forge init: invalid config\n${e.message}`);
      return 1;
    }
    throw e;
  }
  report(ensureDir(runsDir), runsDir);

  // A control repo on GitHub is cloned into ./control by forge up.
  if (!local) return 0;
  const newControl = !existsSync(join(p.control, ".git"));
  if (newControl) {
    mkdirSync(p.projects, { recursive: true, mode: 0o700 });
    mkdirSync(p.prompts, { recursive: true, mode: 0o700 });
    await git(p.control, ["init", "-q", "-b", "main"]);
    writeFileSync(join(p.projects, "example.yaml"), EXAMPLE_MANIFEST);
    for (const s of Object.values(STAGES)) writeFileSync(join(p.prompts, s.prompt), STAGE_PROMPTS[s.name]);
    await git(p.control, ["add", "projects/example.yaml", "prompts"]);
    await git(p.control, ["commit", "-q", "-m", "forge init: example manifest and stage prompts"]);
  }
  report(newControl, `${p.control} (git repo)`);
  return 0;
}

/** Create a private directory if missing. Returns true when it was created. */
function ensureDir(dir: string): boolean {
  if (existsSync(dir)) return false;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return true;
}
