import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigError, parseConfig } from "../../src/core/config";
import { forgeHome } from "../../src/core/paths";

const HOME = "/srv/forge/.forge";
const FILE = `${HOME}/config.yaml`;
const valid = "control: local\ntoken_source: file\nsandboxes: 2\n";

function problems(text: string): string[] {
  try {
    parseConfig(text, FILE, HOME);
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  throw new Error("expected a ConfigError");
}

describe("parseConfig", () => {
  test("accepts a valid config and defaults runs_dir beside the control folder", () => {
    expect(parseConfig(valid, FILE, HOME)).toEqual({
      control: "local",
      token_source: "file",
      github_app_id: null,
      github_client_id: null,
      new_repos: null,
      sandboxes: 2,
      runs_dir: "/srv/forge/.forge-runs",
      admin_port: 7420,
      owners: [],
      spend_per_month_usd: null,
      intake_agent: { tool: "claude-code", model: "opus" },
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      flag_waiting_days: 3,
      instance: "production",
      registry_mirror: null,
      sandbox_cpus: 2,
      sandbox_memory_gb: 4,
    });
  });

  test("time_zone and flag_waiting_days", () => {
    expect(parseConfig(`${valid}time_zone: Asia/Tokyo\nflag_waiting_days: 5\n`, FILE, HOME)).toMatchObject({ time_zone: "Asia/Tokyo", flag_waiting_days: 5 });
    expect(() => parseConfig(`${valid}time_zone: Mars/Olympus\n`, FILE, HOME)).toThrow('"time_zone"');
    expect(() => parseConfig(`${valid}flag_waiting_days: 0\n`, FILE, HOME)).toThrow('"flag_waiting_days"');
  });

  test("intake_agent names the agent that turns ideas into specs", () => {
    expect(parseConfig(`${valid}intake_agent: claude-code/sonnet\n`, FILE, HOME).intake_agent).toEqual({ tool: "claude-code", model: "sonnet" });
    expect(() => parseConfig(`${valid}intake_agent: opus\n`, FILE, HOME)).toThrow('"intake_agent": must be "claude-code/<model>"');
  });

  test("reads admin_port and owners", () => {
    const c = parseConfig(`${valid}admin_port: 8000\nowners: [you@example.com]\n`, FILE, HOME);
    expect(c.admin_port).toBe(8000);
    expect(c.owners).toEqual(["you@example.com"]);
  });

  test("rejects a bad admin_port or owners list", () => {
    expect(problems(`${valid}admin_port: 70000\n`)[0]).toContain('"admin_port"');
    expect(problems(`${valid}admin_port: http\n`)[0]).toContain('"admin_port"');
    expect(problems(`${valid}owners: you@example.com\n`)[0]).toContain('"owners"');
    expect(problems(`${valid}owners: [""]\n`)[0]).toContain('"owners"');
  });

  test("token_source github-app needs github_app_id; file doesn't take one", () => {
    const c = parseConfig("control: local\ntoken_source: github-app\ngithub_app_id: 123456\n", FILE, HOME);
    expect(c.token_source).toBe("github-app");
    expect(c.github_app_id).toBe(123456);
    expect(problems("control: local\ntoken_source: github-app\n")[0]).toContain('"github_app_id"');
    expect(problems("control: local\ntoken_source: github-app\ngithub_app_id: abc\n")[0]).toContain('"github_app_id"');
    expect(problems(`${valid}github_app_id: 123456\n`)[0]).toContain("only used with token_source: github-app");
    expect(problems("control: local\ntoken_source: keychain-pat\n")[0]).toContain('"token_source"');
  });

  test("github_client_id signs the owner in for approvals, with the App only", () => {
    const app = "control: local\ntoken_source: github-app\ngithub_app_id: 123456\n";
    expect(parseConfig(`${app}github_client_id: Iv23liAbCdEf123456\n`, FILE, HOME).github_client_id).toBe("Iv23liAbCdEf123456");
    expect(problems(`${app}github_client_id: 123456\n`)[0]).toContain("client ID");
    expect(problems(`${app}github_client_id: "Iv23 li"\n`)[0]).toContain("client ID");
    expect(problems(`${valid}github_client_id: Iv23liAbCdEf123456\n`)[0]).toContain("only used with token_source: github-app");
  });

  test("new_repos says how Forge makes a repo for a project from an idea, and needs your GitHub sign-in", () => {
    const app = "control: local\ntoken_source: github-app\ngithub_app_id: 123456\ngithub_client_id: Iv23liAbCdEf123456\n";
    const ok = `${app}new_repos:\n  template: you/forge-template\n  check: bun test\n  status_checks: [test]\n`;
    expect(parseConfig(ok, FILE, HOME).new_repos).toEqual({ template: "you/forge-template", check: "bun test", status_checks: ["test"], private: true });
    expect(parseConfig(`${ok}  private: false\n`, FILE, HOME).new_repos?.private).toBe(false);
    expect(problems(`${app}new_repos:\n  template: forge-template\n  check: bun test\n  status_checks: [test]\n`)[0]).toContain("owner/repo");
    expect(problems(`${app}new_repos:\n  template: you/t\n  check: bun test\n  status_checks: []\n`)[0]).toContain("status_checks");
    expect(problems(`${app}new_repos:\n  template: you/t\n  check: bun test\n  status_checks: [test]\n  owner: me\n`)[0]).toContain("unknown field");
    const noSignIn = "control: local\ntoken_source: github-app\ngithub_app_id: 123456\nnew_repos:\n  template: you/t\n  check: bun test\n  status_checks: [test]\n";
    expect(problems(noSignIn)[0]).toContain("needs github_client_id");
  });

  test("defaults sandboxes to 3", () => {
    expect(parseConfig("control: local\ntoken_source: file\n", FILE, HOME).sandboxes).toBe(3);
  });

  test("expands ~ in runs_dir", () => {
    const c = parseConfig(`${valid}runs_dir: ~/runs\n`, FILE, HOME);
    expect(c.runs_dir).toBe(join(homedir(), "runs"));
  });

  test("malformed YAML is a clear error naming the file", () => {
    try {
      parseConfig("control: [local\n", FILE, HOME);
      throw new Error("expected a ConfigError");
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toContain(FILE);
      expect((e as Error).message).toContain("not valid YAML");
    }
  });

  test("a list instead of a mapping is rejected", () => {
    expect(problems("- control\n")).toEqual(["must be a YAML mapping"]);
  });

  test("unknown fields are errors", () => {
    expect(problems(`${valid}sandbox: 4\n`)).toContain(`"sandbox": unknown field`);
  });

  test("control is local or a GitHub repo", () => {
    expect(parseConfig("control: github:you/forge-control\ntoken_source: file\n", FILE, HOME).control).toBe("github:you/forge-control");
    expect(problems("control: gitlab:you/forge-control\ntoken_source: file\n")[0]).toStartWith(`"control"`);
  });

  test("token_source must be file in Phase 1", () => {
    expect(problems("control: local\ntoken_source: keychain-pat\n")[0]).toStartWith(`"token_source"`);
  });

  test.each([0, -1, 1.5, "3"])("sandboxes %p is rejected", (n) => {
    expect(problems(`control: local\ntoken_source: file\nsandboxes: ${JSON.stringify(n)}\n`)[0]).toStartWith(
      `"sandboxes"`,
    );
  });

  test("runs_dir must be absolute", () => {
    expect(problems(`${valid}runs_dir: runs\n`)[0]).toContain("absolute");
  });

  test("runs_dir may not be inside the control folder", () => {
    expect(problems(`${valid}runs_dir: ${HOME}/runs\n`)[0]).toContain("mounted into sandboxes");
  });

  test("runs_dir may not contain the control folder", () => {
    expect(problems(`${valid}runs_dir: /srv/forge\n`)[0]).toContain("mounted into sandboxes");
  });

  test("reports every problem at once", () => {
    expect(problems("control: x\ntoken_source: y\nsandboxes: 0\nextra: 1\n")).toHaveLength(4);
  });
});

describe("forgeHome", () => {
  test("honours FORGE_HOME", () => {
    expect(forgeHome({ FORGE_HOME: "/tmp/fh" })).toBe("/tmp/fh");
  });

  test("defaults to ~/.forge", () => {
    expect(forgeHome({})).toBe(join(homedir(), ".forge"));
  });
});
