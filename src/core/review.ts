/**
 * Reviewing a pull request inside Forge (Phase 4 task 6): the diff, from
 * Forge's own copy of each PR's branch, never from a run folder.
 *
 * For each open PR of a ticket (or an epic), Forge fetches the PR's head and
 * base branches from GitHub into a bare repo under `~/.forge/review/` (never
 * mounted), and diffs there: from where the branches meet to the head, or,
 * for "changes since my last review", from the head the owner last reviewed.
 * Git runs with no hooks, external diff tools or textconv, so nothing in the
 * fetched commits runs.
 *
 * Files come ordered by importance: always-needs-you paths first, then files
 * the brief cites, then the rest, with lockfiles, generated files and
 * snapshots last and collapsed. A file marked viewed stays viewed until its
 * content changes.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { matchesAny } from "../checks/path-policy";
import { tokenForUrl, type Credentials } from "../git/credentials";
import { parseDiff, type DiffFile } from "../git/diff";
import { git, tokenEnv } from "../git/git";
import type { GitHubClient } from "../git/github";
import type { Db } from "./db";
import { ticketEvents } from "./events";
import { loadManifest, type Manifest } from "./manifest";
import { paths } from "./paths";
import { ticketPrs, type PrRow } from "./prs";
import { getTicket } from "./tickets";

export interface ReviewDeps {
  db: Db;
  home: string;
  github: GitHubClient;
  credentials?: Credentials | undefined;
  now?: () => Date;
}

export interface ReviewFile extends DiffFile {
  /** Why it comes first: an always-needs-you path, or a file the brief cites; else null. */
  important: "always" | "brief" | null;
  /** A lockfile, generated file or snapshot: shown folded. */
  collapsed: boolean;
  /** Marked viewed, and unchanged since. */
  viewed: boolean;
}

/** A comment on a line of the PR on GitHub, by anyone. */
export interface GitHubLineComment {
  id: number;
  author: string;
  body: string;
  at: string;
  url: string;
  path: string;
  /** Its line in the PR's latest diff, or null once the code under it changed (outdated). */
  line: number | null;
  start_line: number | null;
  side: "LEFT" | "RIGHT";
  /** The comment it answers, for a reply in a thread. */
  reply_to: number | null;
}

/** A review's summary or a comment on the PR's conversation, on GitHub. */
export interface GitHubNote {
  kind: "review" | "comment";
  author: string;
  body: string;
  at: string;
  url: string;
  /** A review's verdict: APPROVED, CHANGES_REQUESTED, COMMENTED or DISMISSED; null for a comment. */
  state: string | null;
}

export interface RepoDiff {
  repo: string;
  /** The repo's folder name in run folders, which brief citations use. */
  dir: string;
  number: number;
  url: string;
  /** The commit the diff starts from, and the PR's head. */
  from: string;
  head: string;
  files: ReviewFile[];
  /** What's been said on the PR on GitHub, oldest first. */
  github: { comments: GitHubLineComment[]; notes: GitHubNote[] };
}

export interface TicketDiff {
  /** "since": only what changed since the owner's last review. */
  mode: "all" | "since";
  /** When the owner last reviewed it, or null if never. */
  reviewed_at: string | null;
  repos: RepoDiff[];
  /** PRs whose diff couldn't be read, and why. */
  problems: string[];
}

export class ReviewError extends Error {
  override name = "ReviewError";
}

const LOCKFILES = /(^|\/)(bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|Pipfile\.lock)$/;
const GENERATED = /(^|\/)(dist|build|out|vendor|node_modules|__snapshots__|generated)\/|\.(min\.(js|css)|snap|map|pb\.go)$|_pb2\.py$/;

/** A lockfile, generated file or snapshot, folded in the viewer. */
export const isCollapsed = (path: string): boolean => LOCKFILES.test(path) || GENERATED.test(path);

/** No hooks or fsmonitor; diffs also pass --no-ext-diff and --no-textconv. Forge's git never reads user config (git.ts). */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/** Forge's bare copy of `repo` for reviews, made the first time it's needed. */
async function reviewRepo(home: string, repo: string): Promise<string> {
  const dir = join(paths(home).review, `${repo.replace("/", "__")}.git`);
  if (!existsSync(dir)) {
    mkdirSync(paths(home).review, { recursive: true, mode: 0o700 });
    await git(paths(home).review, ["init", "--bare", "--quiet", dir]);
  }
  return dir;
}

interface Fetched {
  dir: string;
  head: string;
  /** Where the PR's branch meets its base. */
  base: string;
}

