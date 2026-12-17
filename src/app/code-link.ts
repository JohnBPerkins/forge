/**
 * The code viewer's links (backlog Ticket 31). Every state of the viewer is a
 * hash URL, so a link to a line of code can be shared and opened again:
 *
 *   #/code/<project>/<repo>/<rev>/<path>?L=12-30&q=<search>
 *
 * The project, repo (`owner/name`) and rev are each one URL-encoded segment;
 * the path keeps its slashes and each of its parts is URL-encoded, so spaces,
 * `#`, `?` and unicode survive. A link can stop early: a project alone opens
 * its first repo, a repo alone its default branch, a rev alone the tree.
 * Pure functions only: the diff, problem and quiz links build on these.
 */

/** Lines of a file, 1-based and inclusive: [12, 30], or [12, 12] for one. */
export type LineRange = [number, number];

export interface CodeLink {
  project: string;
  repo?: string;
  rev?: string;
  /** A file, from the repo's root. */
  path?: string;
  lines?: LineRange;
  /** A search over every repo of the project. */
  q?: string;
}

const PREFIX = "#/code/";

/** `12` or `12-30` (either way round) as a range; null for anything else. */
export function parseLines(s: string | null | undefined): LineRange | null {
  const m = /^(\d{1,7})(?:-(\d{1,7}))?$/.exec(s ?? "");
  if (m === null) return null;
  const a = Number(m[1]);
  const b = m[2] === undefined ? a : Number(m[2]);
  if (a < 1 || b < 1) return null;
  return a <= b ? [a, b] : [b, a];
}

/** A range as `?L=` holds it: `12` for one line, `12-30` for more. */
export const formatLines = ([a, b]: LineRange) => (a === b ? String(a) : `${a}-${b}`);

const enc = encodeURIComponent;

/** The hash URL for a state of the code viewer. */
export function codeHref(l: CodeLink): string {
  let out = PREFIX + enc(l.project);
  if (l.repo !== undefined && l.repo !== "") {
    out += `/${enc(l.repo)}`;
    if (l.rev !== undefined && l.rev !== "") {
      out += `/${enc(l.rev)}`;
      if (l.path !== undefined && l.path !== "") out += `/${l.path.split("/").map(enc).join("/")}`;
    }
  }
  const query: string[] = [];
  if (l.lines !== undefined && l.path !== undefined && l.path !== "") query.push(`L=${formatLines(l.lines)}`);
  if (l.q !== undefined && l.q !== "") query.push(`q=${enc(l.q)}`);
  return query.length === 0 ? out : `${out}?${query.join("&")}`;
}

