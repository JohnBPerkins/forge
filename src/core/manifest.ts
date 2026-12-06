/**
 * Project manifests: `control/projects/<name>.yaml`. A manifest is policy,
 * so anything unknown or out of range is an error, never ignored.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { paths } from "./paths";

export interface RepoSpec {
  /** `owner/repo` on GitHub. */
  name: string;
  /** Clone URL: https:// (or file:// for local repos). Never holds credentials. */
  url: string;
  /** Command that must pass before Forge pushes, run from the repo's root. */
  check: string;
  /** Folder name inside a run: the last segment of `name`. */
  dir: string;
}

export interface AgentSpec {
  tool: "claude-code";
  model: string;
}

export interface Manifest {
  project: string;
  repos: RepoSpec[];
  /** The tool and model for each role (src/core/stages.ts). `planner` and `reviewer` default to the implementer's. */
  agents: Record<"planner" | "implementer" | "reviewer", AgentSpec>;
  /** Daily and monthly caps are optional: null means none. */
  limits: {
    spend_per_run_usd: number;
    minutes_per_run: number;
    spend_per_day_usd: number | null;
    spend_per_month_usd: number | null;
    /** An approved epic's spend, planning and children together; children wait once it's reached. */
    spend_per_epic_usd: number;
    /** Children an approval queues; the rest of a bigger plan wait for the owner. */
    child_tickets_per_epic: number;
    /** How deep proposals may go: planned children are 1, a proposal from one is 2. */
    ticket_depth: number;
  };
  /** max_agents: this project's sandboxes at once. */
  concurrency: { max_agents: number };
  permissions: { push: "agent/*" };
  egress: string[];
  /** Hosts the read-only stages may read with fetch_url; [] for none. */
  docs: string[];
  /** Paths agents may never change: commits touching them fail the checks. */
  never_touch: string[];
  /** Paths whose changes always wait for the owner's review. */
  always_needs_you: string[];
  /** What a failing GitHub repo check does: refuse to run (default) or only warn. */
  github_check: "enforce" | "warn";
  /**
   * How agents reach the model (Phase 4 task 12): the owner's Claude
   * subscription (default), or an API key from `secrets/anthropic-api-key`,
   * which sbx adds through its proxy so the agent never sees it.
   */
  model_key: "subscription" | "api";
  /**
   * CI secrets the owner accepts an agent's code could read, because a workflow
   * that runs on agent branches uses them. Only for secrets that are harmless if
   * they leak, such as a read-only token for public images.
   */
  agent_readable_ci_secrets: string[];
  /** External MCP servers Forge forwards to, by name (Phase 3 task 5). */
  mcp: Record<string, McpServer>;
  /** Which review stages run (task 6), each a run on the reviewer's model. Default: both. */
  /** Review runs: plan, code (which also writes the owner's brief), and brief (its own run, for when code review is off). */
  reviews: ("plan" | "code" | "brief")[];
}

/**
 * An external MCP server. Agents never reach it: Forge calls it on their
 * behalf, adding the token from `secrets/<secret>`, and only for the listed
 * stages and tools.
 */
export interface McpServer {
  url: string;
  /** A file in secrets/ holding a token sent as `Authorization: Bearer`, or null for none. */
  secret: string | null;
  stages: string[];
  tools: string[];
}

/** A GitHub Actions secret name. */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class ManifestError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(problems.map((p) => `${file}: ${p}`).join("\n"));
    this.name = "ManifestError";
  }
}

export const PROJECT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/**
 * Names that point at this machine or its private networks, where the admin
 * API lives. IP addresses and bare names like `localhost` already fail HOST.
 */
const PRIVATE_SUFFIXES = [".internal", ".localhost", ".local", ".home.arpa", ".ts.net"];

/**
 * Why `h` can't be a host a sandbox or Forge's fetch tool is allowed, or null
 * if it can: a public name, `*.domain` only where `wildcard` allows it.
 */
export function hostProblem(h: unknown, wildcard = true): string | null {
  if (typeof h !== "string" || !HOST.test(h)) return "must be a host name such as github.com";
  if (!wildcard && h.startsWith("*.")) return `must be one host, not a wildcard ("${h}")`;
  if (PRIVATE_SUFFIXES.some((s) => h.endsWith(s))) return `must be a public host: "${h}" could reach this machine or its tailnet`;
  return null;
}
/** The starting limits decided on 2026-12-05; Phase 5 tunes them from real costs. */
export const DEFAULT_SPEND_PER_EPIC = 40;
export const DEFAULT_CHILDREN_PER_EPIC = 5;
export const DEFAULT_TICKET_DEPTH = 2;

