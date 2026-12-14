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
