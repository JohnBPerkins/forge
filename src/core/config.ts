/**
 * `config.yaml`: the only per-machine settings file.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { defaultRunsDir, isInside, paths } from "./paths";

export interface Config {
  /** Where manifests live. Phase 1 supports only the local control repo. */
  control: "local";
  /** Where the GitHub token comes from. Phase 1: `secrets/github-token`. */
  token_source: "file";
  /** How many sandboxes may run at once on this machine. */
  sandboxes: number;
  /** Absolute folder for run working copies; never inside the control folder. */
  runs_dir: string;
}

export class ConfigError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`${file}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

const ALLOWED_KEYS = new Set(["control", "token_source", "sandboxes", "runs_dir"]);

export const DEFAULT_SANDBOXES = 3;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

/** Validate the text of config.yaml. `file` is used in error messages; `home` is the control folder. */
export function parseConfig(text: string, file: string, home: string): Config {
  let data: unknown;
  try {
    data = Bun.YAML.parse(text);
  } catch (e) {
    throw new ConfigError(file, [`not valid YAML: ${(e as Error).message}`]);
  }
  if (data === null || data === undefined) data = {};
  if (!isRecord(data)) throw new ConfigError(file, ["must be a YAML mapping"]);

  const problems: string[] = [];
  for (const key of Object.keys(data)) {
    if (!ALLOWED_KEYS.has(key)) problems.push(`"${key}": unknown field`);
  }

  if (data.control !== "local") {
    problems.push(`"control": must be "local" (a GitHub control repo is not in Phase 1)`);
  }
  if (data.token_source !== "file") {
    problems.push(`"token_source": must be "file" (secrets/github-token; other sources are not in Phase 1)`);
  }

  const sandboxes = data.sandboxes ?? DEFAULT_SANDBOXES;
  if (typeof sandboxes !== "number" || !Number.isInteger(sandboxes) || sandboxes < 1) {
    problems.push(`"sandboxes": must be a whole number of at least 1`);
  }

  let runsDir = defaultRunsDir(home);
  if (data.runs_dir !== undefined) {
    if (typeof data.runs_dir !== "string" || data.runs_dir.trim() === "") {
      problems.push(`"runs_dir": must be a path`);
    } else {
      const expanded = expandHome(data.runs_dir);
      if (!isAbsolute(expanded)) problems.push(`"runs_dir": must be an absolute path or start with ~/`);
      runsDir = resolve(expanded);
    }
  }
  if (isInside(runsDir, home) || isInside(home, runsDir)) {
    problems.push(`"runs_dir": must not overlap ${home}, since run folders are mounted into sandboxes`);
  }

  if (problems.length > 0) throw new ConfigError(file, problems);
  return { control: "local", token_source: "file", sandboxes: sandboxes as number, runs_dir: runsDir };
}

/** Load `<home>/config.yaml`. */
export function loadConfig(home: string): Config {
  const file = paths(home).config;
  if (!existsSync(file)) throw new ConfigError(file, [`not found; run "forge init" first`]);
  return parseConfig(readFileSync(file, "utf8"), file, home);
}
