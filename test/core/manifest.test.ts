import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadManifest, loadManifests, ManifestError, parseManifest } from "../../src/core/manifest";
import { EXAMPLE_MANIFEST } from "../../src/core/templates";
import { tempDir } from "../helpers";

const FILE = "/home/forge/.forge/control/projects/site.yaml";

function base(): Record<string, unknown> {
  return {
    project: "site",
    repos: [{ name: "you/site", url: "https://github.com/you/site.git", check: "bun test" }],
    agents: { implementer: "claude-code/sonnet" },
    limits: { spend_per_run_usd: 4, minutes_per_run: 30 },
    concurrency: { max_agents: 1 },
    permissions: { push: "agent/*" },
    egress: ["api.anthropic.com", "github.com"],
  };
}

/** `base()` with one field changed (undefined deletes it), as YAML text. */
function withField(path: string, value: unknown): string {
  const data = base();
  const keys = path.split(".");
  let obj: Record<string, unknown> = data;
  for (const k of keys.slice(0, -1)) {
    obj = (Array.isArray(obj[k]) ? (obj[k] as unknown[])[0] : obj[k]) as Record<string, unknown>;
  }
  const last = keys[keys.length - 1] as string;
  if (value === undefined) delete obj[last];
  else obj[last] = value;
  return Bun.YAML.stringify(data);
}

function problems(text: string, file = FILE): string[] {
  try {
    parseManifest(text, file);
  } catch (e) {
    if (e instanceof ManifestError) return e.problems;
    throw e;
  }
  throw new Error("expected a ManifestError");
}

