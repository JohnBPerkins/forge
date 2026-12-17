/**
 * The code viewer's routes (backlog Ticket 30): refs, a directory, a file, a
 * search across the project, blame, and a forced fetch, over the git layer in
 * src/core/code.ts. Owner-only like every route in admin.ts, which registers
 * them.
 *
 * Project and repo are URL-encoded path segments; a repo is the manifest's
 * `owner/name`, so it arrives as `owner%2Fname`.
 *
 * Blame (Ticket 35) joins each range's commit to src/core/provenance.ts, so a
 * line Forge wrote names its ticket, run, epic, spec and brief.
 *
 * A CodeError keeps its status (400, 404, and the documented 413, 502 and
 * 504), never 500. Git's stderr can hold a remote URL, so it is logged here
 * and the client gets a short message instead.
 */
import { blame, CodeError, file, refs, resolve, search, tree, type BlameRange, type CodeDeps, type CodeFile, type CodeGit, type Ref, type SearchResult, type TokenSource, type TreeEntry } from "../core/code";
import type { Db } from "../core/db";
import { loadManifest } from "../core/manifest";
import { originsOf, type Origin, type OriginKind } from "../core/provenance";
import { getRun } from "../core/runs";
import { getTicket, type TicketState } from "../core/tickets";

export interface CodeRouteDeps {
  home: string;
  db: Db;
  credentials?: TokenSource | undefined;
  git: CodeGit;
  now?: () => Date;
  /** Where git's full error goes; stderr by default. */
  log?: (line: string) => void;
}

/** A repo of the project as `GET /api/code/:project` lists it. */
export interface CodeRepo {
  /** The manifest's `owner/name`. */
  name: string;
  default: string | null;
  branches: Ref[];
  tags: Ref[];
  /** Set when the repo couldn't be fetched or read; its refs are then empty. */
  error?: string;
}

export interface CodeReposResponse {
  project: string;
  repos: CodeRepo[];
}

export interface CodeTreeResponse {
  /** The commit `rev` resolved to. */
  sha: string;
  dir: string;
  entries: TreeEntry[];
}

export type CodeFileResponse = CodeFile;

/** Where a blamed commit came from, when Forge made it: the ticket, its run, its epic, and whose spec and brief apply. */
export interface BlameOrigin {
  kind: OriginKind;
  ticket: { id: number; title: string; state: TicketState; project: string };
  run: { id: number; stage: string; started_at: string } | null;
  /** The ticket's epic; or, for an epic's own squash merge, the epic itself with the children whose work it holds. */
  epic: { id: number; title: string; children: { id: number; title: string }[] } | null;
  /** The ticket whose spec applies: the epic's plan, or the ticket's own body. */
  specTicketId: number;
  /** The run that wrote the ticket's latest brief, if any. */
  briefRunId: number | null;
}

/** A blamed range; `origin` is null for a commit Forge didn't make, which shows its author and summary. */
export interface CodeBlameRange extends BlameRange {
  origin: BlameOrigin | null;
}

export interface CodeBlameResponse {
  sha: string;
  path: string;
  ranges: CodeBlameRange[];
}

export interface CodeSearchFile {
  path: string;
  matches: { line: number; column: number; text: string }[];
}

export interface CodeSearchRepo {
  repo: string;
  /** The commit searched. */
  sha: string;
  files: CodeSearchFile[];
}

export interface CodeSearchResponse {
  repos: CodeSearchRepo[];
  truncated: boolean;
  partial: boolean;
  problems: string[];
}

/** The header a file at a full commit sha gets: it can never change. */
export const IMMUTABLE = "private, max-age=31536000, immutable";

type CodeHandler = (req: Request, url: URL, login: string, m: RegExpExecArray) => Promise<Response>;

const json = (body: unknown, status = 200, headers?: Record<string, string>) => Response.json(body, { status, ...(headers !== undefined && { headers }) });

