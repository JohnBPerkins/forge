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

// --- Comments on lines -----------------------------------------------------

/** Where a comment sits: a removed line on the old side, anything else on the new. */
type Key = { side: "LEFT" | "RIGHT"; line: number };
const keyOf = (l: Line): Key => (l.kind === "-" ? { side: "LEFT", line: l.old! } : { side: "RIGHT", line: l.new! });

/** The lines picked for a new comment: one, or a range on one side. */
type Picked = { side: "LEFT" | "RIGHT"; start: number; end: number } | null;

/** The review's comments, kept by the screen that sends them. */
export interface Commenting {
  /** Your comments not sent yet, kept on the server. */
  comments: api.Draft[];
  add: (c: api.LineComment) => void;
  remove: (c: api.Draft) => void;
}

type GhComment = api.TicketDiff["repos"][number]["github"]["comments"][number];
type GhNote = api.TicketDiff["repos"][number]["github"]["notes"][number];

const when = (iso: string) => (iso === "" ? "" : new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }));

/** A comment from GitHub: who, when, what, and a link to it there. */
function GhItem({ author, at, body, url, extra }: { author: string; at: string; body: string; url: string; extra?: string }) {
  return (
    <div class="gh-comment">
      <div class="gh-head">
        <strong>{author}</strong>
        {extra !== undefined && <span class="badge">{extra}</span>}
        <span class="dim">{when(at)}</span>
        {url !== "" && (
          <a href={url} target="_blank" rel="noreferrer" class="dim">
            on GitHub
          </a>
        )}
      </div>
      <p class="pre">{body}</p>
    </div>
  );
}

/** A thread from GitHub: its first comment and the replies to it. */
function GhThread({ root, all }: { root: GhComment; all: GhComment[] }) {
  return (
    <div class="gh-thread">
      <GhItem author={root.author} at={root.at} body={root.body} url={root.url} />
      {all
        .filter((c) => c.reply_to === root.id)
        .map((c) => (
          <GhItem author={c.author} at={c.at} body={c.body} url={c.url} />
        ))}
    </div>
  );
}

const VERDICT: Record<string, string> = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", DISMISSED: "dismissed" };

/** What's been said on a PR on GitHub that isn't on a line shown here: review summaries, the conversation, and outdated comments. */
function OnGitHub({ notes, loose, label }: { notes: GhNote[]; loose: GhComment[]; label: string }) {
  if (notes.length === 0 && loose.length === 0) return null;
  return (
    <section class="block gh-block">
      <h3>On GitHub{label}</h3>
      {notes.map((n) => (
        <GhItem author={n.author} at={n.at} body={n.body} url={n.url} {...(n.state !== null && VERDICT[n.state] !== undefined && { extra: VERDICT[n.state] })} />
      ))}
      {loose
        .filter((c) => c.reply_to === null)
        .map((c) => (
          <div>
            <span class="dim">
              {c.path}
              {c.line === null ? " · outdated" : `, line ${c.line}`}
            </span>
            <GhThread root={c} all={loose} />
          </div>
        ))}
    </section>
  );
}

/** What each table row needs to take part in commenting. */
interface Rows {
  picked: Picked;
  pick: (k: Key, extend: boolean) => void;
  /** The rows to draw under a line: its comments, and the box for a new one. */
  after: (k: Key, cols: number) => ComponentChildren;
}

const inPick = (p: Picked, k: Key | null) => p !== null && k !== null && p.side === k.side && k.line >= p.start && k.line <= p.end;

/**
 * A line number you can comment from, by mouse or keyboard: one Tab stop per
 * file (its first line), arrow keys move between lines, Enter picks one and
 * Shift-Enter (or shift-click) extends it into a range.
 */
function LineButton({ k, n, rows, first }: { k: Key; n: number | null; rows: Rows; first: boolean }) {
  return (
    <button
      type="button"
      class="ln-btn"
      tabIndex={first ? 0 : -1}
      aria-label={`Comment on ${k.side === "LEFT" ? "old " : ""}line ${k.line}`}
      onClick={(e) => rows.pick(k, e.shiftKey)}
      onKeyDown={(e) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        const table = e.currentTarget.closest("table");
        const all = table === null ? [] : Array.from(table.querySelectorAll<HTMLButtonElement>(".ln-btn"));
        all[all.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
        e.preventDefault();
      }}
    >
      {num(n)}
    </button>
  );
}

