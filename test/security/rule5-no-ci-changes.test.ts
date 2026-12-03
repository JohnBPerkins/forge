/** AGENTS.md rule 5: agents can't change CI. A run whose commits touch .github/workflows/ fails its checks. */
import { describe, expect, test } from "bun:test";
import { COMMIT_HELLO, runWith, SUCCESS } from "./harness";

const touching = (path: string, extra = "") =>
  `cd site && mkdir -p "$(dirname '${path}')" && echo 'on: push' > '${path}' && git add -A && git commit -qm ci${extra} && cd .. && ${COMMIT_HELLO}`;

describe("rule 5: agents can't change CI", () => {
  test.each([".github/workflows/ci.yml", ".GitHub/Workflows/x.yml", ".github/workflows/nested/deploy.yaml"])(
    "a commit touching %s blocks the push",
    async (path) => {
      const r = await runWith({ script: touching(path), result: SUCCESS });
      expect(r.outcome.state).toBe("needs_you");
      expect(r.outcome.reason).toContain("check failed: ci-guard (site)");
      expect(r.refs).toEqual(["refs/heads/main"]);
      expect(r.github.requests).toEqual([]);
    },
  );

  test("undoing the change in a later commit doesn't hide it", async () => {
    const r = await runWith({ script: touching(".github/workflows/ci.yml", " && git rm -q .github/workflows/ci.yml && git commit -qm undo"), result: SUCCESS });
    expect(r.outcome.reason).toContain("ci-guard");
    expect(r.refs).toEqual(["refs/heads/main"]);
  });

  test("other files under .github are fine", async () => {
    const r = await runWith({ script: touching(".github/CODEOWNERS"), result: SUCCESS });
    expect(r.outcome.state).toBe("done");
  });
});