/** The viewer's state from a hash (with or without its `#`); null when it isn't a code link. */
export function parseCodeHash(hash: string): CodeLink | null {
  const h = hash.startsWith("#") ? hash : `#${hash}`;
  if (!h.startsWith(PREFIX)) return null;
  const rest = h.slice(PREFIX.length);
  const qAt = rest.indexOf("?");
  const parts = (qAt === -1 ? rest : rest.slice(0, qAt)).split("/");
  const query = new URLSearchParams(qAt === -1 ? "" : rest.slice(qAt + 1));
  let seg: string[];
  try {
    seg = parts.map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  const [project, repo, rev, ...path] = seg;
  if (project === undefined || project === "") return null;
  const out: CodeLink = { project };
  if (repo !== undefined && repo !== "") {
    out.repo = repo;
    if (rev !== undefined && rev !== "") {
      out.rev = rev;
      const p = path.join("/");
      if (p !== "") {
        out.path = p;
        const lines = parseLines(query.get("L"));
        if (lines !== null) out.lines = lines;
      }
    }
  }
  const q = query.get("q");
  if (q !== null && q !== "") out.q = q;
  return out;
}

// --- Links from the rest of the app (backlog Ticket 36) ---------------------

/**
 * What counts as a cited path, the rule briefs use (src/core/review.ts): a path
 * with a slash (`site/src/feed.ts`) or a file with an extension (`feed.ts`).
 */
export const CITE_PATH = /[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+|[A-Za-z0-9_@-]+\.[A-Za-z0-9]+/g;

/** Paths a text cites, as written there, without trailing punctuation (`site/src/feed.ts:12` gives `site/src/feed.ts`). */
export const citedPaths = (text: string): string[] => [...text.matchAll(CITE_PATH)].map((m) => m[0].replace(/[:.,;)]+$/, ""));

/** A `path:line` or `path:line-line` in a text. */
export interface Citation {
  /** As written, such as `site/src/feed.ts:12-30`. */
  text: string;
  path: string;
  lines: LineRange;
}

const CITE_LINES = new RegExp(`(${CITE_PATH.source}):(\\d{1,7})(?:-(\\d{1,7}))?(?!\\d)`, "g");

/** Every `path:line` and `path:line-line` a text cites, in order, each once. */
export function citations(text: string): Citation[] {
  const out: Citation[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(CITE_LINES)) {
    const path = m[1]!.replace(/[.,;)]+$/, "");
    const lines = parseLines(m[3] === undefined ? m[2]! : `${m[2]}-${m[3]}`);
    if (lines === null || path.startsWith("/") || path.split("/").includes("..")) continue;
    const key = `${path}:${formatLines(lines)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text: m[0], path, lines });
  }
  return out;
}

/**
 * Which of a project's repos (`owner/name`) a cited path is in. Run folders
 * hold each repo under its folder (the name's last part), so `site/src/a.ts`
 * is `src/a.ts` in `you/site`; a path with no repo folder is in the project's
 * only repo. Null when it can't be told.
 */
export function citedRepo(path: string, repos: readonly string[]): { repo: string; path: string } | null {
  const slash = path.indexOf("/");
  if (slash > 0) {
    const dir = path.slice(0, slash);
    const repo = repos.find((r) => r.split("/")[1] === dir);
    if (repo !== undefined && slash < path.length - 1) return { repo, path: path.slice(slash + 1) };
  }
  return repos.length === 1 ? { repo: repos[0]!, path } : null;
}

/**
 * The viewer link for a problem's citation: at the run's head for that repo
 * when Forge knows it, else the repo's default branch. Null when the repo or a
 * rev can't be told.
 */
export function citationLink(project: string, c: Citation, repos: readonly string[], heads: Record<string, string>, defaults: Record<string, string>): CodeLink | null {
  const at = citedRepo(c.path, repos);
  if (at === null) return null;
  const rev = heads[at.repo] ?? defaults[at.repo];
  if (rev === undefined || rev === "") return null;
  return { project, repo: at.repo, rev, path: at.path, lines: c.lines };
}

/** A diff line, as the diff viewer has it: `old` on the base side, `new` on the head side. */
export interface DiffLineAt {
  kind: "+" | "-" | " ";
  old: number | null;
  new: number | null;
}

/**
 * The viewer link for a line of a PR's diff: the RIGHT side opens the PR's
 * head, the LEFT side (a removed line) the base, at the file's path on that
 * side, with the lines of the surrounding hunk on that side highlighted.
 */
export function diffLineLink(a: { project: string; repo: string; base: string; head: string; path: string; oldPath: string | null; side: "LEFT" | "RIGHT"; line: number; hunk: readonly DiffLineAt[] }): CodeLink {
  const left = a.side === "LEFT";
  const nums = a.hunk.map((l) => (left ? (l.kind === "+" ? null : l.old) : l.kind === "-" ? null : l.new)).filter((n): n is number => n !== null);
  const lo = Math.min(a.line, ...nums);
  const hi = Math.max(a.line, ...nums);
  return { project: a.project, repo: a.repo, rev: left ? a.base : a.head, path: left ? (a.oldPath ?? a.path) : a.path, lines: [lo, hi] };
}

/** A line range a quiz question cites. */
export interface Cite {
  repo: string;
  path: string;
  lines?: LineRange;
  rev?: string;
}

/** The viewer link for a quiz question's citation: at its rev, else the repo's default branch. Null when neither is known. */
export function citeLink(project: string, c: Cite, defaults: Record<string, string>): CodeLink | null {
  const rev = c.rev ?? defaults[c.repo];
  if (rev === undefined || rev === "") return null;
  return { project, repo: c.repo, rev, path: c.path, ...(c.lines !== undefined && { lines: c.lines }) };
}
