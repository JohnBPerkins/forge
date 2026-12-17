import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openState, type Db } from "../../src/core/db";
import { recordEvent } from "../../src/core/events";
import { recordOrigins } from "../../src/core/provenance";
import { startRun } from "../../src/core/runs";
import { addTicket } from "../../src/core/tickets";
import { paths } from "../../src/core/paths";
import { git } from "../../src/git/git";
import { OWNER_HEADER, startAdminServer, WRITE_HEADER, type AdminServer } from "../../src/server/admin";
import { hostCodeGit } from "../../src/git/code-git";
import type { CodeGit } from "../../src/core/code";
import { IMMUTABLE, type CodeBlameResponse, type CodeDefinitionResponse, type CodeReferencesResponse, type CodeSymbolsResponse, type CodeFileResponse, type CodeReposResponse, type CodeSearchResponse, type CodeTreeResponse } from "../../src/server/code";
import { tempDir } from "../helpers";

const OWNER = "owner@example.com";

/** Commit `files` in the working repo `dir`, as Alice unless `who` says otherwise. */
async function commit(dir: string, files: Record<string, string>, msg: string, who = "Alice") {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  await git(dir, ["add", "-A"]);
  const date = "1700000000 +0000";
  await git(dir, ["-c", `user.name=${who}`, "-c", `user.email=${who.toLowerCase()}@example.com`, "commit", "--quiet", "-m", msg], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

/** A working repo and its bare origin. */
async function makeRepo(root: string, name: string) {
  const work = join(root, "work", name);
  mkdirSync(work, { recursive: true });
  await git(work, ["init", "--quiet", "-b", "main"]);
  const origin = join(root, "origin", `${name}.git`);
  mkdirSync(join(root, "origin"), { recursive: true });
  await git(root, ["init", "--quiet", "--bare", "-b", "main", origin]);
  await git(work, ["remote", "add", "origin", origin]);
  const push = () => git(work, ["push", "--quiet", "--force", "--tags", "origin", "refs/heads/*:refs/heads/*"]);
  return { work, origin, push };
}

function manifest(project: string, repos: { name: string; url: string }[]): string {
  return `project: ${project}
repos:
${repos.map((r) => `  - name: ${r.name}\n    url: ${r.url}\n    check: "true"\n`).join("")}agents:
  implementer: claude-code/sonnet
limits:
  spend_per_run_usd: 1
  minutes_per_run: 1
concurrency:
  max_agents: 1
permissions:
  push: "agent/*"
egress: [github.com]
reviews: []
`;
}

let server: AdminServer;
let site: Awaited<ReturnType<typeof makeRepo>>;
let head = "";
let first = "";
const logged: string[] = [];
let goneUrl = "";
let db: Db;
/** you/api's blame.ts: a commit by hand, an agent's commit and an epic's squash merge. */
const shas = { human: "", agent: "", squash: "" };

const enc = encodeURIComponent;
const SITE = enc("you/site");

async function call(method: string, path: string, headers: Record<string, string> = { [OWNER_HEADER]: OWNER }) {
  const r = await fetch(`${server.url}${path}`, {
    method,
    headers: { ...headers, ...(method !== "GET" && { [WRITE_HEADER]: "1", "Content-Type": "application/json" }) },
    ...(method !== "GET" && { body: "{}" }),
  });
  return { status: r.status, headers: r.headers, body: (await r.json()) as Record<string, unknown> };
}
const get = async <T,>(path: string) => {
  const r = await call("GET", path);
  expect(r.status).toBe(200);
  return r.body as T;
};

beforeAll(async () => {
  const root = tempDir();
  const home = join(root, ".forge");
  mkdirSync(paths(home).projects, { recursive: true });
  site = await makeRepo(root, "site");
  const api = await makeRepo(root, "api");
  goneUrl = `file://${join(root, "origin", "gone.git")}`;
  writeFileSync(join(paths(home).projects, "toy.yaml"), manifest("toy", [{ name: "you/site", url: `file://${site.origin}` }, { name: "you/api", url: `file://${api.origin}` }]));
  writeFileSync(join(paths(home).projects, "broken.yaml"), manifest("broken", [{ name: "you/gone", url: goneUrl }]));

  await commit(site.work, { "README.md": "# site\nneedle in the readme\n" }, "first");
  first = (await git(site.work, ["rev-parse", "HEAD"])).trim();
  await git(site.work, ["tag", "v1"]);
  await commit(site.work, { "src/a.ts": "const needle = 1;\nconst other = 2;\n", "src/b.ts": "export const needle = 3;\n", "notes.txt": "plain\n" }, "second");
  head = (await git(site.work, ["rev-parse", "HEAD"])).trim();
  await git(site.work, ["branch", "feature", first]);
  await site.push();
  await commit(api.work, { "server.ts": "// the needle of the api\n" }, "api");
  await commit(api.work, { "blame.ts": "one\ntwo\n" }, "by hand", "Bob");
  shas.human = (await git(api.work, ["rev-parse", "HEAD"])).trim();
  await commit(api.work, { "blame.ts": "one\ntwo\nthree\nfour\n" }, "add three and four", "Forge Agent");
  shas.agent = (await git(api.work, ["rev-parse", "HEAD"])).trim();
  await commit(api.work, { "blame.ts": "one\ntwo\nthree\nfour\nfive\n" }, "Epic: five (#1)", "Owner");
  shas.squash = (await git(api.work, ["rev-parse", "HEAD"])).trim();
  await api.push();

  db = openState(tempDir());
  server = startAdminServer({ db, home, owners: [OWNER], sandboxes: 1, log: (l) => logged.push(l) }, 0);
});

afterAll(() => server?.stop());

describe("code viewer API: who may call it", () => {
  test("a request with no Tailscale identity is refused, as /api/tickets is", async () => {
    for (const [method, path] of [
      ["GET", "/api/code/toy"],
      ["GET", `/api/code/toy/${SITE}/tree`],
      ["GET", `/api/code/toy/${SITE}/file?path=README.md`],
      ["GET", `/api/code/toy/${SITE}/blame?path=README.md`],
      ["GET", `/api/code/toy/${SITE}/symbols?path=src/a.ts`],
      ["GET", `/api/code/toy/${SITE}/definition?name=needle`],
      ["GET", `/api/code/toy/${SITE}/references?name=needle`],
      ["GET", "/api/code/toy/search?q=needle"],
      ["POST", "/api/code/toy/refresh"],
      ["GET", "/api/tickets"],
    ] as const) {
      const r = await call(method, path, {});
      expect(r.status).toBe(403);
      expect(r.body.error).toContain("no Tailscale identity");
    }
  });

  test("a login that isn't an owner is refused", async () => {
    expect((await call("GET", "/api/code/toy", { [OWNER_HEADER]: "someone@example.com" })).status).toBe(403);
  });
});

describe("code viewer API: routes", () => {
  test("GET /api/code/:project lists each repo with its default branch and refs", async () => {
    const r = await get<CodeReposResponse>("/api/code/toy");
    expect(r.project).toBe("toy");
    expect(r.repos.map((x) => x.name)).toEqual(["you/site", "you/api"]);
    const s = r.repos[0]!;
    expect(s.default).toBe("main");
    expect(s.error).toBeUndefined();
    expect(s.branches).toContainEqual({ name: "main", sha: head });
    expect(s.branches).toContainEqual({ name: "feature", sha: first });
    expect(s.tags).toEqual([{ name: "v1", sha: first }]);
  });

  test("tree resolves the rev and lists a directory", async () => {
    const root = await get<CodeTreeResponse>(`/api/code/toy/${SITE}/tree?rev=main`);
    expect(root.sha).toBe(head);
    expect(root.entries.map((e) => e.name)).toEqual(["src", "README.md", "notes.txt"]);
    const src = await get<CodeTreeResponse>(`/api/code/toy/${SITE}/tree?rev=main&dir=src`);
    expect(src.dir).toBe("src");
    expect(src.entries.map((e) => e.path)).toEqual(["src/a.ts", "src/b.ts"]);
    // No rev: the default branch.
    expect((await get<CodeTreeResponse>(`/api/code/toy/${SITE}/tree`)).sha).toBe(head);
    expect((await get<CodeTreeResponse>(`/api/code/toy/${SITE}/tree?rev=v1`)).sha).toBe(first);
  });

  test("file returns code.ts's payload", async () => {
    const r = await call("GET", `/api/code/toy/${SITE}/file?rev=main&path=src/a.ts`);
    expect(r.status).toBe(200);
    const f = r.body as unknown as CodeFileResponse;
    expect(f).toMatchObject({ path: "src/a.ts", binary: false, truncated: false, text: "const needle = 1;\nconst other = 2;\n" });
    expect(f.size).toBe(35);
  });

  test("a file at a full sha is immutable; at a branch, a tag or a short sha it isn't", async () => {
    const full = await call("GET", `/api/code/toy/${SITE}/file?rev=${head}&path=README.md`);
    expect(full.status).toBe(200);
    expect(full.headers.get("Cache-Control")).toBe(IMMUTABLE);
    for (const rev of ["main", "v1", head.slice(0, 12)]) {
      const r = await call("GET", `/api/code/toy/${SITE}/file?rev=${rev}&path=README.md`);
      expect(r.status).toBe(200);
      expect(r.headers.get("Cache-Control")).not.toBe(IMMUTABLE);
    }
  });

  test("blame gives ranges of lines", async () => {
    const b = await get<CodeBlameResponse>(`/api/code/toy/${SITE}/blame?rev=main&path=README.md`);
    expect(b.sha).toBe(head);
    expect(b.ranges).toEqual([{ start: 1, end: 2, commit: first, author: "Alice", authorTime: 1_700_000_000, summary: "first", origin: null }]);
  });

  test("blame joins an agent commit and an epic's squash merge to their tickets; another commit keeps its author", async () => {
    // The provenance fixtures: an epic with a child, the child's run and brief, and where each commit came from.
    const epic = addTicket(db, { project: "toy", title: "Epic of numbers" });
    db.run("UPDATE tickets SET type = 'epic', plan = '[]' WHERE id = ?", [epic.id]);
    const kid = addTicket(db, { project: "toy", title: "Add three and four" });
    db.run("UPDATE tickets SET parent_id = ?, state = 'done' WHERE id = ?", [epic.id, kid.id]);
    const run = startRun(db, kid.id, "implement");
    recordEvent(db, { kind: "brief", ticketId: kid.id, runId: run.id, data: { by: "brief" } });
    recordOrigins(db, { repo: "you/api", shas: [shas.agent], ticketId: kid.id, runId: run.id, kind: "agent" });
    recordOrigins(db, { repo: "you/api", shas: [shas.squash], ticketId: epic.id, runId: null, kind: "pr_merge" });
    // The same sha in another repo means nothing here.
    recordOrigins(db, { repo: "you/site", shas: [shas.human], ticketId: kid.id, runId: run.id, kind: "agent" });

    const b = await get<CodeBlameResponse>(`/api/code/toy/${enc("you/api")}/blame?rev=main&path=blame.ts`);
    expect(b.ranges.map((r) => [r.start, r.end, r.commit])).toEqual([
      [1, 2, shas.human],
      [3, 4, shas.agent],
      [5, 5, shas.squash],
    ]);
    const [human, agent, squash] = b.ranges;
    expect(human).toMatchObject({ author: "Bob", summary: "by hand", origin: null });
    expect(agent!.origin).toEqual({
      kind: "agent",
      ticket: { id: kid.id, title: "Add three and four", state: "done", project: "toy" },
      run: { id: run.id, stage: "implement", started_at: run.started_at },
      epic: { id: epic.id, title: "Epic of numbers", children: [] },
      specTicketId: epic.id,
      briefRunId: run.id,
    });
    expect(agent!.summary).toBe("add three and four");
    expect(squash!.origin).toEqual({
      kind: "pr_merge",
      ticket: { id: epic.id, title: "Epic of numbers", state: "queued", project: "toy" },
      run: null,
      epic: { id: epic.id, title: "Epic of numbers", children: [{ id: kid.id, title: "Add three and four" }] },
      specTicketId: epic.id,
      briefRunId: null,
    });
  });

  test("search groups matches by repo and path, and says if it's partial", async () => {
    const r = await get<CodeSearchResponse>(`/api/code/toy/search?q=NEEDLE`);
    expect(r.partial).toBe(false);
    expect(r.truncated).toBe(false);
    expect(r.problems).toEqual([]);
    expect(r.repos.map((x) => [x.repo, x.sha === head || x.repo === "you/api"])).toEqual([
      ["you/site", true],
      ["you/api", true],
    ]);
    expect(r.repos[0]!.files.map((f) => f.path)).toEqual(["README.md", "src/a.ts", "src/b.ts"]);
    expect(r.repos[0]!.files[1]!.matches).toEqual([{ line: 1, column: 7, text: "const needle = 1;" }]);
  });

  test("search takes case, regex, glob and a rev per repo", async () => {
    expect((await get<CodeSearchResponse>(`/api/code/toy/search?q=NEEDLE&case=1`)).repos).toEqual([]);
    const re = await get<CodeSearchResponse>(`/api/code/toy/search?q=${enc("needle = [12]")}&regex=1&glob=${enc("src/*")}`);
    expect(re.repos.flatMap((x) => x.files.map((f) => f.path))).toEqual(["src/a.ts"]);
    const old = await get<CodeSearchResponse>(`/api/code/toy/search?q=needle&${enc("rev.you/site")}=v1`);
    expect(old.repos[0]).toMatchObject({ repo: "you/site", sha: first });
    expect(old.repos[0]!.files.map((f) => f.path)).toEqual(["README.md"]);
  });

  test("POST refresh fetches now, though the mirrors are fresh", async () => {
    await git(site.work, ["branch", "later", head]);
    await site.push();
    expect((await get<CodeReposResponse>("/api/code/toy")).repos[0]!.branches.map((b) => b.name)).not.toContain("later");
    const r = await call("POST", "/api/code/toy/refresh");
    expect(r.status).toBe(200);
    expect((r.body as unknown as CodeReposResponse).repos[0]!.branches.map((b) => b.name)).toContain("later");
  });
});

describe("code viewer API: errors", () => {
  test("a bad rev or path is a 400", async () => {
    for (const path of [
      `/api/code/toy/${SITE}/tree?rev=${enc("--output=/tmp/x")}`,
      `/api/code/toy/${SITE}/tree?rev=main&dir=${enc("../..")}`,
      `/api/code/toy/${SITE}/file?rev=main&path=${enc("/etc/passwd")}`,
      `/api/code/toy/${SITE}/file?rev=main&path=${enc("src/../../x")}`,
      `/api/code/toy/${SITE}/file?rev=main`,
      `/api/code/toy/${SITE}/blame?rev=${enc("-p")}&path=README.md`,
      `/api/code/toy/search?q=`,
      `/api/code/toy/search?q=${enc("a(")}&regex=1`,
    ]) {
      const r = await call("GET", path);
      expect({ path, status: r.status }).toEqual({ path, status: 400 });
      expect(typeof r.body.error).toBe("string");
    }
  });

  test("an unknown repo, project, rev or file is a 404", async () => {
    for (const path of [
      `/api/code/toy/${enc("you/nope")}/tree?rev=main`,
      `/api/code/toy/${enc("you/nope")}/file?rev=main&path=README.md`,
      // Another project's repo isn't served through this one.
      `/api/code/toy/${enc("you/gone")}/tree`,
      `/api/code/nope`,
      `/api/code/nope/search?q=x`,
      `/api/code/toy/search?q=x&${enc("rev.you/nope")}=main`,
      `/api/code/toy/${SITE}/tree?rev=no-such-branch`,
      `/api/code/toy/${SITE}/file?rev=main&path=missing.txt`,
      `/api/code/toy/${SITE}/tree?rev=main&dir=README.md`,
    ]) {
      const r = await call("GET", path);
      expect({ path, status: r.status }).toEqual({ path, status: 404 });
    }
  });

  test("git's stderr is logged, never sent back", async () => {
    const before = logged.length;
    const list = await get<CodeReposResponse>("/api/code/broken");
    expect(list.repos[0]).toMatchObject({ name: "you/gone", branches: [], error: "couldn't fetch you/gone" });
    const tree = await call("POST", `/api/code/broken/refresh`);
    expect(JSON.stringify(tree.body)).not.toContain("file://");
    const r = await call("GET", `/api/code/broken/${enc("you/gone")}/tree?rev=main`);
    expect(r.status).not.toBe(500);
    expect(r.body.error).toBe("couldn't fetch you/gone");
    const s = await get<CodeSearchResponse>("/api/code/broken/search?q=x");
    expect(s.problems).toEqual(["you/gone: couldn't fetch you/gone"]);
    const bad = await call("GET", `/api/code/toy/search?q=${enc("a(")}&regex=1`);
    expect(bad.body.error).toBe("git grep refused the search: check the regex");
    const fresh = logged.slice(before).join("\n");
    expect(fresh).toContain("couldn't fetch you/gone:");
    expect(fresh).toContain(goneUrl.slice("file://".length));
  });
});

describe("code viewer API: navigation", () => {
  /** A navigation route's answer once its commit is indexed (polled while it says indexing). */
  async function ready<T extends object>(path: string): Promise<Exclude<T, { indexing: true }>> {
    for (let i = 0; i < 100; i++) {
      const r = await get<T>(path);
      if (!("indexing" in r)) return r as Exclude<T, { indexing: true }>;
      await Bun.sleep(50);
    }
    throw new Error(`${path} was still indexing`);
  }

  test("definition: the same file first, then the rest of the repo", async () => {
    const r = await ready<CodeDefinitionResponse>(`/api/code/toy/${SITE}/definition?rev=main&name=needle&path=src/a.ts`);
    expect(r.sha).toBe(head);
    expect(r.name).toBe("needle");
    expect(r.definitions.map((d) => `${d.tier} ${d.repo} ${d.path}:${d.line}:${d.col} ${d.kind}`)).toEqual(["file you/site src/a.ts:1:7 constant", "repo you/site src/b.ts:1:14 constant"]);
    expect(r.partial).toBe(false);
  });

  test("references, grouped by file; symbols at the cursor", async () => {
    await commit(site.work, { "src/c.ts": "export function go() {}\ngo();\nfunction other() { go(); }\n" }, "third");
    await site.push();
    await call("POST", "/api/code/toy/refresh");
    const refs = await ready<CodeReferencesResponse>(`/api/code/toy/${SITE}/references?rev=main&name=go`);
    expect(refs.files).toEqual([
      {
        path: "src/c.ts",
        references: [
          { name: "go", kind: "call", role: "ref", line: 2, col: 1, endLine: 2, scope: null },
          { name: "go", kind: "call", role: "ref", line: 3, col: 20, endLine: 3, scope: "other" },
        ],
      },
    ]);
    const at = await ready<CodeSymbolsResponse>(`/api/code/toy/${SITE}/symbols?rev=main&path=src/c.ts&line=1&col=18`);
    expect(at.symbols).toEqual([{ name: "go", kind: "function", role: "def", line: 1, col: 17, endLine: 1, scope: null }]);
    const all = await ready<CodeSymbolsResponse>(`/api/code/toy/${SITE}/symbols?rev=main&path=src/c.ts`);
    expect(all.symbols.map((s) => `${s.role} ${s.name}`)).toEqual(["def go", "ref go", "def other", "ref go"]);
  });

  test("bad input is a 400 and an unknown repo a 404, before any indexing", async () => {
    for (const path of [`/api/code/toy/${SITE}/definition?rev=main`, `/api/code/toy/${SITE}/definition?rev=main&name=a&path=${enc("../x")}`, `/api/code/toy/${SITE}/references?rev=main&name=${enc("a\nb")}`, `/api/code/toy/${SITE}/symbols?rev=main&path=${enc("../x")}`, `/api/code/toy/${SITE}/symbols?rev=main&path=a.ts&line=0`]) {
      expect({ path, status: (await call("GET", path)).status }).toEqual({ path, status: 400 });
    }
    expect((await call("GET", `/api/code/toy/${enc("you/nope")}/definition?name=x`)).status).toBe(404);
  });

  test("while a commit is indexing the routes say so, and indexing goes on in the background", async () => {
    // A second server whose git holds the blob reads until released, so the index can't finish in time.
    const root = tempDir();
    const home = join(root, ".forge");
    mkdirSync(paths(home).projects, { recursive: true });
    writeFileSync(join(paths(home).projects, "toy.yaml"), manifest("toy", [{ name: "you/site", url: `file://${site.origin}` }]));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let batches = 0;
    const slow: CodeGit = {
      ...hostCodeGit,
      run: async (cwd, args, opts) => {
        if (args.includes("--batch")) {
          batches++;
          await gate;
        }
        return hostCodeGit.run(cwd, args, opts);
      },
    };
    const held = startAdminServer({ db: openState(tempDir()), home, owners: [OWNER], sandboxes: 1, codeGit: slow, log: (l) => logged.push(l) }, 0);
    try {
      const at = (p: string) => fetch(`${held.url}${p}`, { headers: { [OWNER_HEADER]: OWNER } }).then((r) => r.json() as Promise<Record<string, unknown>>);
      expect(await at(`/api/code/toy/${SITE}/definition?rev=main&name=needle`)).toEqual({ indexing: true, sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
      expect(await at(`/api/code/toy/${SITE}/references?rev=main&name=needle`)).toMatchObject({ indexing: true });
      expect(await at(`/api/code/toy/${SITE}/symbols?rev=main&path=src/a.ts`)).toMatchObject({ indexing: true });
      // One index for the commit, however many callers asked.
      expect(batches).toBe(1);
      release();
      let r: Record<string, unknown> = { indexing: true };
      for (let i = 0; i < 100 && r.indexing === true; i++) {
        await Bun.sleep(20);
        r = await at(`/api/code/toy/${SITE}/definition?rev=main&name=needle`);
      }
      expect((r.definitions as unknown[]).length).toBe(2);
      expect(batches).toBe(1);
    } finally {
      held.stop();
    }
  });
});
