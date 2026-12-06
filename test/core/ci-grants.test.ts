import { afterEach, describe, expect, test } from "bun:test";
import { FakeAgent } from "../../src/agents/fake";
import { approveEpic, runPlan } from "../../src/core/epics";
import { buildPrompt } from "../../src/core/prompt";
import { parseResult } from "../../src/core/result";
import { addIdea, getTicket, setSpec, transition } from "../../src/core/tickets";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { OWNER_HEADER, startAdminServer, WRITE_HEADER, type AdminServer } from "../../src/server/admin";
import { makeToyForge } from "../fixtures";

const child = (over: object = {}) => ({ key: "lint", title: "Add a lint job", body: "", paths: ["site/.github/workflows/lint.yml"], accept: null, depends_on: [], ...over });
const plan = (children: object[]) => ({ version: 2, stage: "plan", outcome: "success", summary: "s", children });

describe("CI grants", () => {
  test("a planned ticket says why it must change CI, and approving the plan grants it to that ticket alone", async () => {
    expect(parseResult(JSON.stringify(plan([child({ ci: "" })])), "plan")).toEqual({ ok: false, errors: [`"children[0].ci" must say why the ticket has to change CI, or be null`] });
    const s = await makeToyForge({ planner: "opus" });
    transition(s.db, s.ticketId, "needs_you");
    const idea = addIdea(s.db, "Lint in CI.");
    setSpec(s.db, idea.id, { project: "toy", new_project: null, title: "Lint", body: "Run the linter in CI." });
    s.db.run("UPDATE tickets SET type = 'epic' WHERE id = ?", [idea.id]);
    transition(s.db, idea.id, "running");
    const agent = new FakeAgent({ result: plan([child({ ci: "the lint job lives in a workflow" }), child({ key: "docs", title: "Document it", paths: ["site/README.md"] })]) });
    await runPlan({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github: new FakeGitHubClient() }, idea.id);
    const [lint, docs] = approveEpic(s.db, s.home, idea.id);
    expect(lint!.ci).toBe("the lint job lives in a workflow");
    expect(docs!.ci).toBeNull();
  });

  test("the implementer's prompt says it may change CI, and why, only when it may", async () => {
    const s = await makeToyForge();
    const manifest = { repos: [] } as unknown as Parameters<typeof buildPrompt>[2];
    const t = getTicket(s.db, s.ticketId)!;
    expect(buildPrompt("# x", t, manifest)).not.toContain("You may change CI");
    const granted = buildPrompt("# x", { ...t, ci: "to add a lint job" }, manifest);
    expect(granted).toContain("## You may change CI on this ticket");
    expect(granted).toContain("to add a lint job");
    expect(buildPrompt("# x", { ...t, ci: "to add a lint job" }, manifest, "code_review")).not.toContain("You may change CI");
  });
});

describe("admin API: a ticket that may change CI", () => {
  let server: AdminServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  test("the owner grants it when adding the ticket, with a reason", async () => {
    const s = await makeToyForge();
    server = startAdminServer({ db: s.db, home: s.home, owners: ["o@example.com"], sandboxes: 1 }, 0);
    const add = (body: object) =>
      fetch(`${server!.url}/api/tickets`, { method: "POST", headers: { [OWNER_HEADER]: "o@example.com", [WRITE_HEADER]: "1", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    // Letting a ticket change CI loosens a permission: sign in again first.
    expect((await add({ project: "toy", title: "Add a lint job", ci: "the job lives in a workflow" })).status).toBe(428);
    const h = { [OWNER_HEADER]: "o@example.com", [WRITE_HEADER]: "1", "Content-Type": "application/json" };
    await fetch(`${server!.url}/api/access/passphrase`, { method: "PUT", headers: h, body: JSON.stringify({ next: "correct horse battery" }) });
    expect((await fetch(`${server!.url}/api/access/sign-in`, { method: "POST", headers: h, body: JSON.stringify({ passphrase: "correct horse battery" }) })).status).toBe(200);
    const r = await add({ project: "toy", title: "Add a lint job", ci: "the job lives in a workflow" });
    expect(r.status).toBe(201);
    expect(((await r.json()) as { ticket: { ci: string | null } }).ticket.ci).toBe("the job lives in a workflow");
    const plain = await add({ project: "toy", title: "Fix a typo" });
    expect(((await plain.json()) as { ticket: { ci: string | null } }).ticket.ci).toBeNull();
  });
});
