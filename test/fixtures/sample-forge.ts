/**
 * A Forge on sample data, served with the app: for the local demo
 * (`bun run demo`) and the browser tests (Phase 4 task 13). Each call makes a
 * fresh Forge home in a temp folder. It adds the owner header that
 * `tailscale serve` would, so it must never listen beyond 127.0.0.1 or run
 * against a real Forge home.
 *
 * Nothing reaches the outside world: GitHub is a fake, github.com's sign-in
 * is a stand-in that accepts at once, and the loop control stops a "running"
 * ticket by moving it to Needs you.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { init } from "../../src/commands/init";
import { openState } from "../../src/core/db";
import { recordEvent } from "../../src/core/events";
import { paths } from "../../src/core/paths";
import { recordPr } from "../../src/core/prs";
import { RunLog } from "../../src/core/runlog";
import { endRun, startRun, type Run } from "../../src/core/runs";
import { addToBacklog } from "../../src/core/backlog";
import { noteProblem, reportProblem } from "../../src/core/problems";
import { addIdea, addTicket, listTickets, runNext, setOwnerStep, setSpec, transition } from "../../src/core/tickets";
import { ownerStepReason } from "../../src/core/resume";
import { checkArtifact, storeArtifact } from "../../src/core/artifacts";
import { suggestJob } from "../../src/core/schedules";
import { writeSummary } from "../../src/core/summaries";
import app from "../../src/app/index.html";
import { adminHandler, OWNER_HEADER, type LoopControl } from "../../src/server/admin";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { GitHubUserAuth } from "../../src/git/github-user";

export const OWNER = "owner@example.com";

export async function startSampleForge(port = 0) {
  const home = join(realpathSync(mkdtempSync(join(tmpdir(), "forge-demo-"))), ".forge");
  await init({ out: () => {}, err: console.error }, { FORGE_HOME: home });
  // Phase 4 task 6: a local origin for the site, so the diff viewer has a real PR branch to show.
  const siteOrigin = join(home, "..", "origin", "site.git");
  const manifest = (name: string, repo: string, check: string) => `project: ${name}
repos:
  - name: you/${repo}
    url: ${repo === "site" ? `file://${siteOrigin}` : `https://github.com/you/${repo}.git`}
    check: ${check}
agents:
  implementer: claude-code/opus
limits:
  spend_per_run_usd: 4
  minutes_per_run: 30
concurrency:
  max_agents: 2
permissions:
  push: "agent/*"
egress: [api.anthropic.com, github.com, registry.npmjs.org]
`;
  writeFileSync(join(paths(home).projects, "site.yaml"), manifest("site", "site", "bun test"));
  writeFileSync(join(paths(home).projects, "forge.yaml"), manifest("forge", "forge", "bun install && bun test && bun run typecheck"));

  const db = openState(home);
  const ago = (min: number) => new Date(Date.now() - min * 60_000);

  /** The site's origin: main, and `branch` with an RSS feed added on top. */
  async function seedSite(branch: string) {
    const seed = join(home, "..", "seed");
    mkdirSync(join(seed, "src"), { recursive: true });
    await git(seed, ["init", "--quiet", "-b", "main"]);
    const files: Record<string, string> = {
      "src/posts.ts": 'export interface Post {\n  slug: string;\n  title: string;\n  date: string;\n}\n\n// Newest first.\nexport function posts(): Post[] {\n  return load().sort((a, b) => b.date.localeCompare(a.date));\n}\n',
      "src/head.ts": 'export const head = (title: string) => `<title>${title}</title>\\n<link rel="icon" href="/favicon.ico">`;\n',
      "bun.lock": '{\n  "lockfileVersion": 1\n}\n',
    };
    for (const [p, t] of Object.entries(files)) writeFileSync(join(seed, p), t);
    await git(seed, ["add", "-A"]);
    await git(seed, ["commit", "--quiet", "-m", "initial"]);
    await git(seed, ["checkout", "--quiet", "-b", branch]);
    writeFileSync(join(seed, "src/feed.ts"), 'import { posts } from "./posts";\n\nconst SITE = "https://example.com";\n\n/** The RSS feed, built from the posts loader. */\nexport function feed(): string {\n  const items = posts().slice(0, 20).map((p) => `<item><title>${p.title}</title><link>${SITE}/${p.slug}</link></item>`);\n  return `<?xml version="1.0"?>\\n<rss version="2.0"><channel>${items.join("")}</channel></rss>`;\n}\n');
    writeFileSync(join(seed, "src/head.ts"), 'export const head = (title: string) => `<title>${title}</title>\\n<link rel="icon" href="/favicon.ico">\\n<link rel="alternate" type="application/rss+xml" href="/feed.xml">`;\n');
    writeFileSync(join(seed, "src/posts.ts"), files["src/posts.ts"]!.replace("// Newest first.", "// Newest first; the feed takes the first 20.").replace("  date: string;\n", "  date: string;\n  summary?: string;\n"));
    writeFileSync(join(seed, "bun.lock"), '{\n  "lockfileVersion": 1,\n  "packages": {}\n}\n');
    await git(seed, ["add", "-A"]);
    await git(seed, ["commit", "--quiet", "-m", "Add an RSS feed"]);
    await git(home, ["clone", "--quiet", "--bare", seed, siteOrigin]);
  }

  const failing = addTicket(db, { project: "forge", title: "Fix the flaky drain test", body: "The drain test waits a fixed 200 ms." }, ago(50)).id;
  transition(db, failing, "running", undefined, ago(45));
  const r1 = startRun(db, failing, "implement", ago(45));
  recordEvent(db, { kind: "result", ticketId: failing, runId: r1.id, data: { outcome: "success", summary: "Replaced the fixed wait with a fake clock, so the test no longer depends on CI speed.", notes: "I couldn't run the integration tests here." } }, ago(20));
  recordEvent(db, { kind: "check", ticketId: failing, runId: r1.id, data: { name: "ci-guard", repo: "forge", ok: true, summary: "no changes to .github/workflows/", ms: 40 } }, ago(20));
  recordEvent(db, { kind: "check", ticketId: failing, runId: r1.id, data: { name: "secret-scan", repo: "forge", ok: true, summary: "no secrets found", ms: 900 } }, ago(20));
  recordEvent(db, { kind: "check", ticketId: failing, runId: r1.id, data: { name: "check", repo: "forge", ok: false, summary: "failed (exit 1)", ms: 72_000, detail: "test/core/loop.test.ts:\n(fail) the loop > drains [5002.11ms]\n  ^ this test timed out after 5000ms.\n\n 397 pass\n 1 fail" } }, ago(19));
  endRun(db, r1, "failed", "check failed: check (forge): failed (exit 1)", ago(19));
  transition(db, failing, "needs_you", "check failed: check (forge): failed (exit 1)", ago(19));

  const shipped = addTicket(db, { project: "site", title: "Add an RSS feed" }, ago(90)).id;
  transition(db, shipped, "running", undefined, ago(80));
  const r2 = startRun(db, shipped, "implement", ago(80));
  recordEvent(db, { kind: "result", ticketId: shipped, runId: r2.id, data: { outcome: "success", summary: "Added /feed.xml, built from the posts loader, with a link in the page head.", notes: "" } }, ago(62));
  recordEvent(db, { kind: "check", ticketId: shipped, runId: r2.id, data: { name: "check", repo: "site", ok: true, summary: "passed", ms: 14_200 } }, ago(61));
  recordEvent(db, { kind: "check", ticketId: shipped, runId: r2.id, data: { name: "accept", ok: true, summary: "passed", ms: 3_100 } }, ago(61));
  recordPr(db, { ticketId: shipped, runId: r2.id, repo: "you/site", number: 31, url: "https://github.com/you/site/pull/31" });
  await seedSite(`agent/${shipped}`);
  recordEvent(db, {
    kind: "brief",
    ticketId: shipped,
    runId: r2.id,
    data: {
      changed: "Adds /feed.xml, built from the posts loader, and links it from the page head.",
      risks: "A post with no date would sort last; the loader already requires one.",
      check: "site/src/feed.ts:18, how the feed escapes post titles.",
      recommendation: "Merge: the feed validates and the checks pass.",
      by: "code_review",
    },
  }, ago(61));
  endRun(db, r2, "succeeded", null, ago(60));
  transition(db, shipped, "done", undefined, ago(60));

  const running = addTicket(db, { project: "forge", title: "Show each check on one line" }, ago(15)).id;
  transition(db, running, "running", undefined, ago(12));
  const r3 = startRun(db, running, "implement", ago(12));
  db.run("INSERT INTO spend (at, project, ticket_id, run_id, stage, model, api_cost_usd) VALUES (?, 'forge', ?, ?, 'implement', 'claude-opus-5-5', 1.38)", [ago(2).toISOString(), running, r3.id]);
  const log = new RunLog(db, r3.id);
  log.add("text", "I'll start by reading how checks report their results.", ago(11));
  log.add("tool", "Read", ago(11));
  log.add("tool", "Grep", ago(10));
  log.add("text", "The summary includes the whole command. I'll drop it and add the time.", ago(8));
  log.add("tool", "Edit", ago(6));
  log.add("tool", "Bash", ago(4));
  log.add("output", "398 pass, 0 fail", ago(3));

  const q = ["Remove the stopgap CLI commands", "Pin the sandbox templates", "Add per-project spend caps"].map((t, i) =>
    addTicket(db, { project: i === 1 ? "site" : "forge", title: t, ...(i === 0 && { accept: "bun test test/cli.test.ts" }) }, ago(10 - i)).id,
  );
  runNext(db, q[2]!);

  // Phase 3: an idea intake proposes a new project for, an epic whose plan waits, and the backlog.
  const idea = addIdea(db, "A newsletter that sends each new post.", ago(40)).id;
  transition(db, idea, "running", undefined, ago(39));
  setSpec(db, idea, { project: null, new_project: { name: "newsletter", why: "Neither forge nor site sends email." }, title: "Email each new post", body: "Send every new post to subscribers, with an unsubscribe link." }, ago(35));
  transition(db, idea, "needs_you", 'proposes a new project "newsletter": Neither forge nor site sends email.', ago(35));
  const epic = addIdea(db, "Let readers search the site.", ago(30)).id;
  setSpec(db, epic, { project: "site", new_project: null, title: "Site search", body: "A search box on every page, over post titles and text." }, ago(28));
  db.run("UPDATE tickets SET type = 'epic' WHERE id = ?", [epic]);
  transition(db, epic, "running", undefined, ago(27));
  db.run("UPDATE tickets SET plan = ? WHERE id = ?", [
    JSON.stringify([
      { key: "index", title: "Build a search index at build time", body: "Titles and text of every post, as JSON.", paths: ["site/scripts/index.ts"], accept: "cd site && bun test test/index.test.ts", depends_on: [] },
      { key: "box", title: "Add the search box", body: "", paths: ["site/src/search.tsx", "site/src/layout.tsx"], accept: "cd site && bun test test/search.test.ts", depends_on: ["index"] },
    ]),
    epic,
  ]);
  transition(db, epic, "needs_you", "plan ready: 2 tickets", ago(22));
  // Phase 4: an idea too big for one epic, split into epics that wait for approval.
  const big = addIdea(db, "Do the rest of Phase 4.", ago(26)).id;
  setSpec(db, big, { project: "forge", new_project: null, title: "The rest of Phase 4", body: "Every unticked task in docs/phase-4.md." }, ago(25));
  db.run("UPDATE tickets SET type = 'epic', split = ? WHERE id = ?", [
    JSON.stringify([
      { key: "focus", title: "Focus queue", body: "One decision at a time, ordered by what it unblocks (task 4).", depends_on: [] },
      { key: "briefs", title: "Briefs and daily summaries", body: "A brief beside every decision (task 5).", depends_on: ["focus"] },
    ]),
    big,
  ]);
  transition(db, big, "running", undefined, ago(24));
  transition(db, big, "needs_you", "plan ready: split into 2 epics", ago(21));
  // An approved epic part way through: one wave merged, one waiting on it; and finished work for History.
  const building = addTicket(db, { project: "forge", title: "Readable check results" }, ago(400)).id;
  db.run("UPDATE tickets SET type = 'epic' WHERE id = ?", [building]);
  transition(db, building, "running", undefined, ago(399));
  transition(db, building, "done", "approved: 3 tickets queued", ago(390));
  const finish = (title: string, at: number, pr: number | null, opts: { parent?: number; paths?: string[]; deps?: number[] } = {}) => {
    const id = addTicket(db, { project: "forge", title }, ago(at + 30)).id;
    db.run("UPDATE tickets SET parent_id = ?, paths = ?, depends_on = ? WHERE id = ?", [opts.parent ?? null, JSON.stringify(opts.paths ?? []), JSON.stringify(opts.deps ?? []), id]);
    transition(db, id, "running", undefined, ago(at + 20));
    const run = startRun(db, id, "implement", ago(at + 20));
    db.run("INSERT INTO spend (at, project, ticket_id, run_id, stage, model, api_cost_usd) VALUES (?, 'forge', ?, ?, 'implement', 'claude-opus-5-5', 0.84)", [ago(at).toISOString(), id, run.id]);
    if (pr !== null) {
      recordPr(db, { ticketId: id, runId: run.id, repo: "you/forge", number: pr, url: `https://github.com/you/forge/pull/${pr}` });
      db.run("UPDATE prs SET state = 'merged' WHERE number = ? AND repo = 'you/forge'", [pr]);
    }
    endRun(db, run, "succeeded", null, ago(at));
    transition(db, id, "done", pr === null ? "merged into its epic's branch" : `its pull request was merged on GitHub`, ago(at));
    return id;
  };
  const store = finish("Store each check's result", 300, null, { parent: building, paths: ["forge/src/checks/types.ts"] });
  const show = finish("Show checks in the detail", 280, null, { parent: building, paths: ["forge/src/app/checks.tsx"] });
  const docs = addTicket(db, { project: "forge", title: "Document check results" }, ago(390)).id;
  db.run("UPDATE tickets SET parent_id = ?, paths = ?, depends_on = ? WHERE id = ?", [building, JSON.stringify(["forge/docs/checks.md"]), JSON.stringify([store, show]), docs]);
  transition(db, docs, "parked", "parked: not for now", ago(200));
  finish("Bump the sandbox template", 900, 27);
  const rejected = addTicket(db, { project: "site", title: "Rewrite the layout in a new framework" }, ago(1500)).id;
  transition(db, rejected, "closed", "Rejected: not worth the churn", ago(1400));

  // Phase 4: what an agent published for the owner, a quiz and a report.
  for (const [name, type, title, content] of [
    ["rules-quiz", "quiz", "Forge's rules", { questions: [
      { prompt: "Which branches does Forge push?", options: ["main", "agent/<ticket id>", "whatever the agent names"], answer: 1, explanation: "Only agent/<ticket id>, built by Forge, after its checks." },
      { prompt: "Where do the checks run?", options: ["Inside the agent's sandbox", "Outside it, in Forge's process or a fresh check sandbox"], answer: 1, explanation: "Forge never trusts what the agent reported." },
    ] }],
    ["spend", "report", "Spend this week", { sections: [
      { heading: "Summary", text: "Spend fell by a third, mostly from fewer review reruns." },
      { heading: "By day", table: { columns: ["Day", "USD"], rows: [["Mon", 3.5], ["Tue", 1.25], ["Wed", 2]] } },
      { heading: "Trend", chart: { kind: "bar", labels: ["Mon", "Tue", "Wed"], series: [{ name: "USD", values: [3.5, 1.25, 2] }] } },
    ] }],
  ] as const) storeArtifact(db, { ticketId: failing, runId: r1.id, project: "forge", ...checkArtifact(name, type, title, content) }, ago(20));

  // Phase 4: a ticket whose agent stopped for something only the owner can do.
  const stepped = addTicket(db, { project: "forge", title: "Record the sbx version in the notes" }, ago(33)).id;
  transition(db, stepped, "running", undefined, ago(32));
  setOwnerStep(db, stepped, { where: "validator", do: "Run this as nodeadmin and copy everything it prints:\n\n    sbx version && sbx policy ls", paste_back: "the output of both commands" });
  transition(db, stepped, "needs_you", ownerStepReason("validator"), ago(29));
  addToBacklog(db, "site", "Dark mode\nFor the docs pages.", { why: "Readers asked for it twice.", size: "M", tags: ["design"], revisit_on: "2027-01-15" }, ago(70));
  addToBacklog(db, "", "A podcast feed", { size: "L" }, ago(65));
  for (const [i, when] of [ago(48 * 60), ago(26 * 60), ago(19)].entries()) {
    reportProblem(db, { kind: "check", project: "forge", title: "check in forge fails: the loop > drains", key: "check forge the loop > drains", ticketId: failing, detail: `(fail) the loop > drains [${5000 + i}ms]\n  ^ this test timed out after 5000ms.` }, when);
  }
  noteProblem(db, "site", "The preview deploy takes 20 minutes", "Noticed on the RSS ticket.", ago(300));

  // Phase 4 task 8: a job on a schedule, one on merges, and one an agent suggested.
  mkdirSync(join(paths(home).control, "jobs"), { recursive: true });
  for (const [name, yaml] of [
    ["weekly-deps", 'schedule: "0 6 * * 1"\nproject: forge\nprompt: weekly-deps.md\naccess: read-write\n'],
    ["doc-refresh", "on: merge\nmin_lines: 300\nproject: site\nprompt: doc-refresh.md\n"],
  ] as const) {
    writeFileSync(join(paths(home).control, "jobs", `${name}.yaml`), yaml);
    writeFileSync(join(paths(home).prompts, `${name}.md`), `Do the ${name} job.\n`);
  }
  // Phase 4 task 5: this morning's brief, since things changed overnight.
  writeSummary(db, "morning", ago(5), 3);
  suggestJob(db, { name: "lint-sweep", yaml: 'schedule: "0 5 * * 2"\nproject: forge\nprompt: lint-sweep.md\n', prompt: "Run the linter on every repo and report new warnings." }, "Lint warnings kept slipping into PRs this week.", failing, ago(15));

  const github = new FakeGitHubClient();
  github.responses.set("/repos/you/site/pulls/31", { head: { ref: `agent/${shipped}` }, base: { ref: "main" } });
  // What's been said on the PR on GitHub: a thread on a line, an outdated comment, a review and the conversation.
  const by = (login: string) => ({ login });
  github.responses.set("/repos/you/site/pulls/31/comments?per_page=100&page=1", [
    { id: 501, user: by("a-reviewer"), body: "Should the feed be capped at 20?", created_at: ago(55).toISOString(), html_url: "https://github.com/you/site/pull/31#discussion_r501", path: "src/feed.ts", line: 7, side: "RIGHT" },
    { id: 502, user: by("you"), body: "Yes, readers only fetch the latest.", created_at: ago(50).toISOString(), html_url: "https://github.com/you/site/pull/31#discussion_r502", path: "src/feed.ts", line: 7, side: "RIGHT", in_reply_to_id: 501 },
    { id: 503, user: by("a-reviewer"), body: "Typo in the comment.", created_at: ago(58).toISOString(), html_url: "https://github.com/you/site/pull/31#discussion_r503", path: "src/posts.ts", line: null, side: "RIGHT" },
  ]);
  github.responses.set("/repos/you/site/pulls/31/reviews?per_page=100&page=1", [
    { user: by("a-reviewer"), body: "Looks close; one question on the cap.", state: "COMMENTED", submitted_at: ago(55).toISOString(), html_url: "https://github.com/you/site/pull/31#pullrequestreview-1" },
  ]);
  github.responses.set("/repos/you/site/issues/31/comments?per_page=100&page=1", [{ user: by("you"), body: "Checking this tonight.", created_at: ago(40).toISOString(), html_url: "https://github.com/you/site/pull/31#issuecomment-1" }]);
  // A stand-in github.com for signing in: the code is accepted on the first poll.
  const fakeSignIn: Record<string, unknown> = {
    "/login/device/code": { device_code: "demo", user_code: "DEMO-CODE", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 1 },
    "/login/oauth/access_token": { access_token: "ghu_demo", expires_in: 28800, refresh_token: "ghr_demo", refresh_token_expires_in: 15897600 },
    "/user": { login: "you" },
  };
  const user = new GitHubUserAuth(home, "IvDemoClient", async (url) => Response.json(fakeSignIn[new URL(url).pathname] ?? {}));
  // No real loop: stopping a "running" ticket ends its run and brings it to Needs you, as a stopped run does.
  const stop = (id: number) => {
    const run = db.query<Run, [number]>("SELECT * FROM runs WHERE ticket_id = ? AND state = 'running'").get(id);
    if (run === null) return false;
    endRun(db, run, "stopped", "stopped by the owner");
    transition(db, id, "needs_you", "stopped by the owner");
    return true;
  };
  const control: LoopControl = {
    stopTicket: stop,
    poke: () => {},
    stopAll: async () => {
      for (const t of listTickets(db, "running")) stop(t.id);
    },
  };
  // Phase 4 task 9: new projects' repos, made by a stand-in instead of GitHub.
  const madeRepos: string[] = [];
  const handle = adminHandler({
    db,
    home,
    owners: [OWNER],
    sandboxes: 3,
    github,
    user,
    control,
    github_app_id: 42,
    new_repos: { template: "you/forge-template", check: "bun test", status_checks: ["test"], private: true },
    createRepo: async (input) => {
      madeRepos.push(`${input.owner}/${input.name}`);
      return { full_name: `${input.owner}/${input.name}`, url: `https://github.com/${input.owner}/${input.name}.git`, default_branch: "main" };
    },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    routes: { "/": app },
    fetch: (req, srv) => {
      const h = new Headers(req.headers);
      h.set(OWNER_HEADER, OWNER);
      return handle(new Request(req, { headers: h }), srv);
    },
  });
  return { server, url: `http://127.0.0.1:${server.port}`, home, db, github, madeRepos, ids: { failing, shipped, running, queued: q, idea, epic, big, stepped } };
}
