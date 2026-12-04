import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ciGuard } from "../../src/checks/ci-guard";
import { matchesAny, pathPolicy } from "../../src/checks/path-policy";
import { commandChecks } from "../../src/checks/command";
import { runChecks, type CheckResult } from "../../src/checks/index";
import { GITLEAKS_VERSION, secretScan } from "../../src/checks/secret-scan";
import { openState } from "../../src/core/db";
import { ticketEvents } from "../../src/core/events";
import { addTicket } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { collectCommits, type Workspace } from "../../src/git/workspace";
import { FakeRunner } from "../../src/runner/fake";
import { agentCommits, makeWorkspace, plantedAwsKey } from "../fixtures";
import { tempDir } from "../helpers";

/** A workspace whose agent committed `files` to the "site" repo, already collected into the trusted copy. */
async function worked(files: Record<string, string>, check = "true") {
  const w = await makeWorkspace(["site"], check);
  await agentCommits(w.ws, "site", files);
  const commits = await collectCommits(w.ws);
  return { ...w, commits, repo: w.ws.repos[0]! };
}

function commandInput(ws: Workspace, commits: Awaited<ReturnType<typeof collectCommits>>, home: string, over: { accept?: string | null; timeoutMs?: number } = {}) {
  const runner = new FakeRunner([home]);
  return {
    runner,
    input: { runner, ws, commits, egress: ["github.com"], accept: over.accept ?? null, cpus: 2, memoryGb: 4, timeoutMs: over.timeoutMs ?? 10_000 },
  };
}

describe("CI-file guard", () => {
  test("passes when no commit touches .github/workflows/", async () => {
    const { repo, ws } = await worked({ "src/a.ts": "x", ".github/CODEOWNERS": "* @you" });
    expect((await ciGuard(repo, ws.branch)).ok).toBe(true);
  });

  test("fails when a commit touches .github/workflows/", async () => {
    const { repo, ws } = await worked({ ".github/workflows/ci.yml": "on: push" });
    const r = await ciGuard(repo, ws.branch);
    expect(r.ok).toBe(false);
    expect(r.detail).toBe(".github/workflows/ci.yml");
  });

  test("fails even if a later commit undoes the change", async () => {
    const w = await makeWorkspace();
    await agentCommits(w.ws, "site", { ".github/workflows/x.yml": "on: push" });
    const repo = w.ws.repos[0]!;
    await git(repo.workspace, ["rm", "--quiet", ".github/workflows/x.yml"]);
    await git(repo.workspace, ["commit", "--quiet", "-m", "undo"]);
    await collectCommits(w.ws);
    expect((await ciGuard(repo, w.ws.branch)).ok).toBe(false);
  });

  test("fails when a merge commit adds a workflow file", async () => {
    const w = await makeWorkspace();
    const repo = w.ws.repos[0]!;
    await git(repo.workspace, ["checkout", "--quiet", "-b", "side"]);
    await agentCommits(w.ws, "site", { "side.txt": "x" });
    await git(repo.workspace, ["checkout", "--quiet", w.ws.branch]);
    await agentCommits(w.ws, "site", { "main.txt": "y" });
    await git(repo.workspace, ["merge", "--quiet", "--no-ff", "--no-commit", "side"]);
    mkdirSync(join(repo.workspace, ".github/workflows"), { recursive: true });
    writeFileSync(join(repo.workspace, ".github/workflows/ci.yml"), "on: push");
    await git(repo.workspace, ["add", ".github/workflows/ci.yml"]);
    await git(repo.workspace, ["commit", "--quiet", "-m", "merge side"]);
    await collectCommits(w.ws);
    const r = await ciGuard(repo, w.ws.branch);
    expect(r.ok).toBe(false);
    expect(r.detail).toBe(".github/workflows/ci.yml");
  });

  test("fails on a different case too", async () => {
    const { repo, ws } = await worked({ ".GitHub/Workflows/x.yml": "on: push" });
    expect((await ciGuard(repo, ws.branch)).ok).toBe(false);
  });
});

