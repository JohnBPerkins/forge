import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openState, type Db } from "../../src/core/db";
import { recordEvent } from "../../src/core/events";
import { paths } from "../../src/core/paths";
import { recordPr } from "../../src/core/prs";
import { RunLog } from "../../src/core/runlog";
import { startRun } from "../../src/core/runs";
import { addIdea, addTicket, getTicket, setSpec, transition } from "../../src/core/tickets";
import { git } from "../../src/git/git";
import { adminHandler, OWNER_HEADER, startAdminServer, WRITE_HEADER, type AdminDeps, type AdminServer, type LoopControl } from "../../src/server/admin";
import { hashText, type ProjectDetail } from "../../src/server/projects";
import type { Board, TicketDetail } from "../../src/server/views";
import { makeToyForge } from "../fixtures";
import { tempDir } from "../helpers";

const OWNER = "owner@example.com";
const as = (login?: string): Record<string, string> => (login === undefined ? {} : { [OWNER_HEADER]: login });

function state(): Db {
  return openState(tempDir());
}

/** The toy Forge (project "toy", ticket 1 running) behind a handler, and helpers to call it as the owner. */
async function api(control?: LoopControl) {
  const forge = await makeToyForge();
  const deps: AdminDeps = { db: forge.db, home: forge.home, owners: [OWNER], sandboxes: 3, ...(control !== undefined && { control }) };
  const handle = adminHandler(deps);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await handle(
      new Request(`http://forge.example.ts.net${path}`, {
        method,
        headers: {
          ...as(OWNER),
          ...(method !== "GET" && { [WRITE_HEADER]: "1", "Content-Type": "application/json" }),
          ...headers,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const get = async <T,>(path: string) => (await call("GET", path)).body as T;
  /** Set a passphrase and sign in again with it, for changes that raise a limit or loosen a permission. */
  const signIn = async () => {
    await call("PUT", "/api/access/passphrase", { next: "correct horse battery" });
    return call("POST", "/api/access/sign-in", { passphrase: "correct horse battery" });
  };
  return { forge, handle, call, get, signIn, board: () => get<Board>("/api/board") };
}

describe("admin API: who may call it", () => {
  const handle = adminHandler({ db: state(), home: tempDir(), owners: [OWNER], sandboxes: 1 });

  test("a request with no Tailscale identity is refused", async () => {
    const r = await handle(new Request("http://127.0.0.1/api/me"));
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toContain("no Tailscale identity");
  });

  test("a Tailscale login that isn't an owner is refused", async () => {
    const r = await handle(new Request("http://127.0.0.1/api/me", { headers: as("someone@example.com") }));
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toContain("isn't one of Forge's owners");
  });

  test("with no owners configured, everyone is refused", async () => {
    const none = adminHandler({ db: state(), home: tempDir(), owners: [], sandboxes: 1 });
    expect((await none(new Request("http://127.0.0.1/api/me", { headers: as(OWNER) }))).status).toBe(403);
  });

  test("an owner is served", async () => {
    const r = await handle(new Request("http://127.0.0.1/api/me", { headers: as(OWNER) }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ login: OWNER });
  });

  test("unknown routes are 404 and the wrong method 405", async () => {
    expect((await handle(new Request("http://127.0.0.1/api/nope", { headers: as(OWNER) }))).status).toBe(404);
    expect((await handle(new Request("http://127.0.0.1/api/board", { method: "POST", headers: as(OWNER) }))).status).toBe(405);
  });

  test("an unknown caller learns nothing about routes", async () => {
    expect((await handle(new Request("http://127.0.0.1/api/nope"))).status).toBe(403);
  });
});

describe("admin API: writes a page on another site could send", () => {
  test("are refused without the request header, without JSON, or from another origin", async () => {
    const a = await api();
    const add = { project: "toy", title: "x" };
    const noHeader = await a.handle(
      new Request("http://forge.example.ts.net/api/tickets", {
        method: "POST",
        headers: { ...as(OWNER), "Content-Type": "application/json" },
        body: JSON.stringify(add),
      }),
    );
    expect(noHeader.status).toBe(403);
    expect((await a.call("POST", "/api/tickets", add, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await a.call("POST", "/api/tickets", add, { Origin: "https://evil.example.com" })).status).toBe(403);
    expect((await a.board()).items.filter((i) => i.title === "x")).toHaveLength(0);
    expect((await a.call("POST", "/api/tickets", add, { Origin: "https://forge.example.ts.net" })).status).toBe(201);
    expect((await a.board()).items.filter((i) => i.title === "x")).toHaveLength(1);
  });
});

describe("admin API: the main window", () => {
  test("a queued ticket says which tickets it waits for, and where each one is", async () => {
    const a = await api();
    const { db } = a.forge;
    const first = addTicket(db, { project: "toy", title: "first" }).id;
    transition(db, first, "parked");
    const done = addTicket(db, { project: "toy", title: "done one" }).id;
    transition(db, done, "running");
    transition(db, done, "done");
    const next = addTicket(db, { project: "toy", title: "next" }).id;
    db.run("UPDATE tickets SET depends_on = ? WHERE id = ?", [JSON.stringify([first, done]), next]);
    const b = await a.board();
    expect(b.items.find((i) => i.id === next)?.waiting_for).toEqual([{ id: first, state: "parked", title: "first", paths: [] }]);
    expect(b.items.find((i) => i.title === "Say hello")?.waiting_for).toEqual([]);
  });

  test("a queued ticket says which running ticket changes the same files, and which files", async () => {
    const a = await api();
    const { db } = a.forge;
    const withPaths = (title: string, p: string[]) => {
      const id = addTicket(db, { project: "toy", title }).id;
      db.run("UPDATE tickets SET paths = ? WHERE id = ?", [JSON.stringify(p), id]);
      return id;
    };
    // As #31 and #33 on validator: different work, one docs file in common.
    const screen = withPaths("screen", ["forge/src/app/code.tsx", "forge/docs/code-viewer.md"]);
    transition(db, screen, "running");
    const nav = withPaths("nav", ["forge/src/core/nav.ts", "forge/docs/code-viewer.md"]);
    const apart = withPaths("apart", ["forge/src/core/other.ts"]);
    // Both a dependency and a clash: listed once, as the dependency.
    const after = withPaths("after", ["forge/src/app/code.tsx"]);
    db.run("UPDATE tickets SET depends_on = ? WHERE id = ?", [JSON.stringify([screen]), after]);
    const b = await a.board();
    expect(b.items.find((i) => i.id === nav)?.waiting_for).toEqual([{ id: screen, state: "running", title: "screen", paths: ["forge/docs/code-viewer.md"] }]);
    expect(b.items.find((i) => i.id === apart)?.waiting_for).toEqual([]);
    expect(b.items.find((i) => i.id === after)?.waiting_for).toEqual([{ id: screen, state: "running", title: "screen", paths: [] }]);
  });

  test("the board sorts tickets into Needs you, Running and Queued, with each project's count", async () => {
    const a = await api();
    const { db } = a.forge;
    const waiting = addTicket(db, { project: "toy", title: "waiting" }).id;
    transition(db, waiting, "running");
    transition(db, waiting, "needs_you", "check failed: accept");
    addTicket(db, { project: "toy", title: "first" });
    const q2 = addTicket(db, { project: "toy", title: "second" }).id;
    const shipped = addTicket(db, { project: "toy", title: "shipped" }).id;
    transition(db, shipped, "running");
    transition(db, shipped, "done");
    const run = startRun(db, shipped, "implement");
    recordPr(db, { ticketId: shipped, runId: run.id, repo: "you/site", number: 4, url: "https://github.com/you/site/pull/4" });
    const removed = addTicket(db, { project: "toy", title: "removed" }).id;
    transition(db, removed, "closed", "Removed");

    const b = await a.board();
    const kinds = Object.fromEntries(b.items.map((i) => [i.title, i.kind]));
    expect(kinds).toEqual({ "Say hello": "running", waiting: "needs_you", first: "queued", second: "queued", shipped: "pr" });
    expect(b.items.find((i) => i.id === q2)?.position).toBe(2);
    expect(b.items.find((i) => i.kind === "running")?.run).toBeNull(); // claimed, no run started yet
    expect(b.machine).toMatchObject({ sandboxes: 3, running: 1 });
    expect(b.projects).toEqual([
      { name: "example", needs_you: 0, problem: null, paused: null },
      { name: "toy", needs_you: 2, problem: null, paused: null },
    ]);

    expect((await a.call("POST", `/api/tickets/${q2}/run-next`)).status).toBe(200);
    const after = await a.board();
    expect(after.items.filter((i) => i.kind === "queued").map((i) => [i.title, i.position])).toEqual([
      ["second", 1],
      ["first", 2],
    ]);

    // A paused project holds its queued tickets, and Stop all holds every one.
    expect(after.items.find((i) => i.id === q2)?.held).toBeNull();
    expect((await a.call("POST", "/api/projects/toy/pause", {})).status).toBe(200);
    expect((await a.board()).items.find((i) => i.id === q2)?.held).toMatchObject({ scope: "project:toy" });
    expect((await a.board()).items.find((i) => i.kind === "running")?.held).toBeNull();
    expect((await a.call("POST", "/api/stop-all", {})).status).toBe(200);
    expect((await a.board()).items.find((i) => i.id === q2)?.held).toMatchObject({ scope: "machine" });
  });

  test("a running item has its run's spend and the manifest's limits, and its log", async () => {
    const a = await api();
    const { db } = a.forge;
    const run = startRun(db, a.forge.ticketId, "implement");
    db.run("INSERT INTO spend (at, project, ticket_id, run_id, stage, model, api_cost_usd) VALUES ('x', 'toy', ?, ?, 'implement', 'm', 0.25)", [
      a.forge.ticketId,
      run.id,
    ]);
    new RunLog(db, run.id).add("text", "Reading the repo");
    const item = (await a.board()).items.find((i) => i.kind === "running");
    expect(item?.run).toMatchObject({ id: run.id, spend_usd: 0.25, spend_limit_usd: 1, minutes_limit: 1, model: "sonnet" });
    const log = await a.get<{ lines: { line: string }[] }>(`/api/runs/${run.id}/log?after=0`);
    expect(log.lines.map((l) => l.line)).toEqual(["Reading the repo"]);
  });

  test("a ticket's detail has its history, latest checks and the agent's report", async () => {
    const a = await api();
    const { db, ticketId } = a.forge;
    const run = startRun(db, ticketId, "implement");
    recordEvent(db, { kind: "result", ticketId, runId: run.id, data: { outcome: "success", summary: "Added hello.txt.", notes: "" } });
    recordEvent(db, { kind: "check", ticketId, runId: run.id, data: { name: "accept", ok: false, summary: "failed (exit 1)", ms: 1200, detail: "no such file" } });
    const d = await a.get<TicketDetail>(`/api/tickets/${ticketId}`);
    expect(d.result).toEqual({ outcome: "success", summary: "Added hello.txt.", notes: null });
    expect(d.checks).toEqual([{ name: "accept", ok: false, summary: "failed (exit 1)", ms: 1200, detail: "no such file" }]);
    expect(d.history.map((h) => h.kind)).toEqual(["ticket.added", "ticket.state", "run.start", "result", "check"]);
    expect(d.history.at(-1)?.text[0]).toBe("FAIL accept: failed (exit 1) · 1.2 s");
    expect((await a.call("GET", "/api/tickets/999")).status).toBe(404);
  });

  test("quick entry adds a ticket to a project, and needs a title and a real project", async () => {
    let poked = 0;
    const a = await api({ stopTicket: () => false, poke: () => poked++, stopAll: async () => {} });
    const r = await a.call("POST", "/api/tickets", { project: "toy", title: " Add RSS ", body: "At /feed.xml", accept: "test -f feed.xml" });
    expect(r.status).toBe(201);
    expect(r.body.ticket).toMatchObject({ project: "toy", title: "Add RSS", body: "At /feed.xml", accept: "test -f feed.xml", state: "queued" });
    expect(poked).toBe(1);
    expect((await a.call("POST", "/api/tickets", { project: "toy" })).status).toBe(400);
    expect((await a.call("POST", "/api/tickets", { project: "nope", title: "x" })).status).toBe(422);
    expect((await a.call("POST", "/api/tickets", { project: "toy", title: "two\nlines" })).status).toBe(400);
  });

  test("quick entry adds an idea with no project, for intake", async () => {
    let poked = 0;
    const a = await api({ stopTicket: () => false, poke: () => poked++, stopAll: async () => {} });
    const r = await a.call("POST", "/api/ideas", { text: "Add an RSS feed.\nPosts only." });
    expect(r.status).toBe(201);
    expect(r.body.ticket).toMatchObject({ type: "idea", project: "", title: "Add an RSS feed.", body: "Add an RSS feed.\nPosts only.", state: "queued" });
    expect(poked).toBe(1);
    expect((await a.call("POST", "/api/ideas", { text: "  " })).status).toBe(400);
    expect((await a.call("POST", "/api/ideas", {})).status).toBe(400);
    const board = await a.call("GET", "/api/board");
    const items = board.body.items as { title: string }[];
    expect(items.find((i) => i.title === "Add an RSS feed.")).toMatchObject({ kind: "queued", type: "idea" });
  });

  test("Approve queues an epic's planned children; anything else is refused", async () => {
    const a = await api();
    const { db, ticketId } = a.forge;
    expect((await a.call("POST", `/api/tickets/${ticketId}/approve`)).status).toBe(409); // a ticket, not an epic
    const idea = addIdea(db, "An RSS feed.");
    setSpec(db, idea.id, { project: "toy", new_project: null, title: "RSS", body: "Add a feed." });
    db.run("UPDATE tickets SET type = 'epic', state = 'needs_you', plan = ? WHERE id = ?", [
      JSON.stringify([{ key: "feed", title: "Add the feed", body: "", paths: ["site/feed.ts"], accept: null, depends_on: [] }]),
      idea.id,
    ]);
    const r = await a.call("POST", `/api/tickets/${idea.id}/approve`);
    expect(r.status).toBe(200);
    expect(r.body.ticket).toMatchObject({ state: "done", reason: "approved: 1 ticket queued" });
    expect((r.body.children as { title: string; state: string }[]).map((c) => [c.title, c.state])).toEqual([["Add the feed", "queued"]]);
    const detail = await a.call("GET", `/api/tickets/${idea.id}`);
    expect(JSON.stringify(detail.body)).toContain("approved by owner@example.com: 1 queued");
    expect((await a.call("POST", `/api/tickets/${idea.id}/approve`)).status).toBe(409); // already approved
  });

  test("problems: note one, list them, see one's occurrences, change its status", async () => {
    const a = await api();
    const noted = await a.call("POST", "/api/problems", { project: "toy", title: "Staging is slow", detail: "20 minutes a deploy." });
    expect(noted.status).toBe(201);
    const id = (noted.body.problem as { id: number }).id;
    expect((await a.call("POST", "/api/problems", { title: "" })).status).toBe(400);
    expect((await a.call("POST", "/api/problems", { project: "nope", title: "x" })).status).toBe(422);
    expect(((await a.call("GET", "/api/problems")).body.problems as { title: string }[]).map((p) => p.title)).toEqual(["Staging is slow"]);
    const one = await a.call("GET", `/api/problems/${id}`);
    expect((one.body.occurrences as { detail: string }[])[0]?.detail).toBe("20 minutes a deploy.");
    expect((await a.call("GET", "/api/board")).body.problems_open).toBe(1);
    expect((await a.call("POST", `/api/problems/${id}/status`, { status: "wont_fix" })).status).toBe(400);
    expect((await a.call("POST", `/api/problems/${id}/status`, { status: "resolved" })).body.problem).toMatchObject({ status: "resolved" });
    expect((await a.call("POST", "/api/problems/999/status", { status: "open" })).status).toBe(404);
  });

  test("the backlog: add, park, edit, promote and drop", async () => {
    const a = await api();
    const { db, ticketId } = a.forge;
    const added = await a.call("POST", "/api/backlog", { project: "toy", text: "Dark mode", why: "Readers asked.", size: "M", revisit_on: "2027-01-15" });
    expect(added.status).toBe(201);
    expect(added.body.ticket).toMatchObject({ state: "parked", project: "toy", why: "Readers asked.", size: "M", revisit_on: "2027-01-15" });
    expect((await a.call("POST", "/api/backlog", { project: "nope", text: "x" })).status).toBe(422);
    expect((await a.call("POST", "/api/backlog", { project: "", text: "x", size: "XL" })).status).toBe(400);
    const board = await a.call("GET", "/api/board");
    expect((board.body.items as { title: string; kind: string }[]).find((i) => i.title === "Dark mode")?.kind).toBe("backlog");

    const id = (added.body.ticket as { id: number }).id;
    expect((await a.call("POST", `/api/tickets/${id}/backlog`, { tags: ["docs"] })).body.ticket).toMatchObject({ tags: '["docs"]' });
    expect((await a.call("POST", `/api/tickets/${id}/promote`)).body.ticket).toMatchObject({ type: "epic", state: "queued" });
    expect((await a.call("POST", `/api/tickets/${id}/backlog`, { tags: [] })).status).toBe(409); // not parked any more

    expect((await a.call("POST", `/api/tickets/${ticketId}/park`, {})).status).toBe(409); // running
    transition(db, ticketId, "needs_you", "the agent made no commits");
    expect((await a.call("POST", `/api/tickets/${ticketId}/park`, { why: "Later." })).body.ticket).toMatchObject({ state: "parked", reason: "parked in the backlog by owner@example.com" });
    expect((await a.call("POST", `/api/tickets/${ticketId}/drop`)).body.ticket).toMatchObject({ state: "closed", reason: "Dropped from the backlog by owner@example.com" });
  });

  test("Send back queues a ticket with a note; Reject and Remove close tickets", async () => {
    const a = await api();
    const { db, ticketId } = a.forge;
    expect((await a.call("POST", `/api/tickets/${ticketId}/send-back`, { note: "x" })).status).toBe(409); // still running
    transition(db, ticketId, "needs_you", "the agent made no commits");
    const r = await a.call("POST", `/api/tickets/${ticketId}/send-back`, { note: "Commit your work this time." });
    expect(r.status).toBe(200);
    expect(getTicket(db, ticketId)).toMatchObject({ state: "queued", note: "Commit your work this time." });

    expect((await a.call("POST", `/api/tickets/${ticketId}/remove`)).status).toBe(200);
    expect(getTicket(db, ticketId)).toMatchObject({ state: "closed", reason: `Removed from the queue by ${OWNER}` });
    expect((await a.board()).items.find((i) => i.id === ticketId)).toBeUndefined();

    const other = addTicket(db, { project: "toy", title: "other" }).id;
    transition(db, other, "running");
    transition(db, other, "failed", "Forge error");
    expect((await a.call("POST", `/api/tickets/${other}/reject`)).status).toBe(200);
    expect(getTicket(db, other)?.reason).toBe(`Rejected by ${OWNER}`);
    expect((await a.call("POST", `/api/tickets/${other}/reject`)).status).toBe(409); // already closed
  });

  test("Stop asks the loop to stop that ticket, and says so when it can't", async () => {
    const stopped: number[] = [];
    const a = await api({ stopTicket: (id) => (stopped.push(id), true), poke: () => {}, stopAll: async () => {} });
    const r = await a.call("POST", `/api/tickets/${a.forge.ticketId}/stop`);
    expect(r.status).toBe(202);
    expect(stopped).toEqual([a.forge.ticketId]);

    const without = await api();
    expect((await without.call("POST", `/api/tickets/${without.forge.ticketId}/stop`)).body.error).toContain("isn't running in this Forge");
    const queued = addTicket(without.forge.db, { project: "toy", title: "q" }).id;
    expect((await without.call("POST", `/api/tickets/${queued}/stop`)).status).toBe(409);
  });
});

describe("admin API: project rules", () => {
  test("a project's manifest is shown, and an edit is previewed as a diff, then committed", async () => {
    const a = await api();
    const p = await a.get<ProjectDetail>("/api/projects/toy");
    expect(p).toMatchObject({ name: "toy", file: "projects/toy.yaml", exists: true, problems: [], hash: hashText(p.text) });
    expect(p.manifest?.limits.spend_per_run_usd).toBe(1);

    const text = p.text.replace("spend_per_run_usd: 1", "spend_per_run_usd: 2");
    const preview = await a.call("POST", "/api/projects/toy/preview", { text });
    expect(preview.body.problems).toEqual([]);
    expect((preview.body.diff as { op: string; text: string }[]).filter((l) => l.op !== " ")).toEqual([
      { op: "-", text: "  spend_per_run_usd: 1" },
      { op: "+", text: "  spend_per_run_usd: 2" },
    ]);
    // Nothing is saved by a preview.
    expect(readFileSync(join(paths(a.forge.home).projects, "toy.yaml"), "utf8")).toBe(p.text);

    // Raising a limit needs signing in again first.
    const refused = await a.call("PUT", "/api/projects/toy", { text, base: p.hash });
    expect(refused).toEqual({ status: 428, body: { error: "This edit (raises spend_per_run_usd) needs you to sign in again", sign_in_again: true } });
    expect(readFileSync(join(paths(a.forge.home).projects, "toy.yaml"), "utf8")).toBe(p.text);
    expect((await a.signIn()).status).toBe(200);
    const saved = await a.call("PUT", "/api/projects/toy", { text, base: p.hash });
    expect(saved).toEqual({ status: 200, body: { hash: hashText(text) } });
    expect(readFileSync(join(paths(a.forge.home).projects, "toy.yaml"), "utf8")).toBe(text);
    const log = await git(paths(a.forge.home).control, ["log", "-1", "--format=%an|%s"]);
    expect(log.trim()).toBe(`${OWNER}|projects/toy.yaml: changed in the app by ${OWNER}`);
    expect((await a.get<ProjectDetail>("/api/projects/toy")).last_change?.author).toBe(OWNER);

    // An edit made against the old version is refused.
    const stale = await a.call("PUT", "/api/projects/toy", { text: text.replace("minutes_per_run: 1", "minutes_per_run: 3"), base: p.hash });
    expect(stale.status).toBe(409);
  });

  test("an invalid manifest is never committed", async () => {
    const a = await api();
    const p = await a.get<ProjectDetail>("/api/projects/toy");
    const bad = p.text.replace('push: "agent/*"', "push: main");
    const preview = await a.call("POST", "/api/projects/toy/preview", { text: bad });
    expect(preview.body.problems).toEqual(['permissions.push: must be "agent/*"; Forge only pushes to agent/* branches']);
    const r = await a.call("PUT", "/api/projects/toy", { text: bad, base: p.hash });
    expect(r.status).toBe(422);
    expect(readFileSync(join(paths(a.forge.home).projects, "toy.yaml"), "utf8")).toBe(p.text);
  });

  test("New project starts from the example and commits a new manifest", async () => {
    const a = await api();
    const p = await a.get<ProjectDetail>("/api/projects/blog");
    expect(p).toMatchObject({ exists: false, hash: "" });
    expect(p.text).toContain("project: blog");
    // A new project gives agents its repos: sign in again first.
    expect((await a.call("PUT", "/api/projects/blog", { text: p.text, base: "" })).status).toBe(428);
    await a.signIn();
    expect((await a.call("PUT", "/api/projects/blog", { text: p.text, base: "" })).status).toBe(200);
    expect((await a.board()).projects.map((x) => x.name)).toEqual(["blog", "example", "toy"]);
    expect((await a.call("GET", "/api/projects/Bad_Name")).status).toBe(400);
  });
});

describe("admin API over HTTP", () => {
  let server: AdminServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  test("listens on 127.0.0.1 only", () => {
    server = startAdminServer({ db: state(), home: tempDir(), owners: [OWNER], sandboxes: 1 }, 0);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  test("lists tickets", async () => {
    const db = state();
    addTicket(db, { project: "site", title: "Fix the footer" });
    server = startAdminServer({ db, home: tempDir(), owners: [OWNER], sandboxes: 1 }, 0);
    const r = await fetch(`${server.url}/api/tickets`, { headers: as(OWNER) });
    const body = (await r.json()) as { tickets: { title: string; state: string }[] };
    expect(body.tickets.map((t) => [t.title, t.state])).toEqual([["Fix the footer", "queued"]]);
  });

  test("streams new events, resuming after Last-Event-ID", async () => {
    const db = state();
    server = startAdminServer({ db, home: tempDir(), owners: [OWNER], sandboxes: 1, pollMs: 20 }, 0);
    const ticket = addTicket(db, { project: "site", title: "t" }); // writes ticket.added
    const ctl = new AbortController();
    const r = await fetch(`${server.url}/api/events`, { headers: { ...as(OWNER), "Last-Event-ID": "0" }, signal: ctl.signal });
    expect(r.headers.get("Content-Type")).toBe("text/event-stream");
    recordEvent(db, { kind: "test.later", ticketId: ticket.id });

    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let text = "";
    const until = Date.now() + 5_000;
    while (!text.includes("test.later") && Date.now() < until) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value);
    }
    ctl.abort();
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    const kinds = [...text.matchAll(/^data: (.*)$/gm)].map((m) => (JSON.parse(m[1] as string) as { kind: string }).kind);
    expect(kinds).toEqual(["ticket.added", "test.later"]);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });
});