/** Fetch a PR's head and base branches into the review copy, under refs only Forge names. */
async function fetchPr(deps: ReviewDeps, ticketId: number, pr: PrRow, manifest: Manifest | null): Promise<Fetched> {
  const info = await deps.github.getJson(`/repos/${pr.repo}/pulls/${pr.number}`);
  const j = info.json as { head?: { ref?: string }; base?: { ref?: string } } | null;
  const headRef = j?.head?.ref;
  const baseRef = j?.base?.ref;
  if (info.status !== 200 || typeof headRef !== "string" || typeof baseRef !== "string") throw new ReviewError(`GitHub didn't describe ${pr.repo} #${pr.number} (HTTP ${info.status})`);
  const url = manifest?.repos.find((r) => r.name === pr.repo)?.url ?? `https://github.com/${pr.repo}.git`;
  const dir = await reviewRepo(deps.home, pr.repo);
  const token = await tokenForUrl(deps.credentials, url);
  await git(dir, [...SAFE, "fetch", "--quiet", "--no-tags", url, `+refs/heads/${headRef}:refs/forge/t${ticketId}/head`, `+refs/heads/${baseRef}:refs/forge/t${ticketId}/base`], tokenEnv(url, token));
  const head = (await git(dir, ["rev-parse", `refs/forge/t${ticketId}/head`])).trim();
  const base = (await git(dir, ["merge-base", `refs/forge/t${ticketId}/base`, head])).trim();
  return { dir, head, base };
}

/** Every page of a GitHub list, up to 500 items. A 404 is an empty list. */
async function allPages(github: GitHubClient, path: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await github.getJson(`${path}?per_page=100&page=${page}`);
    if (r.status === 404) break;
    if (r.status !== 200 || !Array.isArray(r.json)) throw new ReviewError(`GitHub answered ${path} with HTTP ${r.status}`);
    out.push(...(r.json as Record<string, unknown>[]));
    if (r.json.length < 100) break;
  }
  return out;
}

const login = (u: unknown) => String((u as { login?: unknown } | null)?.login ?? "someone");
const int = (n: unknown) => (typeof n === "number" ? n : null);

