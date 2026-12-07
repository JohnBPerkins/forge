import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type Env = Record<string, string | undefined>;

/** Forge's control folder: `$FORGE_HOME`, or `~/.forge`. Never mounted into a sandbox. */
export function forgeHome(env: Env = process.env): string {
  const home = env.FORGE_HOME;
  return home !== undefined && home !== "" ? resolve(home) : join(homedir(), ".forge");
}

export interface Paths {
  home: string;
  config: string;
  control: string;
  projects: string;
  prompts: string;
  state: string;
  secrets: string;
  /** Forge's trusted copies of each run's repos; never mounted. */
  repos: string;
  /** Forge's copies of PR branches for the diff viewer (Phase 4 task 6); never mounted. */
  review: string;
  /** Forge's read-only mirrors of project repos for the code viewer; never mounted. */
  code: string;
}

export function paths(home: string): Paths {
  const control = join(home, "control");
  return {
    home,
    config: join(home, "config.yaml"),
    control,
    projects: join(control, "projects"),
    prompts: join(control, "prompts"),
    state: join(home, "state.db"),
    secrets: join(home, "secrets"),
    repos: join(home, "repos"),
    review: join(home, "review"),
    code: join(home, "code"),
  };
}

/**
 * Default folder for run working copies: a sibling of the control folder
 * (`~/.forge` → `~/.forge-runs`), because run folders are mounted into
 * sandboxes and nothing under the control folder may be.
 */
export function defaultRunsDir(home: string): string {
  return `${home}-runs`;
}

/**
 * Where Forge keeps its sandbox templates as tars before loading them into
 * sbx: `$FORGE_TEMPLATES`, or a sibling of the control folder
 * (`~/.forge-templates`). They become sandboxes' filesystems, so, like run
 * folders, they stay out of the control folder.
 */
export function defaultTemplatesDir(env: Env = process.env): string {
  const dir = env.FORGE_TEMPLATES;
  return dir !== undefined && dir !== "" ? resolve(dir) : `${forgeHome(env)}-templates`;
}

/** True when `child` is `parent` or lies inside it. */
export function isInside(child: string, parent: string): boolean {
  const c = resolve(child);
  const p = resolve(parent);
  return c === p || c.startsWith(p.endsWith("/") ? p : `${p}/`);
}
