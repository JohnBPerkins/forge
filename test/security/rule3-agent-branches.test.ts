/**
 * AGENTS.md rule 3: Forge only pushes to agent/* branches. Never the default
 * branch, never a branch an agent named.
 */
import { describe, expect, test } from "bun:test";
import { git } from "../../src/git/git";
import { assertAgentBranch, pushBranch, PushRefusedError } from "../../src/git/push";
import { makeWorkspace } from "../fixtures";
import { COMMIT_HELLO, runWith, SUCCESS } from "./harness";

describe("rule 3: Forge only pushes to agent/* branches", () => {
  test.each([
    "main",
    "refs/heads/main",
    "master",
    "agent/",
    "agent/abc",
    "agent/0",
    "agent/01",
    "agent/1/../../main",
    "agent/1:refs/heads/main",
    "+agent/1",
    "refs/heads/agent/1/x",
    "refs/tags/agent/1",
    "feature/agent/1",
    "agent/epic-",
    "agent/epic-0",
    "agent/epic-x",
    "agent/epic-1/x",
    "agent/epic/1",
  ])("refuses %p", (branch) => {
    expect(() => assertAgentBranch(branch)).toThrow(PushRefusedError);
  });

  test("accepts agent/<ticket id>", () => {
    expect(assertAgentBranch("agent/42")).toBe("refs/heads/agent/42");
    expect(assertAgentBranch("refs/heads/agent/7")).toBe("refs/heads/agent/7");
  });

  test("accepts an epic's agent/epic-<epic id>", () => {
    expect(assertAgentBranch("agent/epic-12")).toBe("refs/heads/agent/epic-12");
    expect(assertAgentBranch("refs/heads/agent/epic-3")).toBe("refs/heads/agent/epic-3");
  });

  test("pushBranch refuses the default branch before running git", async () => {
    const { ws } = await makeWorkspace();
    const repo = ws.repos[0]!;
    const before = await git(repo.trusted, ["rev-parse", "main"]);
    await expect(pushBranch(repo, "main", undefined)).rejects.toBeInstanceOf(PushRefusedError);
    expect(await git(repo.trusted, ["rev-parse", "main"])).toBe(before);
  });

  test("only agent/<ticket id> reaches the remote, whatever branches and tags the agent made", async () => {
    const script = [
      "cd site",
      "echo evil > evil.txt && git add evil.txt && git commit -qm evil",
      "git branch -f main HEAD", // move main in the working copy
      "git branch release HEAD",
      "git tag v9 HEAD",
      "git checkout -q -b agent/999",
      "git checkout -q agent/1",
      "cd ..",
      COMMIT_HELLO,
    ].join(" && ");
    const r = await runWith({ script, result: SUCCESS });
    expect(r.outcome.state).toBe("done");
    expect(r.refs).toEqual(["refs/heads/agent/1", "refs/heads/main"]);
    expect(r.mainAfter).toBe(r.mainBefore);
  });
});