export const isFullSha = (rev: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(rev);

/**
 * Messages in src/core/code.ts that end in git's stderr, and what the client
 * gets instead. Anything else still holding a URL or a line break is replaced
 * too, in case a message grows stderr later.
 */
const STDERR_TAILS: [RegExp, (m: RegExpExecArray) => string][] = [
  [/^couldn't fetch (\S+): /, (m) => `couldn't fetch ${m[1]}`],
  [/^couldn't read blob ([0-9a-f]+): /, (m) => `couldn't read blob ${m[1]}`],
  [/^couldn't blame "(.*?)": /s, (m) => `couldn't blame "${m[1]}"`],
  [/^git grep refused the search: /, () => "git grep refused the search: check the regex"],
  [/^git grep failed: /, () => "git grep failed"],
];

/** A CodeError's message without git's stderr. */
export function publicMessage(message: string): string {
  for (const [re, short] of STDERR_TAILS) {
    const m = re.exec(message);
    if (m !== null) return short(m);
  }
  if (/:\/\/|[\r\n]|\bfatal:|\berror:/.test(message)) return "git failed; Forge's log has the details";
  return message;
}

/** A search problem is `<repo>: <message>`; keep the repo, clean the message. */
function publicProblem(problem: string): string {
  const i = problem.indexOf(": ");
  return i === -1 ? publicMessage(problem) : `${problem.slice(0, i)}: ${publicMessage(problem.slice(i + 2))}`;
}

function param(url: URL, key: string): string | undefined {
  const v = url.searchParams.get(key);
  return v === null || v === "" ? undefined : v;
}

const flag = (url: URL, key: string) => ["1", "true", "yes", "on"].includes((url.searchParams.get(key) ?? "").toLowerCase());

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new CodeError(400, "a project or repo name isn't URL-encoded properly");
  }
}

/** The project's repo names, or a 404. */
function reposOf(home: string, project: string): string[] {
  try {
    return loadManifest(home, project).repos.map((r) => r.name);
  } catch {
    throw new CodeError(404, `no project "${project}"`);
  }
}

/** The code viewer's routes, in admin.ts's route table shape. */
export function codeRoutes(deps: CodeRouteDeps): [string, RegExp, CodeHandler][] {
  const log = deps.log ?? ((line: string) => console.error(line));
  const core: CodeDeps = { home: deps.home, db: deps.db, credentials: deps.credentials, git: deps.git, ...(deps.now !== undefined && { now: deps.now }) };

  /** Logs what git said and answers with a short message; a CodeError keeps its status. */
  const guard =
    (h: CodeHandler): CodeHandler =>
    async (req, url, login, m) => {
      try {
        return await h(req, url, login, m);
      } catch (e) {
        if (e instanceof CodeError) {
          const msg = publicMessage(e.message);
          if (msg !== e.message) log(`code viewer: ${req.method} ${url.pathname}: ${e.message}`);
          return json({ error: msg }, e.status);
        }
        log(`code viewer: ${req.method} ${url.pathname}: ${(e as Error).stack ?? String(e)}`);
        return json({ error: "the code viewer failed; Forge's log has the details" }, 500);
      }
    };

  /** `rev`, or the repo's default branch when it's absent. */
  const revOrDefault = async (project: string, repo: string, url: URL): Promise<string> => {
    const rev = param(url, "rev");
    if (rev !== undefined) return rev;
    const d = (await refs(core, project, repo)).default;
    if (d === null) throw new CodeError(404, `${repo} has no branches`);
    return d;
  };

  const listRepos = async (project: string, refresh: boolean): Promise<CodeReposResponse> => {
    const repos: CodeRepo[] = [];
    for (const name of reposOf(deps.home, project)) {
      try {
        repos.push({ name, ...(await refs(core, project, name, { refresh })) });
      } catch (e) {
        if (!(e instanceof CodeError)) throw e;
        const msg = publicMessage(e.message);
        if (msg !== e.message) log(`code viewer: refs of ${name} in ${project}: ${e.message}`);
        repos.push({ name, default: null, branches: [], tags: [], error: msg });
      }
    }
    return { project, repos };
  };

  const repoRoute = (what: string) => new RegExp(`^/api/code/([^/]+)/([^/]+)/${what}$`);

  return [
    ["GET", /^\/api\/code\/([^/]+)$/, guard(async (_r, _u, _l, m) => json(await listRepos(decode(m[1]!), false)))],
    [
      "POST",
      /^\/api\/code\/([^/]+)\/refresh$/,
      guard(async (req, _u, _l, m) => {
        await req.text();
        return json(await listRepos(decode(m[1]!), true));
      }),
    ],
    [
      "GET",
      /^\/api\/code\/([^/]+)\/search$/,
      guard(async (_r, url, _l, m) => {
        const project = decode(m[1]!);
        const revs: Record<string, string> = {};
        for (const [k, v] of url.searchParams) if (k.startsWith("rev.") && v !== "") revs[k.slice(4)] = v;
        const glob = param(url, "glob");
        const r = await search(core, project, url.searchParams.get("q") ?? "", { revs, regex: flag(url, "regex"), caseSensitive: flag(url, "case"), ...(glob !== undefined && { pathGlob: glob }) });
        for (const p of r.problems) if (publicProblem(p) !== p) log(`code viewer: search in ${project}: ${p}`);
        return json(grouped(r));
      }),
    ],
    [
      "GET",
      repoRoute("tree"),
      guard(async (_r, url, _l, m) => {
        const [project, repo] = [decode(m[1]!), decode(m[2]!)];
        const sha = await resolve(core, project, repo, await revOrDefault(project, repo, url));
        const dir = param(url, "dir") ?? "";
        const entries = await tree(core, project, repo, sha, dir);
        return json({ sha, dir: dir.replace(/\/+$/, ""), entries } satisfies CodeTreeResponse);
      }),
    ],
    [
      "GET",
      repoRoute("file"),
      guard(async (_r, url, _l, m) => {
        const [project, repo] = [decode(m[1]!), decode(m[2]!)];
        const rev = await revOrDefault(project, repo, url);
        const f = await file(core, project, repo, rev, url.searchParams.get("path") ?? "");
        // A branch may be named like a sha; only a rev that is its own commit can never change.
        const fixed = isFullSha(rev) && (await resolve(core, project, repo, rev)) === rev;
        return json(f satisfies CodeFileResponse, 200, fixed ? { "Cache-Control": IMMUTABLE } : undefined);
      }),
    ],
    [
      "GET",
      repoRoute("blame"),
      guard(async (_r, url, _l, m) => {
        const [project, repo] = [decode(m[1]!), decode(m[2]!)];
        const sha = await resolve(core, project, repo, await revOrDefault(project, repo, url));
        const path = url.searchParams.get("path") ?? "";
        const ranges = await blame(core, project, repo, sha, path);
        return json({ sha, path, ranges: withOrigins(deps.db, repo, ranges) } satisfies CodeBlameResponse);
      }),
    ],
  ];
}

/** Blame ranges joined to provenance: each commit Forge recorded gets its ticket, run and epic. */
export function withOrigins(db: Db, repo: string, ranges: BlameRange[]): CodeBlameRange[] {
  const origins = originsOf(db, repo, ranges.map((r) => r.commit));
  const tickets = new Map<number, { id: number; title: string; state: TicketState; project: string } | null>();
  const ticket = (id: number) => {
    if (!tickets.has(id)) {
      const t = getTicket(db, id);
      tickets.set(id, t === null ? null : { id, title: t.title, state: t.state, project: t.project });
    }
    return tickets.get(id)!;
  };
  const joined = new Map<string, BlameOrigin | null>();
  const join = (o: Origin): BlameOrigin | null => {
    const t = ticket(o.ticket);
    if (t === null) return null;
    const r = o.run === null ? null : getRun(db, o.run);
    const titled = (id: number) => ({ id, title: ticket(id)?.title ?? `#${id}` });
    const epic =
      o.epic !== null ? { ...titled(o.epic), children: [] } : o.children.length > 0 ? { id: t.id, title: t.title, children: o.children.map(titled) } : null;
    return {
      kind: o.kind,
      ticket: t,
      run: r === null ? null : { id: r.id, stage: r.stage, started_at: r.started_at },
      epic,
      specTicketId: o.specTicketId,
      briefRunId: o.briefRunId,
    };
  };
  return ranges.map((r) => {
    if (!joined.has(r.commit)) {
      const o = origins.get(r.commit);
      joined.set(r.commit, o === undefined ? null : join(o));
    }
    return { ...r, origin: joined.get(r.commit)! };
  });
}

/** Search matches grouped by repo, then path, in the order git found them. */
function grouped(r: SearchResult): CodeSearchResponse {
  const repos: CodeSearchRepo[] = [];
  for (const x of r.matches) {
    let repo = repos.at(-1);
    if (repo === undefined || repo.repo !== x.repo) repos.push((repo = { repo: x.repo, sha: x.sha, files: [] }));
    let f = repo.files.at(-1);
    if (f === undefined || f.path !== x.path) repo.files.push((f = { path: x.path, matches: [] }));
    f.matches.push({ line: x.line, column: x.column, text: x.text });
  }
  return { repos, truncated: r.truncated, partial: r.partial, problems: r.problems.map(publicProblem) };
}