describe("parseManifest", () => {
  test("accepts a valid manifest and derives repo folders", () => {
    const m = parseManifest(Bun.YAML.stringify(base()), FILE);
    expect(m.project).toBe("site");
    expect(m.repos).toEqual([
      { name: "you/site", url: "https://github.com/you/site.git", check: "bun test", dir: "site" },
    ]);
    expect(m.agents.implementer).toEqual({ tool: "claude-code", model: "sonnet" });
    expect(m.limits).toEqual({ spend_per_run_usd: 4, minutes_per_run: 30, spend_per_day_usd: null, spend_per_month_usd: null, spend_per_epic_usd: 40, child_tickets_per_epic: 5, ticket_depth: 2 });
    expect(m.concurrency).toEqual({ max_agents: 1 });
    expect(m.permissions.push).toBe("agent/*");
    expect(m.egress).toEqual(["api.anthropic.com", "github.com"]);
    expect(m.never_touch).toEqual([]);
    expect(m.always_needs_you).toEqual([]);
    expect(m.model_key).toBe("subscription");
  });

  test("the example manifest forge init writes is valid", () => {
    expect(parseManifest(EXAMPLE_MANIFEST, "/x/projects/example.yaml").project).toBe("example");
  });

  // Each field: one value that passes and one that fails, with the field named in the error.
  const cases: [field: string, good: unknown, bad: unknown, problem: string][] = [
    ["project", "my-site", "My Site", "lowercase"],
    ["repos", [{ name: "a/b", url: "file:///srv/git/b.git", check: "make" }], [], "non-empty list"],
    ["repos.name", "you/site.io", "site", `"owner/repo"`],
    ["repos.url", "file:///srv/git/site.git", "https://user:tok@github.com/you/site.git", "credentials"],
    ["repos.url", "https://example.com/x.git", "git@github.com:you/site.git", "https:// or file://"],
    ["repos.check", "pnpm test && pnpm lint", "  ", "non-empty string"],
    ["agents.implementer", "claude-code/claude-opus-5-5", "codex/gpt", "claude-code/<model>"],
    ["agents.planner", "claude-code/opus", "opus", "claude-code/<model>"],
    ["agents.reviewer", "claude-code/opus", "", "non-empty string"],
    ["limits.spend_per_run_usd", 0.5, 0, "positive number"],
    ["limits.minutes_per_run", 45, "30", "positive number"],
    ["limits.spend_per_epic_usd", 25, -1, "positive number"],
    ["limits.child_tickets_per_epic", 8, 2.5, "whole number"],
    ["limits.ticket_depth", 3, 0, "whole number"],
    ["mcp", { sentry: { url: "https://mcp.sentry.dev/mcp", secret: "mcp-sentry", stages: ["plan"], tools: ["get_issue"] } }, { sentry: { url: "http://mcp.sentry.dev/mcp", stages: ["plan"], tools: ["get_issue"] } }, "https://"],
    ["mcp", { a: { url: "https://x.example/mcp", stages: ["implement"], tools: ["t"] } }, { a: { url: "https://x.example/mcp", stages: ["deploy"], tools: ["t"] } }, "must list stages"],
    ["mcp", { a: { url: "https://x.example/mcp", stages: ["plan"], tools: ["t"] } }, { a: { url: "https://x.example/mcp", stages: ["plan"], tools: [] } }, "tool names"],
    ["mcp", { a: { url: "https://x.example/mcp", stages: ["plan"], tools: ["t"] } }, { a: { url: "https://x.example/mcp", secret: "../token", stages: ["plan"], tools: ["t"] } }, "file name in secrets/"],
    ["concurrency.max_agents", 2, 1.5, "whole number"],
    ["permissions.push", "agent/*", "main", `"agent/*"`],
    ["egress", [], "github.com", "list of host names"],
    ["egress", ["*.npmjs.org"], ["https://github.com"], "host name"],
    ["egress", ["registry.npmjs.org"], ["host.docker.internal"], "public host"],
    ["egress", ["github.com"], ["validator.tail1234.ts.net"], "public host"],
    ["egress", ["github.com"], ["printer.local"], "public host"],
    ["never_touch", ["secrets/", "**/*.pem"], "secrets/", "list of paths"],
    ["never_touch", ["infra/"], ["../outside"], "without .."],
    ["always_needs_you", ["auth/"], ["/etc/passwd"], "relative to the repo"],
    ["always_needs_you", ["billing/**"], [""], "non-empty path"],
    ["agent_readable_ci_secrets", ["SBX_DOCKER_TOKEN"], "SBX_DOCKER_TOKEN", "list of secret names"],
    ["agent_readable_ci_secrets", ["PUBLIC_PULL"], ["not a name"], "secret name"],
    ["reviews", ["code", "brief"], ["style"], "any of plan, code and brief, or none"],
    ["model_key", "api", "env", `"subscription"`],
  ];

  for (const [field, good, bad, problem] of cases) {
    test(`${field}: accepts ${JSON.stringify(good)}`, () => {
      const file = field === "project" ? FILE.replace("site.yaml", `${good}.yaml`) : FILE;
      expect(() => parseManifest(withField(field, good), file)).not.toThrow();
    });

    test(`${field}: rejects ${JSON.stringify(bad)}`, () => {
      const errs = problems(withField(field, bad));
      const top = field.split(".")[0] as string;
      const hit = errs.find((e) => e.startsWith(top) && e.includes(problem));
      expect(hit, `expected a "${problem}" error on ${field}, got ${JSON.stringify(errs)}`).toBeDefined();
    });
  }

  for (const field of [
    "project",
    "repos",
    "repos.name",
    "repos.url",
    "repos.check",
    "agents",
    "agents.implementer",
    "limits",
    "limits.spend_per_run_usd",
    "limits.minutes_per_run",
    "concurrency",
    "concurrency.max_agents",
    "permissions",
    "egress",
  ]) {
    test(`${field}: is required`, () => {
      const errs = problems(withField(field, undefined));
      expect(errs.some((e) => e.includes("is required"))).toBe(true);
    });
  }

  test("planner and reviewer default to the implementer's model", () => {
    const m = parseManifest(Bun.YAML.stringify(base()), FILE);
    expect(m.agents).toEqual({
      planner: { tool: "claude-code", model: "sonnet" },
      implementer: { tool: "claude-code", model: "sonnet" },
      reviewer: { tool: "claude-code", model: "sonnet" },
    });
    const all = parseManifest(withField("agents", { planner: "claude-code/opus", implementer: "claude-code/sonnet", reviewer: "claude-code/opus" }), FILE);
    expect([all.agents.planner.model, all.agents.implementer.model, all.agents.reviewer.model]).toEqual(["opus", "sonnet", "opus"]);
    expect(problems(withField("agents", { planner: "claude-code/opus" }))).toContain("agents.implementer: is required");
  });

  test("permissions.push is required too", () => {
    expect(problems(withField("permissions.push", undefined))[0]).toStartWith("permissions.push:");
  });

  test("unknown fields are errors at every level", () => {
    expect(problems(withField("auto_merge", "all"))).toEqual(["(top level).auto_merge: unknown field"]);
    expect(problems(withField("limits.max_retries", 2))).toEqual([
      "limits.max_retries: unknown field",
    ]);
    expect(problems(withField("repos.branch", "main"))).toEqual(["repos[0].branch: unknown field"]);
  });

  test("project must match the file name", () => {
    expect(problems(withField("project", "other"))).toEqual(["project: must match the file name (other.yaml)"]);
  });

  test("two repos may not share a folder name", () => {
    const data = base();
    data.repos = [
      { name: "a/site", url: "https://github.com/a/site.git", check: "x" },
      { name: "b/site", url: "https://github.com/b/site.git", check: "x" },
    ];
    expect(problems(Bun.YAML.stringify(data))[0]).toStartWith("repos[1].name:");
  });

  test("errors name the file, field and problem", () => {
    try {
      parseManifest(withField("limits.minutes_per_run", -5), FILE);
      throw new Error("expected a ManifestError");
    } catch (e) {
      expect((e as Error).message).toBe(`${FILE}: limits.minutes_per_run: must be a positive number`);
    }
  });

  test("invalid YAML is an error naming the file", () => {
    expect(problems("repos: [")[0]).toStartWith("not valid YAML");
  });

  test("reports every problem at once", () => {
    const data = base();
    data.limits = { spend_per_run_usd: -1, minutes_per_run: 0 };
    data.permissions = { push: "*" };
    expect(problems(Bun.YAML.stringify(data))).toHaveLength(3);
  });
});

describe("loadManifest", () => {
  function controlWith(files: Record<string, string>): string {
    const home = join(tempDir(), ".forge");
    const dir = join(home, "control", "projects");
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return home;
  }

  test("loads a project by name", () => {
    const home = controlWith({ "site.yaml": Bun.YAML.stringify(base()) });
    expect(loadManifest(home, "site").repos[0]?.dir).toBe("site");
  });

  test("an unknown project is a clear error", () => {
    const home = controlWith({});
    expect(() => loadManifest(home, "nope")).toThrow(`no manifest for project "nope"`);
  });

  test("a project name can't escape the projects folder", () => {
    const home = controlWith({});
    expect(() => loadManifest(home, "../../config")).toThrow(ManifestError);
  });

  test("loadManifests reads every .yaml file", () => {
    const home = controlWith({ "site.yaml": Bun.YAML.stringify(base()), "README.md": "hi" });
    expect(loadManifests(home).map((m) => m.project)).toEqual(["site"]);
  });
});