export const AGENT = /^claude-code\/([A-Za-z0-9._-]+)$/;

type Obj = Record<string, unknown>;

function isRecord(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Collects problems as `<field>: <problem>`. */
class Checker {
  readonly problems: string[] = [];

  fail(field: string, problem: string): undefined {
    this.problems.push(`${field}: ${problem}`);
    return undefined;
  }

  /** Returns the value at `field` as an object with only `allowed` keys, or undefined after recording why not. */
  object(v: unknown, field: string, allowed: readonly string[]): Obj | undefined {
    if (v === undefined) return this.fail(field, "is required");
    if (!isRecord(v)) return this.fail(field, "must be a mapping");
    for (const key of Object.keys(v)) {
      if (!allowed.includes(key)) this.fail(`${field}.${key}`, "unknown field");
    }
    return v;
  }

  string(v: unknown, field: string): string | undefined {
    if (v === undefined) return this.fail(field, "is required");
    if (typeof v !== "string" || v.trim() === "") return this.fail(field, "must be a non-empty string");
    return v.trim();
  }

  positive(v: unknown, field: string, integer: boolean): number | undefined {
    if (v === undefined) return this.fail(field, "is required");
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || (integer && !Number.isInteger(v))) {
      return this.fail(field, `must be a positive ${integer ? "whole number" : "number"}`);
    }
    return v;
  }
}

const TOP_KEYS = ["project", "repos", "agents", "limits", "concurrency", "permissions", "egress", "docs", "never_touch", "always_needs_you", "github_check", "model_key", "agent_readable_ci_secrets", "mcp", "reviews"] as const;

