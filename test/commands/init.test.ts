import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { main } from "../../src/cli";
import { git } from "../../src/git/git";
import { capture, tempDir } from "../helpers";

/** Every path under `dir` with its size and mtime, to prove a second run touches nothing. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const s = statSync(full);
      out.push(`${relative(dir, full)} ${s.isDirectory() ? "dir" : s.size} ${s.mtimeMs}`);
      if (s.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

describe("forge init", () => {
  test("first run creates the folders, config and a committed control repo", async () => {
    const root = tempDir();
    const env = { FORGE_HOME: join(root, ".forge") };
    const io = capture();

    expect(await main(["init"], io, env)).toBe(0);

    const home = env.FORGE_HOME;
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, "secrets")).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, "config.yaml")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(root, ".forge-runs"))).toBe(true);
    expect(readFileSync(join(home, "control/projects/example.yaml"), "utf8")).toContain("project: example");
    expect(readFileSync(join(home, "control/prompts/implement.md"), "utf8")).toContain("result.json");

    const control = join(home, "control");
    expect((await git(control, ["status", "--porcelain"])).trim()).toBe("");
    expect((await git(control, ["ls-files"])).trim().split("\n")).toEqual([
      "projects/example.yaml",
      "prompts/brief.md",
      "prompts/code-review.md",
      "prompts/implement.md",
      "prompts/intake.md",
      "prompts/job.md",
      "prompts/plan-review.md",
      "prompts/plan.md",
    ]);
    expect(io.stdout.every((l) => l.startsWith("created"))).toBe(true);
  });

  test("a second run changes nothing", async () => {
    const root = tempDir();
    const env = { FORGE_HOME: join(root, ".forge") };
    expect(await main(["init"], capture(), env)).toBe(0);
    const before = snapshot(root);
    const commits = await git(join(env.FORGE_HOME, "control"), ["rev-list", "--all"]);

    const io = capture();
    expect(await main(["init"], io, env)).toBe(0);

    expect(snapshot(root)).toEqual(before);
    expect(await git(join(env.FORGE_HOME, "control"), ["rev-list", "--all"])).toBe(commits);
    expect(io.stdout.every((l) => l.startsWith("kept"))).toBe(true);
  });

  test("a malformed config fails with an error naming the file and field", async () => {
    const root = tempDir();
    const env = { FORGE_HOME: join(root, ".forge") };
    expect(await main(["init"], capture(), env)).toBe(0);
    writeFileSync(join(env.FORGE_HOME, "config.yaml"), "control: local\ntoken_source: file\nsandboxes: lots\n");

    const io = capture();
    expect(await main(["init"], io, env)).toBe(1);
    const err = io.stderr.join("\n");
    expect(err).toContain(join(env.FORGE_HOME, "config.yaml"));
    expect(err).toContain(`"sandboxes"`);
  });

  test("an existing config with a custom runs_dir is respected", async () => {
    const root = tempDir();
    const env = { FORGE_HOME: join(root, ".forge") };
    mkdirSync(env.FORGE_HOME);
    writeFileSync(
      join(env.FORGE_HOME, "config.yaml"),
      `control: local\ntoken_source: file\nruns_dir: ${join(root, "elsewhere")}\n`,
    );

    expect(await main(["init"], capture(), env)).toBe(0);
    expect(existsSync(join(root, "elsewhere"))).toBe(true);
    expect(existsSync(join(root, ".forge-runs"))).toBe(false);
  });
});