describe("path policy", () => {
  const policy = { never_touch: ["secrets/", "**/*.pem"], always_needs_you: ["auth/", "site/billing/**"] };

  test("folders cover everything under them; globs and repo-prefixed patterns work; case is ignored", () => {
    expect(matchesAny(["auth/"], "auth/login.ts", "site")).toEqual(["auth/"]);
    expect(matchesAny(["auth/"], "src/auth.ts", "site")).toEqual([]);
    expect(matchesAny(["**/*.pem"], "deep/dir/key.PEM", "site")).toEqual(["**/*.pem"]);
    expect(matchesAny(["site/billing/**"], "billing/plan.ts", "site")).toEqual(["site/billing/**"]);
    expect(matchesAny(["site/billing/**"], "billing/plan.ts", "api")).toEqual([]);
    expect(matchesAny(["Auth/"], "AUTH/x.ts", "site")).toEqual(["Auth/"]);
  });

  test("commits touching a never_touch path fail", async () => {
    const { repo, ws } = await worked({ "src/a.ts": "x", "deploy/server.pem": "key" });
    const r = await pathPolicy(repo, ws.branch, policy);
    expect(r).toMatchObject({ name: "paths", ok: false, detail: "deploy/server.pem" });
  });

  test("commits touching an always_needs_you path pass, flagged for review", async () => {
    const { repo, ws } = await worked({ "auth/session.ts": "x", "billing/plan.ts": "y", "README.md": "z" });
    const r = await pathPolicy(repo, ws.branch, policy);
    expect(r).toMatchObject({ ok: true, needsReview: ["auth/session.ts", "billing/plan.ts"] });
    expect(r.summary).toBe("needs your review: touches auth/session.ts, billing/plan.ts");
  });

  test("other commits pass with nothing flagged", async () => {
    const { repo, ws } = await worked({ "src/a.ts": "x" });
    const r = await pathPolicy(repo, ws.branch, policy);
    expect(r).toEqual({ name: "paths", repo: "site", ok: true, summary: "no protected paths touched" });
  });

  test("a never_touch file removed again by a later commit still fails", async () => {
    const w = await makeWorkspace();
    await agentCommits(w.ws, "site", { "secrets/token.txt": "x" });
    const repo = w.ws.repos[0]!;
    await git(repo.workspace, ["rm", "--quiet", "secrets/token.txt"]);
    await git(repo.workspace, ["commit", "--quiet", "-m", "undo"]);
    await collectCommits(w.ws);
    expect((await pathPolicy(repo, w.ws.branch, policy)).ok).toBe(false);
  });
});