/** Validate a manifest's text. `file` names it in errors and must be `<project>.yaml`. */
export function parseManifest(text: string, file: string): Manifest {
  let data: unknown;
  try {
    data = Bun.YAML.parse(text);
  } catch (e) {
    throw new ManifestError(file, [`not valid YAML: ${(e as Error).message}`]);
  }
  const c = new Checker();
  const top = c.object(data, "(top level)", TOP_KEYS);
  if (top === undefined) throw new ManifestError(file, c.problems);

  const project = c.string(top.project, "project");
  if (project !== undefined) {
    if (!PROJECT_NAME.test(project)) {
      c.fail("project", "must be lowercase letters, digits and dashes");
    } else if (basename(file) !== `${project}.yaml`) {
      c.fail("project", `must match the file name (${project}.yaml)`);
    }
  }

  const repos: RepoSpec[] = [];
  if (top.repos === undefined) c.fail("repos", "is required");
  else if (!Array.isArray(top.repos) || top.repos.length === 0) c.fail("repos", "must be a non-empty list");
  else {
    const dirs = new Set<string>();
    top.repos.forEach((raw, i) => {
      const f = `repos[${i}]`;
      const r = c.object(raw, f, ["name", "url", "check"]);
      if (r === undefined) return;
      const name = c.string(r.name, `${f}.name`);
      const url = c.string(r.url, `${f}.url`);
      const check = c.string(r.check, `${f}.check`);
      let dir: string | undefined;
      if (name !== undefined) {
        if (!REPO_NAME.test(name)) c.fail(`${f}.name`, `must be "owner/repo"`);
        else {
          dir = name.split("/")[1] as string;
          if (dirs.has(dir)) c.fail(`${f}.name`, `repo folder "${dir}" is already used by another repo`);
          dirs.add(dir);
        }
      }
      if (url !== undefined) checkUrl(c, url, `${f}.url`);
      if (name !== undefined && url !== undefined && check !== undefined && dir !== undefined) {
        repos.push({ name, url, check, dir });
      }
    });
  }

  const agents = c.object(top.agents, "agents", ["planner", "implementer", "reviewer"]);
  const agent = (role: "planner" | "implementer" | "reviewer"): AgentSpec | undefined => {
    const spec = c.string(agents?.[role], `agents.${role}`);
    if (spec === undefined) return undefined;
    const m = AGENT.exec(spec);
    if (m === null) c.fail(`agents.${role}`, `must be "claude-code/<model>" (Claude Code is the only agent tool)`);
    return m === null ? undefined : { tool: "claude-code", model: m[1] as string };
  };
  const implementer = agents === undefined ? undefined : agent("implementer");
  const planner = agents?.planner === undefined ? implementer : agent("planner");
  const reviewer = agents?.reviewer === undefined ? implementer : agent("reviewer");

  const limits = c.object(top.limits, "limits", ["spend_per_run_usd", "minutes_per_run", "spend_per_day_usd", "spend_per_month_usd", "spend_per_epic_usd", "child_tickets_per_epic", "ticket_depth"]);
  const spend = limits && c.positive(limits.spend_per_run_usd, "limits.spend_per_run_usd", false);
  const minutes = limits && c.positive(limits.minutes_per_run, "limits.minutes_per_run", false);
  const perDay = limits?.spend_per_day_usd === undefined ? null : (c.positive(limits.spend_per_day_usd, "limits.spend_per_day_usd", false) ?? null);
  const perMonth = limits?.spend_per_month_usd === undefined ? null : (c.positive(limits.spend_per_month_usd, "limits.spend_per_month_usd", false) ?? null);
  const perEpic = limits?.spend_per_epic_usd === undefined ? DEFAULT_SPEND_PER_EPIC : c.positive(limits.spend_per_epic_usd, "limits.spend_per_epic_usd", false);
  const children = limits?.child_tickets_per_epic === undefined ? DEFAULT_CHILDREN_PER_EPIC : c.positive(limits.child_tickets_per_epic, "limits.child_tickets_per_epic", true);
  const depth = limits?.ticket_depth === undefined ? DEFAULT_TICKET_DEPTH : c.positive(limits.ticket_depth, "limits.ticket_depth", true);

  const concurrency = c.object(top.concurrency, "concurrency", ["max_agents"]);
  const maxAgents = concurrency && c.positive(concurrency.max_agents, "concurrency.max_agents", true);

  const permissions = c.object(top.permissions, "permissions", ["push"]);
  if (permissions !== undefined && permissions.push !== "agent/*") {
    c.fail("permissions.push", `must be "agent/*"; Forge only pushes to agent/* branches`);
  }

  const egress: string[] = [];
  if (top.egress === undefined) c.fail("egress", "is required (use [] for no network)");
  else if (!Array.isArray(top.egress)) c.fail("egress", "must be a list of host names");
  else {
    top.egress.forEach((h, i) => {
      const problem = hostProblem(h);
      if (problem !== null) c.fail(`egress[${i}]`, problem);
      else egress.push(h as string);
    });
  }
  // Sites the read-only stages may read through Forge's fetch_url tool (Phase 4 task 16); Forge fetches them, not the sandbox.
  const docs: string[] = [];
  if (top.docs !== undefined) {
    if (!Array.isArray(top.docs)) c.fail("docs", "must be a list of host names");
    else
      top.docs.forEach((h, i) => {
        const problem = hostProblem(h);
        if (problem !== null) c.fail(`docs[${i}]`, problem);
        else docs.push(h as string);
      });
  }

  const neverTouch = pathList(c, top.never_touch, "never_touch");
  const alwaysNeedsYou = pathList(c, top.always_needs_you, "always_needs_you");
  const githubCheck = top.github_check ?? "enforce";
  if (githubCheck !== "enforce" && githubCheck !== "warn") c.fail("github_check", `must be "enforce" or "warn"`);
  const modelKey = top.model_key ?? "subscription";
  if (modelKey !== "subscription" && modelKey !== "api") c.fail("model_key", `must be "subscription" (your Claude login) or "api" (secrets/anthropic-api-key)`);
  const ciSecrets: string[] = [];
  if (top.agent_readable_ci_secrets !== undefined) {
    if (!Array.isArray(top.agent_readable_ci_secrets)) c.fail("agent_readable_ci_secrets", "must be a list of secret names");
    else
      top.agent_readable_ci_secrets.forEach((n, i) => {
        if (typeof n !== "string" || !SECRET_NAME.test(n)) c.fail(`agent_readable_ci_secrets[${i}]`, "must be a secret name such as DOCKER_TOKEN");
        else ciSecrets.push(n);
      });
  }

  const mcp = mcpServers(c, top.mcp);
  const reviews = top.reviews ?? ["plan", "code"];
  if (!Array.isArray(reviews) || reviews.some((x) => x !== "plan" && x !== "code" && x !== "brief")) c.fail("reviews", "must list any of plan, code and brief, or none");

  if (c.problems.length > 0) throw new ManifestError(file, c.problems);
  return {
    project: project as string,
    repos,
    agents: { planner: planner as AgentSpec, implementer: implementer as AgentSpec, reviewer: reviewer as AgentSpec },
    limits: {
      spend_per_run_usd: spend as number,
      minutes_per_run: minutes as number,
      spend_per_day_usd: perDay,
      spend_per_month_usd: perMonth,
      spend_per_epic_usd: perEpic as number,
      child_tickets_per_epic: children as number,
      ticket_depth: depth as number,
    },
    concurrency: { max_agents: maxAgents as number },
    permissions: { push: "agent/*" },
    egress,
    docs,
    never_touch: neverTouch,
    always_needs_you: alwaysNeedsYou,
    github_check: githubCheck as "enforce" | "warn",
    model_key: modelKey as "subscription" | "api",
    agent_readable_ci_secrets: ciSecrets,
    mcp,
    reviews: reviews as ("plan" | "code" | "brief")[],
  };
}

