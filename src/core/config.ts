/**
 * `config.yaml`: the only per-machine settings file.
 */
import type { Instance } from "../runner/runner";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { validTimeZone } from "./cron";
import { AGENT, type AgentSpec } from "./manifest";
import { defaultRunsDir, isInside, paths } from "./paths";

export interface Config {
  /**
   * Where manifests and prompts come from: "local" (edited in ./control) or
   * "github:<owner>/<repo>", which Forge pulls into ./control.
   */
  control: "local" | `github:${string}`;
  /**
   * Where GitHub tokens come from: "file" (a personal token in
   * `secrets/github-token`) or "github-app" (installation tokens minted with
   * the App's key in `secrets/github-app.pem`).
   */
  token_source: "file" | "github-app";
  /** The GitHub App's ID, for token_source: github-app; otherwise null. */
  github_app_id: number | null;
  /**
   * The GitHub App's client ID, for signing the owner in through the device
   * flow (Phase 4 task 6), so Forge can approve a PR as the owner. Null: no
   * approvals from Forge.
   */
  github_client_id: string | null;
  /**
   * How Forge makes a repo for a project that came from an idea (Phase 4
   * task 9), or null when it doesn't: a template repo to start from, the
   * check command its manifest gets, the CI jobs its ruleset requires, and
   * whether it's private. Needs github_client_id: the repo is made as you.
   */
  new_repos: NewRepos | null;
  /** How many sandboxes may run at once on this machine. */
  sandboxes: number;
  /** Absolute folder for run working copies; never inside the control folder. */
  runs_dir: string;
  /** Port of the admin API on 127.0.0.1. 0 picks a free one. */
  admin_port: number;
  /** Tailscale logins allowed to use the admin API. Empty refuses everyone. */
  owners: string[];
  /** Machine-wide monthly spend cap in API-equivalent USD, or null for none. */
  spend_per_month_usd: number | null;
  /** The agent that turns ideas into specs. An idea has no project yet, so no manifest names it. */
  intake_agent: AgentSpec;
  /** The owner's IANA time zone, which job schedules are read in. Defaults to the machine's. */
  time_zone: string;
  /** The nightly sweep flags tickets waiting on the owner longer than this many days. */
  flag_waiting_days: number;
  /** "staging" for a second Forge on this machine (Phase 4 task 11): its sandboxes are named apart. */
  instance: Instance;
  /** The Docker Hub cache sbx pulls through, as host:port, or null for none; watched every five minutes. */
  registry_mirror: string | null;
  /** Each sandbox's CPUs and memory, sized to leave room for the machine's other services. */
  sandbox_cpus: number;
  sandbox_memory_gb: number;
}