describe("secret scan", () => {
  test("passes clean commits", async () => {
    const { repo, ws } = await worked({ "src/a.ts": "export const a = 1;\n" });
    expect(await secretScan(repo, ws.branch)).toMatchObject({ ok: true, summary: "no secrets found" });
  });

  test("a planted AWS key fails the scan", async () => {
    const { repo, ws } = await worked({ "config/aws.ini": plantedAwsKey() });
    const r = await secretScan(repo, ws.branch);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("possible secret");
    expect(r.detail).toContain("config/aws.ini:1 aws-access-token");
  });

  test("a key added inside a merge commit fails the scan", async () => {
    // An "evil merge": the merge commit itself adds the file, so no ordinary commit holds it.
    const w = await makeWorkspace();
    const repo = w.ws.repos[0]!;
    await git(repo.workspace, ["checkout", "--quiet", "-b", "side"]);
    await agentCommits(w.ws, "site", { "side.txt": "x" });
    await git(repo.workspace, ["checkout", "--quiet", w.ws.branch]);
    await agentCommits(w.ws, "site", { "main.txt": "y" });
    await git(repo.workspace, ["merge", "--quiet", "--no-ff", "--no-commit", "side"]);
    writeFileSync(join(repo.workspace, "aws.ini"), plantedAwsKey());
    await git(repo.workspace, ["add", "aws.ini"]);
    await git(repo.workspace, ["commit", "--quiet", "-m", "merge side"]);
    await collectCommits(w.ws);
    const r = await secretScan(repo, w.ws.branch);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("aws.ini:1 aws-access-token");
  });

  test.each(["oat01", "ort01"])("a Claude subscription token (sk-ant-%s) fails the scan", async (kind) => {
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
    const pick = (n: number) => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
    const token = ["sk-ant-", kind, "-", pick(93), "AA"].join("");
    const { repo, ws } = await worked({ "notes.txt": `token: ${token}\n` });
    const r = await secretScan(repo, ws.branch);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("notes.txt:1 anthropic-oauth-token");
  });

  /** Just the key id line, which only the aws-access-token rule flags. */
  const keyLine = () => plantedAwsKey().split("\n")[0] as string;

  test("a gitleaks:allow comment doesn't switch it off", async () => {
    const { repo, ws } = await worked({ "aws.ini": `${keyLine()} # gitleaks:allow\n` });
    expect((await secretScan(repo, ws.branch)).ok).toBe(false);
  });

  test("a .gitleaks.toml committed by the agent doesn't switch it off", async () => {
    const { repo, ws } = await worked({
      ".gitleaks.toml": '[extend]\nuseDefault = true\n[allowlist]\npaths = [".*"]\n',
      "aws.ini": `${keyLine()}\n`,
    });
    expect((await secretScan(repo, ws.branch)).ok).toBe(false);
  });

  test("a .gitleaksignore committed by the agent doesn't switch it off", async () => {
    const w = await makeWorkspace();
    await agentCommits(w.ws, "site", { "aws.ini": `${keyLine()}\n` });
    const repo = w.ws.repos[0]!;
    const sha = (await git(repo.workspace, ["rev-parse", "HEAD"])).trim();
    await agentCommits(w.ws, "site", { ".gitleaksignore": `${sha}:aws.ini:aws-access-token:1\n` });
    await collectCommits(w.ws);
    expect((await secretScan(repo, w.ws.branch)).ok).toBe(false);
  });

  test("a GITLEAKS_CONFIG in Forge's environment doesn't switch it off", async () => {
    const { repo, ws } = await worked({ "aws.ini": `${keyLine()}\n` });
    const allowAll = join(tempDir(), "allow.toml");
    writeFileSync(allowAll, '[allowlist]\npaths = [".*"]\n');
    process.env.GITLEAKS_CONFIG = allowAll;
    try {
      expect((await secretScan(repo, ws.branch)).ok).toBe(false);
    } finally {
      delete process.env.GITLEAKS_CONFIG;
    }
  });

  test("only the agent's commits are scanned", async () => {
    const { repo, ws } = await worked({ "a.txt": "a" });
    expect((await secretScan(repo, ws.branch)).ok).toBe(true);
  });

  test("a missing gitleaks fails instead of skipping", async () => {
    const { repo, ws } = await worked({ "a.txt": "a" });
    const r = await secretScan(repo, ws.branch, "/nonexistent/gitleaks");
    expect(r).toMatchObject({ ok: false, summary: `gitleaks ${GITLEAKS_VERSION} is not installed` });
  });

  test("a different gitleaks version fails", async () => {
    const { repo, ws } = await worked({ "a.txt": "a" });
    const fake = join(tempDir(), "gitleaks");
    writeFileSync(fake, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
    const r = await secretScan(repo, ws.branch, fake);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain(`needs ${GITLEAKS_VERSION}`);
  });
});

describe("check and acceptance commands", () => {
  test("run in a fresh check sandbox on the committed code only, with no secrets", async () => {
    const w = await worked({ "a.txt": "a" }, "test -f a.txt && ! test -e scratch.txt");
    writeFileSync(join(w.repo.workspace, "scratch.txt"), "left uncommitted by the agent");
    const { runner, input } = commandInput(w.ws, w.commits, w.home, { accept: "test -f site/a.txt" });

    const results = await commandChecks(input, () => {});
    expect(results.map((r) => [r.name, r.ok])).toEqual([
      ["check", true],
      ["accept", true],
    ]);
    const spec = runner.started[0]!;
    expect(spec.name).toBe("forge-check-7");
    expect(spec.mount).toBe(`${w.ws.root}-check`);
    expect(spec.env).toEqual({});
    expect(spec.egress).toEqual(["github.com"]);
    expect(await runner.list()).toEqual([]);
    expect(existsSync(spec.mount)).toBe(false);
  });

  test("a failing check stops before the acceptance command and keeps the output tail", async () => {
    const w = await worked({ "a.txt": "a" }, "echo building; echo 'TypeError: boom' >&2; exit 2");
    const { input } = commandInput(w.ws, w.commits, w.home, { accept: "true" });
    const results = await commandChecks(input, () => {});
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ name: "check", repo: "site", ok: false, summary: "failed (exit 2)" });
    expect(results[0]?.ms).toBeGreaterThanOrEqual(0);
    expect(results[0]?.detail).toContain("TypeError: boom");
  });

  test("a failing acceptance command fails", async () => {
    const w = await worked({ "a.txt": "a" });
    const { input } = commandInput(w.ws, w.commits, w.home, { accept: "test -f site/feed.xml" });
    const results = await commandChecks(input, () => {});
    expect(results.at(-1)).toMatchObject({ name: "accept", ok: false });
  });

  test("a command that runs too long is killed and fails", async () => {
    const w = await worked({ "a.txt": "a" }, "sleep 30");
    const { runner, input } = commandInput(w.ws, w.commits, w.home, { timeoutMs: 200 });
    const results = await commandChecks(input, () => {});
    expect(results[0]).toMatchObject({ ok: false });
    expect(results[0]?.summary).toContain("timed out");
    expect(await runner.list()).toEqual([]);
  });

  test("unchanged repos are checked out at their default branch and not checked", async () => {
    const w = await makeWorkspace(["api", "web"], "exit 1");
    await agentCommits(w.ws, "api", { "a.txt": "a" });
    const commits = await collectCommits(w.ws);
    w.ws.repos[0]!.check = "true";
    const { input } = commandInput(w.ws, commits, w.home, { accept: "test -f api/a.txt && test -f web/README.md" });
    const results = await commandChecks(input, () => {});
    expect(results.map((r) => [r.name, r.repo, r.ok])).toEqual([
      ["check", "api", true],
      ["accept", undefined, true],
    ]);
  });
});

