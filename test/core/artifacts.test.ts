import { afterEach, describe, expect, test } from "bun:test";
import { FakeAgent } from "../../src/agents/fake";
import { checkArtifact, getArtifact, gradeQuiz, MAX_CITES, parseQuiz, quizView, storeArtifact, ticketArtifacts, type Quiz } from "../../src/core/artifacts";
import { runTicket } from "../../src/core/flow";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { adminHandler, OWNER_HEADER, WRITE_HEADER } from "../../src/server/admin";
import { AgentApi } from "../../src/server/agent";
import { makeToyForge } from "../fixtures";

const QUIZ = {
  questions: [
    { prompt: "Where does Forge push?", options: ["main", "agent/<id>", "any branch"], answer: 1, explanation: "Only agent/<ticket id> branches, after its checks." },
    { prompt: "Who runs the checks?", options: ["the agent", "Forge, outside the sandbox"], answer: 1, explanation: "Checks never trust what the agent reported." },
  ],
};
const REPORT = {
  sections: [
    { heading: "Summary", text: "Spend fell this week." },
    { heading: "By day", table: { columns: ["Day", "USD"], rows: [["Mon", 3.5], ["Tue", 1.25]] } },
    { heading: "Trend", chart: { kind: "bar", labels: ["Mon", "Tue"], series: [{ name: "USD", values: [3.5, 1.25] }] } },
  ],
};

const apis: AgentApi[] = [];
afterEach(async () => {
  for (const a of apis.splice(0)) await a.stop();
});

/** The toy ticket run by a fake agent that publishes through Forge's MCP endpoint, the way a real one would. */
async function published(payloads: { name: string; type: string; title: string; content: unknown }[]) {
  const s = await makeToyForge({ accept: "true" });
  const api = new AgentApi({ db: s.db, home: s.home });
  apis.push(api);
  const calls = payloads.map((p, i) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "publish_artifact", arguments: p } });
    return [`cat > .forge/a${i}.json <<'JSON'`, body, "JSON", `curl -sf -X POST "$FORGE_MCP_URL" -H "Authorization: Bearer $FORGE_MCP_TOKEN" -H 'Content-Type: application/json' -d @.forge/a${i}.json > .forge/r${i}.json`].join("\n");
  });
  const agent = new FakeAgent({
    script: ["mkdir -p .forge", ...calls, "cd site && echo hello > hello.txt && git add hello.txt && git commit -qm hello"].join("\n"),
    result: { version: 2, stage: "implement", outcome: "success", summary: "Done." },
  });
  const github = new FakeGitHubClient();
  const outcome = await runTicket({ db: s.db, home: s.home, config: s.config, runner: new FakeRunner([s.home]), agent, github, agentApi: api }, s.ticketId);
  const handle = adminHandler({ db: s.db, home: s.home, owners: ["o@example.com"], sandboxes: 1 });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await handle(new Request(`http://forge.test${path}`, { method, headers: { [OWNER_HEADER]: "o@example.com", ...(method !== "GET" && { [WRITE_HEADER]: "1", "Content-Type": "application/json" }) }, ...(body !== undefined && { body: JSON.stringify(body) }) }));
    const text = await r.text();
    return { status: r.status, text, body: JSON.parse(text) as Record<string, unknown> };
  };
  return { ...s, outcome, call, github };
}