/** What's been said on a PR on GitHub: comments on its lines, review summaries, and its conversation. */
async function discussion(github: GitHubClient, pr: PrRow): Promise<RepoDiff["github"]> {
  const base = `/repos/${pr.repo}`;
  const [lines, reviews, issue] = await Promise.all([allPages(github, `${base}/pulls/${pr.number}/comments`), allPages(github, `${base}/pulls/${pr.number}/reviews`), allPages(github, `${base}/issues/${pr.number}/comments`)]);
  const comments = lines.map(
    (c): GitHubLineComment => ({
      id: Number(c.id),
      author: login(c.user),
      body: String(c.body ?? ""),
      at: String(c.created_at ?? ""),
      url: String(c.html_url ?? ""),
      path: String(c.path ?? ""),
      line: int(c.line),
      start_line: int(c.start_line),
      side: c.side === "LEFT" ? "LEFT" : "RIGHT",
      reply_to: int(c.in_reply_to_id),
    }),
  );
  const notes: GitHubNote[] = [
    // A review with no summary is just its line comments, shown on their lines; its verdict still counts.
    ...reviews
      .filter((r) => String(r.body ?? "").trim() !== "" || (r.state !== "COMMENTED" && r.state !== "PENDING"))
      .map((r): GitHubNote => ({ kind: "review", author: login(r.user), body: String(r.body ?? ""), at: String(r.submitted_at ?? ""), url: String(r.html_url ?? ""), state: String(r.state ?? "") })),
    ...issue.map((c): GitHubNote => ({ kind: "comment", author: login(c.user), body: String(c.body ?? ""), at: String(c.created_at ?? ""), url: String(c.html_url ?? ""), state: null })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  return { comments, notes };
}

/** Paths the latest brief cites, as written there (`site/src/feed.ts:12` gives `site/src/feed.ts`). */
function briefPaths(db: Db, ticketId: number): string[] {
  const b = ticketEvents(db, ticketId).filter((e) => e.kind === "brief").at(-1)?.data;
  if (b === undefined) return [];
  const text = [b.changed, b.risks, b.check, b.recommendation].map(String).join(" ");
  return [...text.matchAll(/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+|[A-Za-z0-9_@-]+\.[A-Za-z0-9]+/g)].map((m) => m[0].replace(/[:.,;)]+$/, ""));
}

function rank(f: ReviewFile): number {
  return f.collapsed ? 3 : f.important === "always" ? 0 : f.important === "brief" ? 1 : 2;
}

const openPrs = (db: Db, ticketId: number) => ticketPrs(db, ticketId).filter((p) => p.state === "open");

/** The diff of a ticket's open PRs, every repo in one view: all of it, or since the owner's last review. */
export async function ticketDiff(deps: ReviewDeps, ticketId: number, mode: "all" | "since" = "all"): Promise<TicketDiff> {
  const { db } = deps;
  const t = getTicket(db, ticketId);
  if (t === null) throw new ReviewError(`no ticket ${ticketId}`);
  let manifest: Manifest | null = null;
  try {
    manifest = loadManifest(deps.home, t.project);
  } catch {}
  const cited = briefPaths(db, ticketId);
  const viewed = new Map(db.query<{ repo: string; path: string; blob: string }, [number]>("SELECT repo, path, blob FROM diff_viewed WHERE ticket_id = ?").all(ticketId).map((v) => [`${v.repo} ${v.path}`, v.blob]));
  const marks = new Map(db.query<{ repo: string; sha: string; at: string }, [number]>("SELECT repo, sha, at FROM review_marks WHERE ticket_id = ?").all(ticketId).map((m) => [m.repo, m]));
  const repos: RepoDiff[] = [];
  const problems: string[] = [];
  for (const pr of openPrs(db, ticketId)) {
    try {
      const f = await fetchPr(deps, ticketId, pr, manifest);
      const mark = marks.get(pr.repo);
      const from = mode === "since" && mark !== undefined ? mark.sha : f.base;
      const dir = manifest?.repos.find((r) => r.name === pr.repo)?.dir ?? pr.repo.split("/")[1]!;
      const text = from === f.head ? "" : await git(f.dir, [...SAFE, "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", from, f.head]);
      const files = parseDiff(text).map((d): ReviewFile => {
        const always = manifest !== null && matchesAny(manifest.always_needs_you, d.path, dir).length > 0;
        const inBrief = cited.some((c) => c === d.path || c === `${dir}/${d.path}` || d.path.endsWith(`/${c}`));
        return { ...d, important: always ? "always" : inBrief ? "brief" : null, collapsed: isCollapsed(d.path), viewed: d.blob !== null && viewed.get(`${pr.repo} ${d.path}`) === d.blob };
      });
      files.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
      // GitHub's side of the review; the diff still shows if it can't be read.
      let github: RepoDiff["github"] = { comments: [], notes: [] };
      try {
        github = await discussion(deps.github, pr);
      } catch (e) {
        problems.push(`${pr.repo} #${pr.number}: couldn't read its comments on GitHub: ${(e as Error).message}`);
      }
      repos.push({ repo: pr.repo, dir, number: pr.number, url: pr.url, from, head: f.head, files, github });
    } catch (e) {
      problems.push(`${pr.repo} #${pr.number}: ${(e as Error).message}`);
    }
  }
  const at = [...marks.values()].map((m) => m.at).sort().at(-1) ?? null;
  return { mode, reviewed_at: at, repos, problems };
}

/** Record each open PR's head as reviewed now, so "since my last review" starts there. Keeps a ref so the commit stays. */
export async function markReviewed(deps: ReviewDeps, ticketId: number): Promise<void> {
  const t = getTicket(deps.db, ticketId);
  if (t === null) return;
  let manifest: Manifest | null = null;
  try {
    manifest = loadManifest(deps.home, t.project);
  } catch {}
  const at = (deps.now ?? (() => new Date()))().toISOString();
  for (const pr of openPrs(deps.db, ticketId)) {
    const f = await fetchPr(deps, ticketId, pr, manifest);
    await git(f.dir, ["update-ref", `refs/forge/t${ticketId}/reviewed`, f.head]);
    deps.db.run("INSERT INTO review_marks (ticket_id, repo, sha, at) VALUES (?, ?, ?, ?) ON CONFLICT (ticket_id, repo) DO UPDATE SET sha = excluded.sha, at = excluded.at", [ticketId, pr.repo, f.head, at]);
  }
}

/** Mark a file viewed at its current content, or clear the mark. */
export function setViewed(db: Db, ticketId: number, repo: string, path: string, blob: string | null, at: Date = new Date()): void {
  if (blob === null) {
    db.run("DELETE FROM diff_viewed WHERE ticket_id = ? AND repo = ? AND path = ?", [ticketId, repo, path]);
    return;
  }
  if (!/^[0-9a-f]{4,64}$/.test(blob)) throw new ReviewError("a viewed mark needs the file's blob id");
  db.run("INSERT INTO diff_viewed (ticket_id, repo, path, blob, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (ticket_id, repo, path) DO UPDATE SET blob = excluded.blob, at = excluded.at", [ticketId, repo, path, blob, at.toISOString()]);
}
