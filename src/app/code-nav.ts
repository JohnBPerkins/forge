/**
 * Go to definition and find references in the code viewer (backlog Ticket
 * 34): the pure parts, tested in test/app/code-nav.test.ts. Navigation comes
 * from the tree-sitter index (Ticket 33), which finds symbols by name, not by
 * type, so every list here is a best guess, ranked by the server.
 */
import type { CodeLink } from "./code-link";

/** A run of identifier characters in a line: [start, end) in UTF-16 units, as JS strings count. */
export interface Ident {
  name: string;
  start: number;
  end: number;
}

const WORD = /[\p{L}\p{N}_$]/u;
const FIRST = /[\p{L}_$]/u;

/**
 * The identifier at a 0-based column of a line: the one the column falls in,
 * or the one that ends just before it (a caret placed after a name). Null on
 * a space, an operator or a number.
 */
export function identAt(text: string, col: number): Ident | null {
  if (col < 0 || col > text.length) return null;
  let at = col;
  if (!(at < text.length && WORD.test(text[at]!))) {
    if (at > 0 && WORD.test(text[at - 1]!)) at -= 1;
    else return null;
  }
  let start = at;
  while (start > 0 && WORD.test(text[start - 1]!)) start -= 1;
  let end = at + 1;
  while (end < text.length && WORD.test(text[end]!)) end += 1;
  // A number, or digits ahead of a name, isn't a name.
  while (start < end && !FIRST.test(text[start]!)) start += 1;
  if (start >= end || start > at) return null;
  return { name: text.slice(start, end), start, end };
}

/** A symbol from the index: 1-based line and column of its name. */
export interface NavSymbol {
  name: string;
  kind: string;
  role: "def" | "ref";
  line: number;
  col: number;
  endLine: number;
  scope: string | null;
}

/**
 * Where a line's symbols sit in its text, sorted and without overlaps. The
 * index counts columns as the parser does, which isn't always JS's count
 * (a line with non-ASCII text before the name), so a column that doesn't land
 * on the name falls back to the nearest whole-word match of it.
 */
export function symbolSpans(text: string, syms: { name: string; col: number; role?: "def" | "ref" }[]): (Ident & { role: "def" | "ref" })[] {
  const out: (Ident & { role: "def" | "ref" })[] = [];
  for (const s of syms) {
    let start = s.col - 1;
    if (text.slice(start, start + s.name.length) !== s.name) {
      let best = -1;
      for (let i = text.indexOf(s.name); i !== -1; i = text.indexOf(s.name, i + 1)) {
        const whole = identAt(text, i)?.start === i && identAt(text, i)?.end === i + s.name.length;
        if (whole && (best === -1 || Math.abs(i - start) < Math.abs(best - start))) best = i;
      }
      if (best === -1) continue;
      start = best;
    }
    out.push({ name: s.name, start, end: start + s.name.length, role: s.role ?? "ref" });
  }
  out.sort((a, b) => a.start - b.start);
  return out.filter((s, i) => i === 0 || s.start >= out[i - 1]!.end);
}

/** A highlighted piece of a line, maybe inside a symbol (its index in the spans). */
export interface Piece {
  cls: string | null;
  text: string;
  sym: number | null;
}

/** Cut highlighted tokens at the symbols' edges, so each symbol can be wrapped in its own element. */
export function splitTokens(toks: { cls: string | null; text: string }[], spans: Ident[]): Piece[] {
  const cuts = [...new Set(spans.flatMap((s) => [s.start, s.end]))].sort((a, b) => a - b);
  const symAt = (i: number) => {
    const k = spans.findIndex((s) => i >= s.start && i < s.end);
    return k === -1 ? null : k;
  };
  const out: Piece[] = [];
  let pos = 0;
  for (const t of toks) {
    let from = 0;
    for (const c of cuts) {
      if (c <= pos + from || c >= pos + t.text.length) continue;
      out.push({ cls: t.cls, text: t.text.slice(from, c - pos), sym: symAt(pos + from) });
      from = c - pos;
    }
    if (from < t.text.length) out.push({ cls: t.cls, text: t.text.slice(from), sym: symAt(pos + from) });
    pos += t.text.length;
  }
  return out;
}

/** A definition the server found, best first. */
export interface NavDefinition extends NavSymbol {
  repo: string;
  sha: string;
  path: string;
  lang: string;
  tier: "file" | "imports" | "repo" | "project";
}

const TIERS: Record<NavDefinition["tier"], string> = {
  file: "this file",
  imports: "imported",
  repo: "this repo",
  project: "another repo",
};

export interface Candidate {
  key: string;
  repo: string;
  path: string;
  line: number;
  /** `repo · path:line`, what the picker shows. */
  label: string;
  /** Why it ranks where it does, and what it sits in: `this repo · method of Store`. */
  detail: string;
  link: CodeLink;
}

/**
 * The picker's rows, in the server's ranked order. A candidate in the repo
 * on screen opens at the rev on screen; one in another repo at that repo's
 * default branch when known, else at the commit it was found in.
 */
export function candidates(defs: NavDefinition[], here: { project: string; repo: string; rev: string }, defaults: Record<string, string> = {}): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const d of defs) {
    const key = `${d.repo}\0${d.path}\0${d.line}\0${d.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rev = d.repo === here.repo ? here.rev : (defaults[d.repo] ?? d.sha);
    const what = d.scope === null ? d.kind : `${d.kind} of ${d.scope}`;
    out.push({
      key,
      repo: d.repo,
      path: d.path,
      line: d.line,
      label: `${d.repo} · ${d.path}:${d.line}`,
      detail: `${TIERS[d.tier]} · ${what}`,
      link: { project: here.project, repo: d.repo, rev, path: d.path, lines: [d.line, d.line] },
    });
  }
  return out;
}

/** Navigation history: where Alt-Left and Alt-Right step. Entries are hash links. */
export interface NavHistory {
  entries: string[];
  /** The entry we're at; -1 when empty. */
  at: number;
}

export const MAX_HISTORY = 100;
export const emptyHistory = (): NavHistory => ({ entries: [], at: -1 });

/**
 * A jump from `from` to `to`: `from` is kept if we weren't already at it (the
 * owner may have scrolled or clicked elsewhere since), anything ahead is
 * dropped, as a browser does, and the oldest entries fall off past the cap.
 */
export function visit(h: NavHistory, from: string, to: string): NavHistory {
  let entries = h.entries.slice(0, h.at + 1);
  if (entries.at(-1) !== from) entries.push(from);
  if (entries.at(-1) !== to) entries.push(to);
  entries = entries.slice(-MAX_HISTORY);
  return { entries, at: entries.length - 1 };
}

/** One step back (-1) or forward (+1): the new history and the link to open, or null at either end. */
export function step(h: NavHistory, by: -1 | 1): { history: NavHistory; href: string } | null {
  const at = h.at + by;
  if (at < 0 || at >= h.entries.length) return null;
  return { history: { ...h, at }, href: h.entries[at]! };
}

/** How long to wait before asking again while a commit indexes: gently longer each time, up to 10 s. */
export const pollDelay = (attempt: number) => Math.min(10_000, Math.round(1_000 * 1.5 ** Math.max(0, attempt)));