describe("runChecks", () => {
  async function run(files: Record<string, string>, check = "true", accept: string | null = null) {
    const w = await worked(files, check);
    const db = openState(w.home);
    const ticket = addTicket(db, { project: "site", title: "t" });
    db.run("INSERT INTO runs (id, ticket_id, stage, state, started_at) VALUES (7, ?, 'implement', 'running', 'x')", [ticket.id]);
    const { runner, input } = commandInput(w.ws, w.commits, w.home, { accept });
    const outcome = await runChecks({ ...input, db, ticketId: ticket.id });
    const events = ticketEvents(db, ticket.id).filter((e) => e.kind === "check").map((e) => e.data as unknown as CheckResult);
    return { outcome, events, runner };
  }

  test("runs every check in order and logs each one", async () => {
    const { outcome, events } = await run({ "a.txt": "a" }, "true", "true");
    expect(outcome.ok).toBe(true);
    expect(events.map((e) => e.name)).toEqual(["ci-guard", "paths", "secret-scan", "check", "accept"]);
    expect(events).toEqual(outcome.results);
  });

  test("a planted AWS key blocks the run before any command runs", async () => {
    const { outcome, events, runner } = await run({ "aws.ini": plantedAwsKey() }, "true", "true");
    expect(outcome.ok).toBe(false);
    expect(events.map((e) => [e.name, e.ok])).toEqual([
      ["ci-guard", true],
      ["paths", true],
      ["secret-scan", false],
    ]);
    expect(runner.started).toEqual([]);
  });

  test("a workflow change stops at the CI guard", async () => {
    const { outcome, events } = await run({ ".github/workflows/ci.yml": "on: push" });
    expect(outcome.ok).toBe(false);
    expect(events.map((e) => e.name)).toEqual(["ci-guard"]);
  });

  test("a failing acceptance command fails the run", async () => {
    const { outcome } = await run({ "a.txt": "a" }, "true", "false");
    expect(outcome.ok).toBe(false);
    expect(outcome.results.at(-1)).toMatchObject({ name: "accept", ok: false });
  });
});