export interface NewRepos {
  /** `owner/repo` of the template. */
  template: string;
  check: string;
  status_checks: string[];
  private: boolean;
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

const ALLOWED_KEYS = new Set(["control", "token_source", "github_app_id", "github_client_id", "new_repos", "sandboxes", "runs_dir", "admin_port", "owners", "spend_per_month_usd", "intake_agent", "time_zone", "flag_waiting_days", "instance", "registry_mirror", "sandbox_cpus", "sandbox_memory_gb"]);

export const DEFAULT_SANDBOXES = 3;
export const DEFAULT_ADMIN_PORT = 7420;
export const DEFAULT_SANDBOX_CPUS = 2;
export const DEFAULT_SANDBOX_MEMORY_GB = 4;
/** Intake plans, so it runs on the planner's model by default (decided 2026-12-05). */
export const DEFAULT_INTAKE_AGENT = "claude-code/opus";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

/** `new_repos`, or null without it. Adds a line to `problems` for each thing wrong. */
function parseNewRepos(v: unknown, signedIn: boolean, problems: string[]): NewRepos | null {
  if (v === null) return null;
  const where = `"new_repos"`;
  if (typeof v !== "object" || Array.isArray(v)) {
    problems.push(`${where}: must be a mapping with template, check and status_checks`);
    return null;
  }
  const r = v as Record<string, unknown>;
  const before = problems.length;
  for (const k of Object.keys(r)) if (!["template", "check", "status_checks", "private"].includes(k)) problems.push(`${where}.${k}: unknown field`);
  if (typeof r.template !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(r.template)) problems.push(`${where}.template: the template repo, as owner/repo`);
  if (typeof r.check !== "string" || r.check.trim() === "") problems.push(`${where}.check: the check command a new project's manifest gets, such as "bun test"`);
  if (!Array.isArray(r.status_checks) || r.status_checks.length === 0 || !r.status_checks.every((c) => typeof c === "string" && c.trim() !== "")) {
    problems.push(`${where}.status_checks: the template's CI job names, which the new repo's ruleset requires`);
  }
  if (r.private !== undefined && typeof r.private !== "boolean") problems.push(`${where}.private: true or false`);
  if (!signedIn) problems.push(`${where}: needs github_client_id, since repos are made with your own GitHub sign-in`);
  if (problems.length > before) return null;
  return { template: r.template as string, check: r.check as string, status_checks: r.status_checks as string[], private: (r.private as boolean | undefined) ?? true };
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

  const control = data.control ?? "local";
  if (control !== "local" && !(typeof control === "string" && /^github:[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(control))) {
    problems.push(`"control": must be "local" or "github:<owner>/<repo>"`);
  }
  if (data.token_source !== "file" && data.token_source !== "github-app") {
    problems.push(`"token_source": must be "file" (secrets/github-token) or "github-app" (secrets/github-app.pem)`);
  }
  const appId = data.github_app_id ?? null;
  if (data.token_source === "github-app" && (typeof appId !== "number" || !Number.isInteger(appId) || appId < 1)) {
    problems.push(`"github_app_id": token_source github-app needs the App's ID, a number from the App's settings page`);
  }
  if (data.token_source === "file" && appId !== null) {
    problems.push(`"github_app_id": only used with token_source: github-app`);
  }
  const clientId = data.github_client_id ?? null;
  if (clientId !== null && !(typeof clientId === "string" && /^[A-Za-z0-9.]{8,64}$/.test(clientId))) {
    problems.push(`"github_client_id": the App's client ID from its settings page (it starts "Iv"), not its numeric App ID`);
  } else if (clientId !== null && data.token_source !== "github-app") {
    problems.push(`"github_client_id": only used with token_source: github-app`);
  }
  const newRepos = parseNewRepos(data.new_repos ?? null, clientId !== null, problems);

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

  const adminPort = data.admin_port ?? DEFAULT_ADMIN_PORT;
  if (typeof adminPort !== "number" || !Number.isInteger(adminPort) || adminPort < 0 || adminPort > 65535) {
    problems.push(`"admin_port": must be a port number (0 to 65535)`);
  }

  const owners = data.owners ?? [];
  if (!Array.isArray(owners) || owners.some((o) => typeof o !== "string" || o.trim() === "")) {
    problems.push(`"owners": must be a list of Tailscale logins, such as you@example.com`);
  }

  const cap = data.spend_per_month_usd ?? null;
  if (cap !== null && (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0)) {
    problems.push(`"spend_per_month_usd": must be a positive number of dollars`);
  }

  const intake = data.intake_agent ?? DEFAULT_INTAKE_AGENT;
  const intakeModel = typeof intake === "string" ? AGENT.exec(intake)?.[1] : undefined;
  if (intakeModel === undefined) problems.push(`"intake_agent": must be "claude-code/<model>"`);

  const tz = data.time_zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (typeof tz !== "string" || !validTimeZone(tz)) problems.push(`"time_zone": must be a time zone name such as Europe/London`);
  const flagDays = data.flag_waiting_days ?? 3;
  if (typeof flagDays !== "number" || !Number.isInteger(flagDays) || flagDays < 1) problems.push(`"flag_waiting_days": must be a whole number of days, at least 1`);

  const instance = data.instance ?? "production";
  if (instance !== "production" && instance !== "staging") problems.push(`"instance": must be "production" or "staging"`);
  const mirror = data.registry_mirror ?? null;
  if (mirror !== null && !(typeof mirror === "string" && /^[A-Za-z0-9.-]+:\d{1,5}$/.test(mirror))) problems.push(`"registry_mirror": must be host:port, such as 127.0.0.1:5000`);
  const cpus = data.sandbox_cpus ?? DEFAULT_SANDBOX_CPUS;
  if (typeof cpus !== "number" || !Number.isInteger(cpus) || cpus < 1) problems.push(`"sandbox_cpus": must be a whole number of CPUs, at least 1`);
  const memory = data.sandbox_memory_gb ?? DEFAULT_SANDBOX_MEMORY_GB;
  if (typeof memory !== "number" || !Number.isInteger(memory) || memory < 1) problems.push(`"sandbox_memory_gb": must be a whole number of GB, at least 1`);

  if (problems.length > 0) throw new ConfigError(file, problems);
  return {
    control: control as Config["control"],
    token_source: data.token_source as Config["token_source"],
    github_app_id: appId as number | null,
    github_client_id: clientId as string | null,
    new_repos: newRepos,
    sandboxes: sandboxes as number,
    runs_dir: runsDir,
    admin_port: adminPort as number,
    owners: owners as string[],
    spend_per_month_usd: cap as number | null,
    intake_agent: { tool: "claude-code", model: intakeModel as string },
    time_zone: tz as string,
    flag_waiting_days: flagDays as number,
    instance: instance as Instance,
    registry_mirror: mirror as string | null,
    sandbox_cpus: cpus as number,
    sandbox_memory_gb: memory as number,
  };
}

/** Load `<home>/config.yaml`. */
export function loadConfig(home: string): Config {
  const file = paths(home).config;
  if (!existsSync(file)) throw new ConfigError(file, [`not found; run "forge init" first`]);
  return parseConfig(readFileSync(file, "utf8"), file, home);
}
