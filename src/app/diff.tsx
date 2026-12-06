/**
 * The diff viewer (Phase 4 task 6): a ticket's PRs as one diff, every repo in
 * one view, drawn by Forge itself.
 *
 * Forge's own renderer, not Shiki and a diff library: Shiki needs grammars and
 * a WASM engine, megabytes against an app bundle kept under 150 KB, and a few
 * rules per language are enough to review by. Highlighting marks keywords,
 * strings, comments and numbers; word-level changes come from a longest
 * common subsequence over the words of each changed pair of lines.
 */
import { useEffect, useMemo, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import * as api from "./api";

type Diff = api.TicketDiff;
type File = Diff["repos"][number]["files"][number];
type Line = File["hunks"][number]["lines"][number];

// --- Highlighting -------------------------------------------------------

const KEYWORDS: Record<string, string> = {
  js: "async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield type interface enum implements private public readonly as",
  py: "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self",
  go: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false",
  rs: "as async await break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
  sh: "if then else elif fi for while do done case esac in function return local export set unset echo exit",
  sql: "select from where and or not insert into values update set delete create table index alter drop join left right inner outer on group by order limit as null primary key references",
};
const LANG: Record<string, keyof typeof KEYWORDS | "json" | "yaml" | "css" | "md" | null> = {
  ts: "js", tsx: "js", js: "js", jsx: "js", mjs: "js", cjs: "js", java: "js", kt: "js", c: "js", h: "js", cpp: "js", cs: "js", swift: "js",
  py: "py", go: "go", rs: "rs", sh: "sh", bash: "sh", zsh: "sh", sql: "sql", json: "json", yaml: "yaml", yml: "yaml", toml: "yaml", css: "css", md: "md",
};
const langOf = (path: string) => LANG[path.split(".").at(-1)?.toLowerCase() ?? ""] ?? null;
const hashComments = new Set(["py", "sh", "yaml"]);

type Tok = { cls: string | null; text: string };

/** Split one line into highlighted tokens. Each line on its own: a comment that spans lines shows plain after its first. */
function highlight(text: string, lang: ReturnType<typeof langOf>): Tok[] {
  if (lang === null || lang === "md" || text.length > 2000) return [{ cls: null, text }];
  const words = new Set((KEYWORDS[lang as string] ?? "").split(" "));
  const comment = hashComments.has(lang as string) ? "#[^\\n]*" : lang === "sql" ? "--[^\\n]*" : lang === "json" ? "(?!)" : "\\/\\/[^\\n]*|\\/\\*.*?(?:\\*\\/|$)";
  const re = new RegExp(`(${comment})|("(?:\\\\.|[^"\\\\])*"?|'(?:\\\\.|[^'\\\\])*'?|\`(?:\\\\.|[^\`\\\\])*\`?)|(\\b\\d[\\d_.xXa-fA-F]*\\b)|([A-Za-z_$][\\w$]*)`, "g");
  const out: Tok[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push({ cls: null, text: text.slice(last, m.index) });
    const cls = m[1] !== undefined ? "hl-com" : m[2] !== undefined ? "hl-str" : m[3] !== undefined ? "hl-num" : words.has(m[4]!) ? "hl-kw" : null;
    out.push({ cls, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ cls: null, text: text.slice(last) });
  return out;
}

// --- Word-level changes -------------------------------------------------

const words = (s: string) => s.match(/\w+|\s+|[^\w\s]/g) ?? [];

/** For a removed line and the added line it became: which characters changed on each side, as [start, end) ranges. */
export function wordChanges(a: string, b: string): { old: [number, number][]; new: [number, number][] } | null {
  const x = words(a);
  const y = words(b);
  if (x.length * y.length > 90_000) return null;
  // Longest common subsequence over words.
  const dp = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) dp[i]![j] = x[i] === y[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const keepX = new Set<number>();
  const keepY = new Set<number>();
  for (let i = 0, j = 0; i < x.length && j < y.length; ) {
    if (x[i] === y[j]) {
      keepX.add(i++);
      keepY.add(j++);
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  const ranges = (ws: string[], keep: Set<number>) => {
    const out: [number, number][] = [];
    let at = 0;
    // Where a mark could carry on from: the end of the last changed word, past any whitespace after it.
    let reach = -1;
    ws.forEach((w, i) => {
      if (w.trim() === "") {
        if (reach === at) reach = at + w.length;
      } else if (!keep.has(i)) {
        const prev = out.at(-1);
        if (prev !== undefined && reach === at) prev[1] = at + w.length;
        else out.push([at, at + w.length]);
        reach = at + w.length;
      }
      at += w.length;
    });
    return out;
  };
  return { old: ranges(x, keepX), new: ranges(y, keepY) };
}

/** Pair each run of removed lines with the added lines after it, for word changes. */
function pairs(lines: Line[]): Map<Line, Line> {
  const out = new Map<Line, Line>();
  for (let i = 0; i < lines.length; ) {
    if (lines[i]!.kind !== "-") {
      i++;
      continue;
    }
    const del: Line[] = [];
    while (lines[i]?.kind === "-") del.push(lines[i++]!);
    const add: Line[] = [];
    while (lines[i]?.kind === "+") add.push(lines[i++]!);
    del.forEach((d, k) => {
      const a = add[k];
      if (a !== undefined) {
        out.set(d, a);
        out.set(a, d);
      }
    });
  }
  return out;
}

/** A line's code: highlighted, with changed words marked. */
function Code({ line, other, lang }: { line: Line; other: Line | undefined; lang: ReturnType<typeof langOf> }) {
  const marks = other === undefined ? null : line.kind === "-" ? wordChanges(line.text, other.text)?.old : wordChanges(other.text, line.text)?.new;
  const toks = highlight(line.text, lang);
  if (marks === null || marks === undefined || marks.length === 0) return <>{toks.map((t) => (t.cls === null ? t.text : <span class={t.cls}>{t.text}</span>))}</>;
  // Cut tokens at mark boundaries so a changed word can sit inside a highlighted token.
  const out: ComponentChildren[] = [];
  let at = 0;
  for (const t of toks) {
    let i = 0;
    while (i < t.text.length) {
      const pos = at + i;
      const m = marks.find(([s, e]) => pos >= s && pos < e);
      const next = m !== undefined ? m[1] : Math.min(...marks.map(([s]) => s).filter((s) => s > pos), at + t.text.length);
      const end = Math.min(next, at + t.text.length) - at;
      const piece = t.text.slice(i, end);
      const inner = t.cls === null ? piece : <span class={t.cls}>{piece}</span>;
      out.push(m !== undefined ? <mark class={line.kind === "-" ? "wd-del" : "wd-add"}>{inner}</mark> : inner);
      i = end;
    }
    at += t.text.length;
  }
  return <>{out}</>;
}

// --- Files ---------------------------------------------------------------

const num = (n: number | null) => (n === null ? "" : String(n));

function Unified({ f }: { f: File }) {
  const lang = langOf(f.path);
  return (
    <table class="diff">
      <colgroup>
        <col class="ln-col" />
        <col class="ln-col" />
        <col />
      </colgroup>
      {f.hunks.map((h) => {
        const p = pairs(h.lines);
        return (
          <tbody>
            <tr class="hunk">
              <td colSpan={3}>{h.header}</td>
            </tr>
            {h.lines.map((l) => (
              <tr class={l.kind === "+" ? "add" : l.kind === "-" ? "del" : ""}>
                <td class="ln">{num(l.old)}</td>
                <td class="ln">{num(l.new)}</td>
                <td class="code">
                  <span class="sign">{l.kind}</span>
                  <Code line={l} other={p.get(l)} lang={lang} />
                </td>
              </tr>
            ))}
          </tbody>
        );
      })}
    </table>
  );
}

function Split({ f }: { f: File }) {
  const lang = langOf(f.path);
  return (
    <table class="diff split">
      <colgroup>
        <col class="ln-col" />
        <col />
        <col class="ln-col" />
        <col />
      </colgroup>
      {f.hunks.map((h) => {
        const p = pairs(h.lines);
        // Rows: context on both sides; a run of removed and added lines side by side.
        const rows: [Line | null, Line | null][] = [];
        for (let i = 0; i < h.lines.length; ) {
          const l = h.lines[i]!;
          if (l.kind === " ") {
            rows.push([l, l]);
            i++;
            continue;
          }
          const del: Line[] = [];
          while (h.lines[i]?.kind === "-") del.push(h.lines[i++]!);
          const add: Line[] = [];
          while (h.lines[i]?.kind === "+") add.push(h.lines[i++]!);
          for (let k = 0; k < Math.max(del.length, add.length); k++) rows.push([del[k] ?? null, add[k] ?? null]);
        }
        const side = (l: Line | null, n: number | null) =>
          l === null ? (
            <>
              <td class="ln" />
              <td class="code empty" />
            </>
          ) : (
            <>
              <td class="ln">{num(n)}</td>
              <td class={`code ${l.kind === "+" ? "add" : l.kind === "-" ? "del" : ""}`}>
                <Code line={l} other={p.get(l)} lang={lang} />
              </td>
            </>
          );
        return (
          <tbody>
            <tr class="hunk">
              <td colSpan={4}>{h.header}</td>
            </tr>
            {rows.map(([a, b]) => (
              <tr>
                {side(a, a?.old ?? null)}
                {side(b, b?.new ?? null)}
              </tr>
            ))}
          </tbody>
        );
      })}
    </table>
  );
}

function FileView(p: { ticket: number; repo: string; label: string; f: File; split: boolean; reload: () => void }) {
  const { f } = p;
  // Folded to begin with: lockfiles and generated files, and files already viewed.
  const [open, setOpen] = useState(!f.collapsed && !f.viewed);
  const viewed = (on: boolean) =>
    void api.setViewed(p.ticket, p.repo, f.path, on ? f.blob : null).then(() => {
      if (on) setOpen(false);
      p.reload();
    });
  return (
    <section class={`diff-file${f.viewed ? " viewed" : ""}`}>
      <header class="diff-file-head">
        <button type="button" class="link-button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "▾" : "▸"}
        </button>
        <span class="diff-path">
          {f.oldPath !== null ? `${p.label}${f.oldPath} → ` : ""}
          {p.label}
          {f.path}
        </span>
        {f.important === "always" && <span class="badge">always needs you</span>}
        {f.important === "brief" && <span class="badge">in the brief</span>}
        {f.collapsed && <span class="dim">generated or lockfile</span>}
        <span class="dim diff-count">
          {f.status === "added" ? "new · " : f.status === "deleted" ? "deleted · " : ""}+{f.additions} −{f.deletions}
        </span>
        {f.blob !== null && (
          <label class="hint">
            <input type="checkbox" checked={f.viewed} onChange={(e) => viewed((e.target as HTMLInputElement).checked)} /> Viewed
          </label>
        )}
      </header>
      {open && (f.binary ? <p class="dim diff-note">A binary file.</p> : f.large ? <p class="dim diff-note">Too large to show here; open it on GitHub.</p> : p.split ? <Split f={f} /> : <Unified f={f} />)}
    </section>
  );
}

const SPLIT_KEY = "forge.diff.split";
const readSplit = () => {
  try {
    return localStorage.getItem(SPLIT_KEY) === "1";
  } catch {
    return false;
  }
};

/** Every file a ticket's PRs change, in order of importance, across its repos. On a phone, one file at a time. */
export function DiffView({ ticket, phone }: { ticket: number; phone: boolean }) {
  const [mode, setMode] = useState<"all" | "since">("all");
  const [d, setD] = useState<Diff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [split, setSplit] = useState(readSplit);
  const [at, setAt] = useState(0);
  const load = () => {
    api.diff(ticket, mode).then(
      (x) => {
        setD(x);
        setError(null);
      },
      (e: unknown) => setError((e as Error).message),
    );
  };
  useEffect(load, [ticket, mode]);
  const files = useMemo(() => (d === null ? [] : d.repos.flatMap((r) => r.files.map((f) => ({ r, f })))), [d]);
  if (error !== null) return <p class="error">{error}</p>;
  if (d === null) return <p class="dim">Loading the changes…</p>;
  const many = d.repos.length > 1;
  const viewedCount = files.filter((x) => x.f.viewed).length;
  const toggleSplit = () => {
    setSplit(!split);
    try {
      localStorage.setItem(SPLIT_KEY, split ? "0" : "1");
    } catch {}
  };
  const shown = phone ? files.slice(Math.min(at, files.length - 1), Math.min(at, files.length - 1) + 1) : files;
  return (
    <section class="diff-view" aria-label="Changes">
      <div class="diff-bar">
        <strong>
          {files.length} {files.length === 1 ? "file" : "files"}
        </strong>
        <span class="dim">{viewedCount > 0 ? `${viewedCount} viewed` : ""}</span>
        <span class="diff-modes">
          <button type="button" class={mode === "all" ? "btn on" : "btn"} onClick={() => setMode("all")}>
            All changes
          </button>
          <button type="button" class={mode === "since" ? "btn on" : "btn"} disabled={d.reviewed_at === null} title={d.reviewed_at === null ? "You haven't reviewed it in Forge yet" : `Only what changed since ${new Date(d.reviewed_at).toLocaleString()}`} onClick={() => setMode("since")}>
            Since your last review
          </button>
          {!phone && (
            <button type="button" class="btn" onClick={toggleSplit}>
              {split ? "Unified" : "Side by side"}
            </button>
          )}
        </span>
      </div>
      {d.problems.length > 0 && <p class="error">{d.problems.join("; ")}</p>}
      {files.length === 0 && <p class="dim">{mode === "since" ? "Nothing changed since your last review." : "No changes."}</p>}
      {phone && files.length > 1 && (
        <div class="diff-pager">
          <button type="button" class="btn" disabled={at <= 0} onClick={() => setAt(at - 1)}>
            ‹
          </button>
          <select aria-label="File" value={at} onChange={(e) => setAt(Number((e.target as HTMLSelectElement).value))}>
            {files.map((x, i) => (
              <option value={i}>
                {x.f.viewed ? "✓ " : ""}
                {x.f.path}
              </option>
            ))}
          </select>
          <button type="button" class="btn" disabled={at >= files.length - 1} onClick={() => setAt(at + 1)}>
            ›
          </button>
        </div>
      )}
      {shown.map(({ r, f }) => (
        <FileView key={`${r.repo} ${f.path} ${f.blob}`} ticket={ticket} repo={r.repo} label={many ? `${r.dir}/` : ""} f={f} split={split && !phone} reload={load} />
      ))}
    </section>
  );
}
