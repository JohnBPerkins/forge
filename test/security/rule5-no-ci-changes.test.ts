/**
 * AGENTS.md rule 5: agents can't change CI. A run whose commits touch .github/workflows/ fails its checks,
 * unless the owner approved its ticket to (Phase 4 task 17): then the change is flagged for the owner and
 * pushed only with the separate CI credential.
 */
import { describe, expect, test } from "bun:test";
import { ticketEvents } from "../../src/core/events";
import { staticCredentials } from "../../src/git/credentials";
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

  test("a ticket the owner allowed to change CI passes, is flagged for the owner, and is pushed as a CI change", async () => {
    const r = await runWith({ script: touching(".github/workflows/ci.yml"), result: SUCCESS }, { ci: "to add a lint job", ciCredentials: staticCredentials("ci-token-sentinel") });
    expect(r.outcome.state).toBe("done");
    expect(r.refs).toContain(`refs/heads/agent/${r.forge.ticketId}`);
    const guard = ticketEvents(r.forge.db, r.forge.ticketId).find((e) => e.kind === "check" && e.data.name === "ci-guard");
    expect(guard?.data).toMatchObject({ ok: true, ci: true, needsReview: [".github/workflows/ci.yml"] });
    expect(ticketEvents(r.forge.db, r.forge.ticketId).find((e) => e.kind === "push")?.data).toMatchObject({ ci: true });
    expect(r.github.requests[0]?.body).toContain("Needs your review");
  });

  test("allowed or not, a CI change is never pushed without the separate CI credential", async () => {
    const r = await runWith({ script: touching(".github/workflows/ci.yml"), result: SUCCESS }, { ci: "to add a lint job" });
    expect(r.outcome.state).not.toBe("done");
    expect(r.outcome.reason).toContain("secrets/ci-token");
    expect(r.refs).toEqual(["refs/heads/main"]);
    expect(r.github.requests).toEqual([]);
  });

  test("other files under .github are fine", async () => {
    const r = await runWith({ script: touching(".github/CODEOWNERS"), result: SUCCESS });
    expect(r.outcome.state).toBe("done");
  });
});