const MCP_NAME = /^[a-z][a-z0-9-]{0,30}$/;
const SECRET_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const STAGES = ["intake", "plan", "plan_review", "implement", "code_review"];

/** The `mcp` map: each server's https URL, optional secret file, stages and tools. */
function mcpServers(c: Checker, v: unknown): Record<string, McpServer> {
  const out: Record<string, McpServer> = {};
  if (v === undefined) return out;
  if (!isRecord(v)) {
    c.fail("mcp", "must be a map of server names");
    return out;
  }
  for (const [name, raw] of Object.entries(v)) {
    const f = `mcp.${name}`;
    if (!MCP_NAME.test(name)) c.fail(f, "server names are lowercase letters, digits and dashes");
    const s = c.object(raw, f, ["url", "secret", "stages", "tools"]);
    if (s === undefined) continue;
    const url = c.string(s.url, `${f}.url`);
    if (url !== undefined && URL.parse(url)?.protocol !== "https:") c.fail(`${f}.url`, "must be an https:// URL");
    const secret = s.secret === undefined ? null : c.string(s.secret, `${f}.secret`);
    if (typeof secret === "string" && !SECRET_FILE.test(secret)) c.fail(`${f}.secret`, "must be a file name in secrets/");
    const stages = s.stages;
    if (!Array.isArray(stages) || stages.length === 0 || stages.some((x) => !STAGES.includes(x as string))) {
      c.fail(`${f}.stages`, `must list stages from ${STAGES.join(", ")}`);
    }
    const tools = s.tools;
    if (!Array.isArray(tools) || tools.length === 0 || tools.some((x) => typeof x !== "string" || !TOOL_NAME.test(x))) {
      c.fail(`${f}.tools`, "must list the tool names agents may call");
    }
    if (url !== undefined && Array.isArray(stages) && Array.isArray(tools)) {
      out[name] = { url, secret: secret ?? null, stages: stages as string[], tools: tools as string[] };
    }
  }
  return out;
}

/** An optional list of repo paths: a folder ending in `/` or a glob, relative, without `..`. */
function pathList(c: Checker, v: unknown, field: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    c.fail(field, "must be a list of paths such as auth/ or **/*.sql");
    return [];
  }
  const out: string[] = [];
  v.forEach((p, i) => {
    if (typeof p !== "string" || p.trim() === "") c.fail(`${field}[${i}]`, "must be a non-empty path");
    else if (p.startsWith("/") || p.split("/").includes("..")) c.fail(`${field}[${i}]`, "must be relative to the repo, without ..");
    else out.push(p.trim());
  });
  return out;
}

function checkUrl(c: Checker, url: string, field: string): void {
  const u = URL.parse(url);
  if (u === null || (u.protocol !== "https:" && u.protocol !== "file:")) {
    return c.fail(field, "must be an https:// or file:// URL");
  }
  if (u.username !== "" || u.password !== "") c.fail(field, "must not contain credentials");
}

/** Load one project's manifest from the control repo. */
export function loadManifest(home: string, project: string): Manifest {
  const file = join(paths(home).projects, `${project}.yaml`);
  if (!PROJECT_NAME.test(project) || !existsSync(file)) {
    throw new ManifestError(file, [`no manifest for project "${project}"`]);
  }
  return parseManifest(readFileSync(file, "utf8"), file);
}

/** Load every manifest in the control repo. Throws on the first invalid one. */
export function loadManifests(home: string): Manifest[] {
  const dir = paths(home).projects;
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => parseManifest(readFileSync(join(dir, f), "utf8"), join(dir, f)));
}