describe("typed artifacts", () => {
  test("a fake agent publishes a quiz and a report, kept with the run, ticket and project", async () => {
    const s = await published([
      { name: "rules-quiz", type: "quiz", title: "The rules", content: QUIZ },
      { name: "spend", type: "report", title: "Spend this week", content: REPORT },
    ]);
    expect([s.outcome.state, s.outcome.reason]).toEqual(["done", null]);
    const list = ticketArtifacts(s.db, s.ticketId);
    expect(list.map((a) => [a.name, a.type, a.version, a.project, a.run_id])).toEqual([
      ["spend", "report", 1, "toy", s.outcome.runId],
      ["rules-quiz", "quiz", 1, "toy", s.outcome.runId],
    ]);
    const report = await s.call("GET", `/api/artifacts/${list[0]!.id}`);
    expect(report.body.view).toEqual(REPORT);
    expect((await s.call("GET", `/api/tickets/${s.ticketId}`)).body.artifacts).toHaveLength(2);
    // The pull request says what was published, to open in Forge.
    expect(s.github.requests[0]?.body).toContain(`## Published by the agent\n\n- Spend this week (report): open ticket #${s.ticketId} in Forge\n- The rules (quiz): open ticket #${s.ticketId} in Forge`);
  });

  test("a quiz never sends its key before it's answered; answering grades it and keeps the result", async () => {
    const s = await published([{ name: "rules-quiz", type: "quiz", title: "The rules", content: QUIZ }]);
    const id = ticketArtifacts(s.db, s.ticketId)[0]!.id;
    const view = await s.call("GET", `/api/artifacts/${id}`);
    // No answer, no explanation, anywhere in what the app gets.
    expect(view.text).not.toContain('"answer"');
    expect(view.text).not.toContain("explanation");
    expect(view.text).not.toContain(QUIZ.questions[0]!.explanation);
    const graded = await s.call("POST", `/api/artifacts/${id}/answers`, { answers: { "0": 1, "1": 0 } });
    expect(graded.body).toMatchObject({ score: 1, total: 2 });
    expect((graded.body.questions as { correct: boolean; explanation: string }[]).map((q) => q.correct)).toEqual([true, false]);
    expect((graded.body.questions as { explanation: string }[])[1]!.explanation).toBe(QUIZ.questions[1]!.explanation);
    expect((await s.call("GET", `/api/artifacts/${id}`)).body.results).toMatchObject([{ score: 1, total: 2, by: "o@example.com" }]);
  });

  test("a planted secret in an artifact is refused, and nothing is stored", async () => {
    const token = ["gh", "p_", "R7xQ2mZ9vL4kT8wN1bY6cH3jF5dS0aPeUuIo"].join("");
    const s = await published([{ name: "leaky", type: "report", title: "Notes", content: { sections: [{ heading: "Setup", text: `use ${token}` }] } }]);
    expect(ticketArtifacts(s.db, s.ticketId)).toEqual([]);
    expect(s.db.query("SELECT data FROM events WHERE kind = 'mcp.call'").all().map((e) => JSON.parse((e as { data: string }).data))).toContainEqual(expect.objectContaining({ tool: "publish_artifact", ok: false }));
  });

  test("publishing a name again adds a version; the old one stays viewable", async () => {
    const s = await makeToyForge();
    const a = checkArtifact("spend", "report", "Spend", REPORT);
    const v1 = storeArtifact(s.db, { ticketId: s.ticketId, runId: null, project: "toy", ...a });
    const v2 = storeArtifact(s.db, { ticketId: s.ticketId, runId: null, project: "toy", ...a, title: "Spend, again" });
    expect([v1.version, v2.version]).toEqual([1, 2]);
    expect(ticketArtifacts(s.db, s.ticketId).map((x) => x.id)).toEqual([v2.id]);
    expect(getArtifact(s.db, v1.id)?.title).toBe("Spend");
  });

  test("Forge shuffles a quiz for each viewing, keeping every question and option", () => {
    const q: Quiz = { questions: Array.from({ length: 6 }, (_, i) => ({ prompt: `Q${i}`, options: ["a", "b", "c", "d", "e", "f"], answer: 0, explanation: "x" })) };
    const orders = new Set(Array.from({ length: 10 }, () => JSON.stringify(quizView(q))));
    expect(orders.size).toBeGreaterThan(1);
    const v = quizView(q);
    expect(v.questions.map((x) => x.id).sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(v.questions[0]!.options.map((o) => o.text).sort()).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  test("bad shapes are refused, saying what's wrong", () => {
    expect(() => checkArtifact("Bad Name", "quiz", "t", QUIZ)).toThrow("lowercase letters");
    expect(() => checkArtifact("q", "slides", "t", QUIZ)).toThrow('"quiz" or "report"');
    expect(() => checkArtifact("q", "quiz", "t", { questions: [{ prompt: "p", options: ["a", "b"], answer: 2, explanation: "e" }] })).toThrow("index of the right option");
    expect(() => checkArtifact("r", "report", "t", { sections: [{ heading: "h" }] })).toThrow("needs text, a table or a chart");
    expect(() => checkArtifact("r", "report", "t", { sections: [{ heading: "h", chart: { kind: "bar", labels: ["a"], series: [{ name: "s", values: [1, 2] }] } }] })).toThrow("1 number");
  });

  test("a question's cites are kept and passed through to the app", () => {
    const cites = [{ repo: "you/site", path: "src/feed.ts", lines: [12, 30], rev: "main" }, { repo: "you/api", path: "README.md" }];
    const q = parseQuiz({ questions: [{ ...QUIZ.questions[0], cites }, QUIZ.questions[1]] }, ["you/site", "you/api"]);
    expect(q.questions[0]!.cites).toEqual(cites as typeof q.questions[0]["cites"]);
    expect(q.questions[1]!.cites).toBeUndefined();
    const v = quizView(q);
    expect(v.questions.find((x) => x.id === 0)!.cites).toEqual(q.questions[0]!.cites!);
    expect(v.questions.find((x) => x.id === 1)!.cites).toBeUndefined();
    // Unknown fields on a cite are dropped.
    expect(parseQuiz({ questions: [{ ...QUIZ.questions[0], cites: [{ repo: "you/site", path: "a.ts", extra: 1 }] }] }, ["you/site"]).questions[0]!.cites).toEqual([{ repo: "you/site", path: "a.ts" }]);
  });

  test("bad cites are refused: too many, a repo outside the manifest, an absolute path or ..", () => {
    const quiz = (cites: unknown) => ({ questions: [{ ...QUIZ.questions[0], cites }] });
    const repos = ["you/site"];
    const ok = { repo: "you/site", path: "src/a.ts" };
    expect(() => parseQuiz(quiz(Array.from({ length: MAX_CITES }, () => ok)), repos)).not.toThrow();
    expect(() => parseQuiz(quiz(Array.from({ length: MAX_CITES + 1 }, () => ok)), repos)).toThrow("at most 10");
    expect(() => parseQuiz(quiz({ repo: "you/site" }), repos)).toThrow("a list");
    expect(() => parseQuiz(quiz([{ repo: "them/other", path: "a.ts" }]), repos)).toThrow("questions[0].cites[0].repo must be one of the project's repos: you/site");
    // With no manifest, no repo is the project's.
    expect(() => parseQuiz(quiz([ok]))).toThrow("one of the project's repos");
    for (const path of ["/etc/passwd", "../secrets", "src/../../x", "src//a.ts", "./a.ts", "a\\..\\b", "", 7]) {
      expect(() => parseQuiz(quiz([{ repo: "you/site", path }]), repos)).toThrow("without ..");
    }
    for (const lines of [[0, 3], [5, 2], [1], [1.5, 2], "1-2"]) expect(() => parseQuiz(quiz([{ ...ok, lines }]), repos)).toThrow("[first, last]");
    for (const rev of ["", "a b", "x/../y", 3]) expect(() => parseQuiz(quiz([{ ...ok, rev }]), repos)).toThrow("branch, tag or commit");
  });

  test("an agent's quiz cites are checked against its project's manifest", async () => {
    const good = { questions: [{ ...QUIZ.questions[0], cites: [{ repo: "you/site", path: "hello.txt", lines: [1, 1] }] }] };
    const bad = { questions: [{ ...QUIZ.questions[0], cites: [{ repo: "you/elsewhere", path: "hello.txt" }] }] };
    const s = await published([
      { name: "good-quiz", type: "quiz", title: "Good", content: good },
      { name: "bad-quiz", type: "quiz", title: "Bad", content: bad },
    ]);
    expect(ticketArtifacts(s.db, s.ticketId).map((a) => a.name)).toEqual(["good-quiz"]);
    const id = ticketArtifacts(s.db, s.ticketId)[0]!.id;
    expect(((await s.call("GET", `/api/artifacts/${id}`)).body.view as { questions: { cites: unknown }[] }).questions[0]!.cites).toEqual(good.questions[0]!.cites);
  });

  test("an unanswered question counts as wrong", async () => {
    const s = await makeToyForge();
    const row = storeArtifact(s.db, { ticketId: s.ticketId, runId: null, project: "toy", ...checkArtifact("q", "quiz", "Q", QUIZ) });
    expect(gradeQuiz(s.db, row, { "0": 1 }, "o")).toMatchObject({ score: 1, total: 2, questions: [{ chosen: 1 }, { chosen: null, correct: false }] });
  });
});
