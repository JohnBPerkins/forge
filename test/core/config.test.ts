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
      sandboxes: 2,
      runs_dir: "/srv/forge/.forge-runs",
    });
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

  test("control must be local in Phase 1", () => {
    expect(problems("control: github:you/forge-control\ntoken_source: file\n")[0]).toStartWith(`"control"`);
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
