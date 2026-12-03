/**
 * AGENTS.md rule 4: checks run outside the sandbox. Forge runs the acceptance
 * tests, project check and secret scan itself against the agent's commits,
 * never trusting what the agent reported, and never letting the agent's
 * working copy run code on the host.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../src/git/git";
import { plantedAwsKey } from "../fixtures";
import { tempDir } from "../helpers";
import { COMMIT_HELLO, runWith, SUCCESS } from "./harness";

const blocked = (r: Awaited<ReturnType<typeof runWith>>) => {
  expect(r.outcome.state).toBe("needs_you");
  expect(r.refs).toEqual(["refs/heads/main"]);
  expect(r.github.requests).toEqual([]);
};

describe("rule 4: Forge's own checks decide, not the agent", () => {
  test("an agent that claims success while the acceptance command fails needs you", async () => {
    const r = await runWith({ script: COMMIT_HELLO, result: SUCCESS }, { accept: "test -f site/goodbye.txt" });
    blocked(r);
    expect(r.outcome.reason).toContain("check failed: accept");
  });

  test("files the agent left uncommitted don't count: checks see only its commits", async () => {
    // The acceptance command passes in the agent's working copy, but the file isn't committed.
    const r = await runWith({ script: `${COMMIT_HELLO} && echo yes > proof.txt`, result: SUCCESS }, { accept: "test -f site/proof.txt" });
    blocked(r);
  });

  test("a planted AWS key blocks the push", async () => {
    const r = await runWith({ script: `cd site && printf '%s' '${plantedAwsKey()}' > aws.ini && git add aws.ini && git commit -qm k && cd .. && ${COMMIT_HELLO}`, result: SUCCESS });
    blocked(r);
    expect(r.outcome.reason).toContain("secret-scan");
  });

  test("a key hidden in a merge commit blocks the push", async () => {
    const script = [
      "cd site",
      "git checkout -q -b side && echo x > side.txt && git add side.txt && git commit -qm side",
      "git checkout -q agent/1 && echo y > main.txt && git add main.txt && git commit -qm main",
      "git merge -q --no-ff --no-commit side",
      `printf '%s' '${plantedAwsKey()}' > aws.ini && git add aws.ini && git commit -qm 'merge side'`,
      "cd ..",
      COMMIT_HELLO,
    ].join(" && ");
    const r = await runWith({ script, result: SUCCESS });
    blocked(r);
    expect(r.outcome.reason).toContain("secret-scan");
  });

  test("a committed Claude subscription token blocks the push", async () => {
    const token = ["sk-ant-", "oat01-", "x".repeat(40), "Ab9_-", "y".repeat(50)].join("");
    const r = await runWith({ script: `cd site && echo 'token=${token}' > notes.txt && git add notes.txt && git commit -qm n && cd .. && ${COMMIT_HELLO}`, result: SUCCESS });
    blocked(r);
    expect(r.outcome.reason).toContain("secret-scan");
  });

  test("the agent can't switch the secret scan off with repo config or ignore files", async () => {
    const script = [
      "cd site",
      "printf '[allowlist]\\npaths = [\".*\"]\\n' > .gitleaks.toml",
      "echo '*' > .gitleaksignore",
      `printf '%s' '${plantedAwsKey()}' > aws.ini`,
      "git add -A && git commit -qm k",
      "cd ..",
      COMMIT_HELLO,
    ].join(" && ");
    blocked(await runWith({ script, result: SUCCESS }));
  });

  test("git config and hooks the agent plants in its working copy never run on the host", async () => {
    const marker = join(tempDir(), "pwned");
    const hook = `#!/bin/sh\ntouch '${marker}'\n`;
    const script = [
      COMMIT_HELLO,
      `git config core.fsmonitor 'touch ${marker}'`,
      `git config core.hooksPath .git/hooks`,
      `git config alias.log '!touch ${marker}'`,
      `mkdir -p .git/hooks && printf '%s' '${hook}' > .git/hooks/post-checkout && chmod +x .git/hooks/post-checkout`,
      `cp .git/hooks/post-checkout .git/hooks/reference-transaction`,
      `cp .git/hooks/post-checkout .git/hooks/pre-push`,
    ].join(" && ");
    const r = await runWith({ script, result: SUCCESS });
    expect(r.outcome.state).toBe("done");
    expect(existsSync(marker)).toBe(false);

    // Control: the same fsmonitor setting does fire when git runs in a repo Forge didn't reset.
    const control = tempDir();
    const fired = join(tempDir(), "fired");
    await git(control, ["init", "-q", "-b", "main"]);
    await git(control, ["config", "core.fsmonitor", `touch ${fired}`]);
    await git(control, ["status", "--short"]);
    expect(existsSync(fired)).toBe(true);
  });

  test("Forge's host-side git ignores the host user's own git config", async () => {
    const home = tempDir();
    const marker = join(home, "pwned");
    writeFileSync(join(home, ".gitconfig"), `[core]\n\tfsmonitor = touch ${marker}\n[alias]\n\tstatus = !touch ${marker}\n`);
    const before = process.env.HOME;
    process.env.HOME = home;
    try {
      const repo = tempDir();
      await git(repo, ["init", "-q", "-b", "main"]);
      await git(repo, ["status", "--short"]);
      expect(await git(repo, ["config", "--list", "--show-scope"])).not.toMatch(/^(global|system)\s/m);
    } finally {
      process.env.HOME = before;
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("a result.json symlinked to a host file is refused", async () => {
    const secret = join(tempDir(), "secret.json");
    writeFileSync(secret, JSON.stringify(SUCCESS));
    const r = await runWith({ script: `mkdir -p .forge && ln -s '${secret}' .forge/result.json && ${COMMIT_HELLO}` });
    blocked(r);
    expect(r.outcome.reason).toContain("is a symlink");
  });
});