function Composer({ at, add, cancel }: { at: string; add: (body: string) => void; cancel: () => void }) {
  const [text, setText] = useState("");
  const submit = () => text.trim() !== "" && add(text.trim());
  return (
    <div class="comment-box">
      <div class="dim">Comment on {at}</div>
      <textarea
        rows={3}
        ref={(el) => el?.focus()}
        value={text}
        placeholder="What should change here? ⌘⏎ to add"
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
          if (e.key === "Escape") cancel();
        }}
      />
      <div class="comment-actions">
        <button type="button" class="btn primary" disabled={text.trim() === ""} onClick={submit}>
          Add comment
        </button>
        <button type="button" class="btn" onClick={cancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function Unified({ f, rows }: { f: File; rows: Rows }) {
  const lang = langOf(f.path);
  return (
    <table class="diff">
      <colgroup>
        <col class="ln-col" />
        <col class="ln-col" />
        <col />
      </colgroup>
      {f.hunks.map((h, hi) => {
        const p = pairs(h.lines);
        return (
          <tbody>
            <tr class="hunk">
              <td colSpan={3}>{h.header}</td>
            </tr>
            {h.lines.map((l, li) => {
              const k = keyOf(l);
              const first = hi === 0 && li === 0;
              return (
                <>
                  <tr class={`${l.kind === "+" ? "add" : l.kind === "-" ? "del" : ""}${inPick(rows.picked, k) ? " picked" : ""}`}>
                    <td class="ln">{k.side === "LEFT" ? <LineButton k={k} n={l.old} rows={rows} first={first} /> : num(l.old)}</td>
                    <td class="ln">{k.side === "RIGHT" ? <LineButton k={k} n={l.new} rows={rows} first={first} /> : num(l.new)}</td>
                    <td class="code">
                      <span class="sign">{l.kind}</span>
                      <Code line={l} other={p.get(l)} lang={lang} />
                    </td>
                  </tr>
                  {rows.after(k, 3)}
                </>
              );
            })}
          </tbody>
        );
      })}
    </table>
  );
}

function Split({ f, rows: cm }: { f: File; rows: Rows }) {
  const lang = langOf(f.path);
  return (
    <table class="diff split">
      <colgroup>
        <col class="ln-col" />
        <col />
        <col class="ln-col" />
        <col />
      </colgroup>
      {f.hunks.map((h, hi) => {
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
        // The file's one Tab stop: the first line number drawn.
        let firstDone = hi > 0;
        const side = (l: Line | null, n: number | null) => {
          if (l === null) {
            return (
              <>
                <td class="ln" />
                <td class="code empty" />
              </>
            );
          }
          const first = !firstDone;
          firstDone = true;
          return (
            <>
              <td class="ln">
                <LineButton k={keyOf(l)} n={n} rows={cm} first={first} />
              </td>
              <td class={`code ${l.kind === "+" ? "add" : l.kind === "-" ? "del" : ""}${inPick(cm.picked, keyOf(l)) ? " picked" : ""}`}>
                <Code line={l} other={p.get(l)} lang={lang} />
              </td>
            </>
          );
        };
        return (
          <tbody>
            <tr class="hunk">
              <td colSpan={4}>{h.header}</td>
            </tr>
            {rows.map(([a, b]) => {
              const ka = a === null ? null : keyOf(a);
              const kb = b === null ? null : keyOf(b);
              // A context line is one key on both sides: draw what's under it once.
              const same = ka !== null && kb !== null && ka.side === kb.side && ka.line === kb.line;
              return (
                <>
                  <tr>
                    {side(a, a?.old ?? null)}
                    {side(b, b?.new ?? null)}
                  </tr>
                  {ka !== null && cm.after(ka, 4)}
                  {kb !== null && !same && cm.after(kb, 4)}
                </>
              );
            })}
          </tbody>
        );
      })}
    </table>
  );
}

function FileView(p: { ticket: number; repo: string; label: string; f: File; split: boolean; reload: () => void; cm: Commenting | undefined; current: boolean; gh: GhComment[] }) {
  const { f } = p;
  // Folded to begin with: lockfiles and generated files, and files already viewed.
  const [open, setOpen] = useState(!f.collapsed && !f.viewed);
  const [picked, setPicked] = useState<Picked>(null);
  const viewed = (on: boolean) =>
    void api.setViewed(p.ticket, p.repo, f.path, on ? f.blob : null).then(() => {
      if (on) setOpen(false);
      p.reload();
    });
  const mine = (p.cm?.comments ?? []).filter((c) => c.repo === p.repo && c.path === f.path);
  const rows: Rows = {
    picked,
    pick: (k, extend) => {
      if (p.cm === undefined) return;
      // Shift-click extends a pick on the same side into a range.
      if (extend && picked !== null && picked.side === k.side) setPicked({ side: k.side, start: Math.min(picked.start, k.line), end: Math.max(picked.end, k.line) });
      else setPicked({ side: k.side, start: k.line, end: k.line });
    },
    after: (k, cols) => {
      const here = mine.filter((c) => c.side === k.side && c.line === k.line);
      const threads = p.gh.filter((c) => c.reply_to === null && c.side === k.side && c.line === k.line);
      const box = picked !== null && picked.side === k.side && picked.end === k.line;
      if (here.length === 0 && threads.length === 0 && !box) return null;
      const where = (s: number, e: number) => `${s === e ? `line ${e}` : `lines ${s}–${e}`}${k.side === "LEFT" ? " (old)" : ""}`;
      return (
        <tr class="comment-row">
          <td colSpan={cols}>
            {threads.map((c) => (
              <GhThread root={c} all={p.gh} />
            ))}
            {here.map((c) => (
              <div class="comment">
                <span class="badge">Not sent</span>
                <span class="dim">{where(c.start_line ?? c.line, c.line)}</span>
                <p class="pre">{c.body}</p>
                <button type="button" class="link-button" onClick={() => p.cm!.remove(c)}>
                  Remove
                </button>
              </div>
            ))}
            {box && (
              <Composer
                at={where(picked.start, picked.end)}
                cancel={() => setPicked(null)}
                add={(body) => {
                  p.cm!.add({ repo: p.repo, path: f.path, line: picked.end, ...(picked.start < picked.end && { start_line: picked.start }), side: picked.side, body });
                  setPicked(null);
                }}
              />
            )}
          </td>
        </tr>
      );
    },
  };
  return (
    <section class={`diff-file${f.viewed ? " viewed" : ""}${p.current ? " current" : ""}`} data-file={`${p.repo} ${f.path}`}>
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
        {p.gh.length > 0 && <span class="badge">{p.gh.length === 1 ? "1 on GitHub" : `${p.gh.length} on GitHub`}</span>}
        {mine.length > 0 && <span class="badge">{mine.length} not sent</span>}
        <span class="dim diff-count">
          {f.status === "added" ? "new · " : f.status === "deleted" ? "deleted · " : ""}+{f.additions} −{f.deletions}
        </span>
        {f.blob !== null && (
          <label class="hint">
            <input type="checkbox" checked={f.viewed} onChange={(e) => viewed((e.target as HTMLInputElement).checked)} /> Viewed
          </label>
        )}
      </header>
      {open && (f.binary ? <p class="dim diff-note">A binary file.</p> : f.large ? <p class="dim diff-note">Too large to show here; open it on GitHub.</p> : p.split ? <Split f={f} rows={rows} /> : <Unified f={f} rows={rows} />)}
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

/**
 * GitHub comments with no line shown here: outdated ones, ones on files or
 * lines this view leaves out (since your last review, say), and replies to
 * those. They're listed under "On GitHub" instead.
 */
function looseComments(r: Diff["repos"][number]): GhComment[] {
  const shown = new Set<string>();
  for (const f of r.files) for (const h of f.hunks) for (const l of h.lines) shown.add(`${f.path} ${l.kind === "-" ? "LEFT" : "RIGHT"} ${l.kind === "-" ? l.old : l.new}`);
  const loose = new Set(r.github.comments.filter((c) => c.reply_to === null && (c.line === null || !shown.has(`${c.path} ${c.side} ${c.line}`))).map((c) => c.id));
  return r.github.comments.filter((c) => loose.has(c.id) || (c.reply_to !== null && loose.has(c.reply_to)));
}

const typing = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null;
  return t !== null && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
};

/**
 * Every file a ticket's PRs change, in order of importance, across its repos.
 * On a phone, one file at a time. Keys on the Mac: j and k move between
 * files, v marks the current one viewed. `onHeads` hears each PR's head, so a
 * review is for what was shown.
 */
export function DiffView({ ticket, phone, cm, onHeads }: { ticket: number; phone: boolean; cm?: Commenting; onHeads?: (heads: Record<string, string>) => void }) {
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
        onHeads?.(Object.fromEntries(x.repos.map((r) => [r.repo, r.head])));
      },
      (e: unknown) => setError((e as Error).message),
    );
  };
  useEffect(load, [ticket, mode]);
  const files = useMemo(() => (d === null ? [] : d.repos.flatMap((r) => r.files.map((f) => ({ r, f })))), [d]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e) || e.metaKey || e.ctrlKey || e.altKey || files.length === 0) return;
      const go = (i: number) => {
        const n = Math.max(0, Math.min(files.length - 1, i));
        setAt(n);
        const x = files[n]!;
        document.querySelector(`[data-file="${CSS.escape(`${x.r.repo} ${x.f.path}`)}"]`)?.scrollIntoView({ block: "start" });
      };
      if (e.key === "j") go(at + 1);
      else if (e.key === "k") go(at - 1);
      else if (e.key === "v") {
        const x = files[Math.min(at, files.length - 1)]!;
        if (x.f.blob !== null) void api.setViewed(ticket, x.r.repo, x.f.path, x.f.viewed ? null : x.f.blob).then(load);
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [files, at, ticket]);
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
      {d.repos.map((r) => (
        <OnGitHub notes={r.github.notes} loose={looseComments(r)} label={many ? ` (${r.dir} #${r.number})` : ""} />
      ))}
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
        <FileView key={`${r.repo} ${f.path} ${f.blob}`} ticket={ticket} repo={r.repo} label={many ? `${r.dir}/` : ""} f={f} split={split && !phone} reload={load} cm={cm} current={!phone && files[at]?.f === f} gh={r.github.comments.filter((c) => c.path === f.path)} />
      ))}
      {!phone && files.length > 1 && <p class="hint">j and k move between files; v marks one viewed. Click a line number to comment.</p>}
    </section>
  );
}
