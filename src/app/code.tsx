/**
 * The code viewer (backlog Ticket 31): any repo of a project at any branch,
 * tag or commit, a directory tree loaded a folder at a time, a file with line
 * numbers, and a search over every repo. Its state lives in the hash URL
 * (src/app/code-link.ts), so every view of it is a link to share.
 *
 * Long files are windowed: only the rows on screen, plus a margin, are drawn,
 * so a 20,000-line file scrolls as smoothly as a short one. Rows are one fixed
 * height (no wrapping) to make that a division.
 *
 * Navigation (Ticket 34): Cmd/Ctrl-click or F12 goes to a definition,
 * Shift-F12 or the context menu finds references, Alt-Left/Right step through
 * the jumps. The pure parts are in src/app/code-nav.ts.
 *
 * Blame (Ticket 35): a gutter of commits, grouped, each opening a card that
 * says why the lines are here: the ticket, run, spec and brief Forge made them
 * for. The pure parts are in src/app/code-blame.ts.
 */
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import * as api from "./api";
import { codeHref, parseCodeHash, type CodeLink, type LineRange } from "./code-link";
import { blameLabel, groupAt, groupBlame, type BlameGroup } from "./code-blame";
import { candidates, emptyHistory, identAt, pollDelay, splitTokens, step, symbolSpans, visit, type NavSymbol } from "./code-nav";
import { DiffView, typing } from "./diff";
import { highlight, langOf, type Lang } from "./highlight";

/** A row's height in pixels; app.css sets the same line height. */
export const ROW = 18;
/** Rows drawn above and below the screen, so a fast scroll doesn't show blanks. */
export const MARGIN = 60;

/** Which rows [start, end) to draw for a scroll position. */
export function windowRows(scrollTop: number, height: number, total: number, row = ROW, margin = MARGIN): { start: number; end: number } {
  const top = Math.max(0, scrollTop);
  const first = Math.floor(top / row) - margin;
  const last = Math.ceil((top + Math.max(0, height)) / row) + margin;
  const end = Math.max(0, Math.min(total, last));
  return { start: Math.max(0, Math.min(first, end)), end };
}

/** Where to scroll so `line` sits a third of the way down the screen. */
export const scrollTopFor = (line: number, height: number, row = ROW) => Math.max(0, Math.round((line - 1) * row - height / 3));

/** A click on a line number picks that line; a shift-click stretches from the first picked line to it. */
export function pickLines(current: LineRange | null, line: number, extend: boolean): LineRange {
  if (!extend || current === null) return [line, line];
  return [Math.min(current[0], line), Math.max(current[0], line)];
}

/** A file's lines; a final newline doesn't make an empty last line. */
export const splitLines = (text: string) => {
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
};

/** The folders above a path: `a/b/c.ts` is in `a` and `a/b`. */
export const folders = (path: string | undefined) => {
  const parts = (path ?? "").split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function Toks({ text, lang }: { text: string; lang: Lang }) {
  return <>{highlight(text, lang).map((t) => (t.cls === null ? t.text : <span class={t.cls}>{t.text}</span>))}</>;
}

type Go = (l: CodeLink, replace?: boolean) => void;

/** The app's way to open a ticket, as the Usage screen has it: only tickets on the board open. */
export interface Opener {
  isOpen: (project: string, id: number) => boolean;
  openTicket: (project: string, id: number) => void;
}

/** Go to definition or find references of a name, asked from a file (Ticket 34). */
interface Nav {
  kind: "defs" | "refs";
  name: string;
  from: CodeLink;
}

/** The identifier at a spot in a line of the file view: its `.code-text` holds the line's text. */
function identIn(node: Node | null, offset: number): string | null {
  const el = (node instanceof Element ? node : node?.parentElement)?.closest(".code-text");
  if (el === null || el === undefined || node === null) return null;
  const sym = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(".sym");
  if (sym !== null && sym !== undefined) return sym.dataset.name ?? null;
  // An element and a child index: the text node it points at, from its start.
  let at: Node | null = node;
  if (node.nodeType !== Node.TEXT_NODE) [at, offset] = [node.childNodes[offset] ?? null, 0];
  let col = 0;
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let t = walk.nextNode(); t !== null && !(at !== null && (t === at || at.contains(t))); t = walk.nextNode()) col += t.textContent?.length ?? 0;
  return identAt(el.textContent ?? "", col + offset)?.name ?? null;
}

/** The identifier under the mouse. */
function identAtPoint(x: number, y: number): string | null {
  const d = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
  const p = d.caretPositionFromPoint?.(x, y);
  if (p) return identIn(p.offsetNode, p.offset);
  const r = document.caretRangeFromPoint?.(x, y);
  return r ? identIn(r.startContainer, r.startOffset) : null;
}

/** The identifier at the caret or the start of the selection, for F12 and Shift-F12. */
function identAtCaret(): string | null {
  const s = window.getSelection();
  return s === null || s.anchorNode === null ? null : identIn(s.anchorNode, s.anchorOffset);
}

/** Without a file, its lines or a search: what a new repo, rev or project starts from. */
const base = (l: CodeLink): CodeLink => ({ project: l.project, ...(l.repo !== undefined && { repo: l.repo }), ...(l.rev !== undefined && { rev: l.rev }) });

/**
 * The viewer. `go` moves to another state (a new history entry, or in place
 * for `replace`); the app hears the hash change and passes the new link back.
 */
export function CodeView({ link, projects, phone, go, opener }: { link: CodeLink; projects: string[]; phone: boolean; go: Go; opener?: Opener }) {
  /** The project's repos, with the project they're for: a list for another project is no list yet. */
  const [loaded, setLoaded] = useState<api.CodeReposResponse | null>(null);
  const repos = loaded?.project === link.project ? loaded.repos : null;
  const [error, setError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState(link.q ?? "");
  const filterBox = useRef<HTMLInputElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const [nav, setNav] = useState<Nav | null>(null);
  const history = useRef(emptyHistory());
  useEffect(() => setQuery(link.q ?? ""), [link.q]);
  /** Open a definition or a reference, remembering where we came from for Alt-Left. */
  const jump = (to: CodeLink) => {
    history.current = visit(history.current, codeHref(link), codeHref(to));
    go(to);
  };
  const ask = (kind: Nav["kind"], name: string | null) => name !== null && link.path !== undefined && setNav({ kind, name, from: link });

  useEffect(() => {
    setError(null);
    api.codeRepos(link.project).then(
      (r) => setLoaded(r),
      (e: unknown) => setError(message(e)),
    );
  }, [link.project]);

  const repo = repos?.find((r) => r.name === link.repo) ?? null;
  // A link that stops at the project or the repo: open the first repo at its default branch.
  useEffect(() => {
    if (repos === null) return;
    const r = link.repo === undefined ? repos[0] : repo;
    const rev = link.rev ?? r?.default ?? r?.branches[0]?.name;
    if (r !== undefined && r !== null && rev !== undefined && (link.repo === undefined || link.rev === undefined)) go({ ...link, repo: r.name, rev }, true);
  }, [repos, link.repo, link.rev]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !typing(e)) {
        // Back and forward through jumps; the hash already gives the browser's Back.
        e.preventDefault();
        const s = step(history.current, e.key === "ArrowLeft" ? -1 : 1);
        const to = s === null ? null : parseCodeHash(s.href);
        if (s !== null && to !== null) {
          history.current = s.history;
          go(to);
        }
        return;
      }
      if (e.key === "F12" && !typing(e)) {
        e.preventDefault();
        ask(e.shiftKey ? "refs" : "defs", identAtCaret());
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        // Esc closes what's open: a text field first, then the search, the filter, and on a phone the file.
        const t = e.target as HTMLElement | null;
        if (typing(e)) {
          if (t === filterBox.current && filter !== "") setFilter("");
          t?.blur();
        } else if (nav !== null) setNav(null);
        else if (link.q !== undefined) go({ ...link, q: "" });
        else if (filter !== "") setFilter("");
        else if (phone && link.path !== undefined) go(base(link));
        else return;
      } else if (typing(e)) return;
      else if (e.key === "t") filterBox.current?.focus();
      else if (e.key === "/") searchBox.current?.focus();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [link, filter, phone, nav]);

  const refresh = () => {
    setFetching(true);
    api
      .codeRefresh(link.project)
      .then(
        (r) => setLoaded(r),
        (e: unknown) => setError(message(e)),
      )
      .finally(() => setFetching(false));
  };

  const ready = repo !== null && link.rev !== undefined;
  const refs = repo === null ? [] : [...repo.branches, ...repo.tags].map((r) => r.name);
  const pickRev = (rev: string) => rev.trim() !== "" && go({ ...base(link), rev: rev.trim(), ...(link.path !== undefined && { path: link.path }) });
  return (
    <>
      <section class="list code-side" aria-label="Files">
        <header class="list-head code-head">
          <div class="list-titles">
            <h1>Code</h1>
            <span class="sub">{link.rev !== undefined && repo !== null ? `${repo.name} at ${link.rev}` : "Browse and search"}</span>
          </div>
          <button type="button" class="btn" disabled={fetching} title="Fetch every repo of the project now" onClick={refresh}>
            {fetching ? "Fetching…" : "Fetch"}
          </button>
        </header>
        <div class="code-pickers">
          <select aria-label="Project" value={link.project} onChange={(e) => go({ project: (e.target as HTMLSelectElement).value })}>
            {(projects.includes(link.project) ? projects : [link.project, ...projects]).map((p) => (
              <option value={p}>{p}</option>
            ))}
          </select>
          <select aria-label="Repo" value={link.repo ?? ""} onChange={(e) => go({ project: link.project, repo: (e.target as HTMLSelectElement).value })}>
            {(repos ?? []).map((r) => (
              <option value={r.name}>{r.name}</option>
            ))}
          </select>
          {repo !== null && (
            <select aria-label="Branch or tag" value={link.rev ?? ""} onChange={(e) => pickRev((e.target as HTMLSelectElement).value)}>
              {link.rev !== undefined && !refs.includes(link.rev) && <option value={link.rev}>{link.rev}</option>}
              <optgroup label="Branches">
                {repo.branches.map((r) => (
                  <option value={r.name}>{r.name}</option>
                ))}
              </optgroup>
              {repo.tags.length > 0 && (
                <optgroup label="Tags">
                  {repo.tags.map((r) => (
                    <option value={r.name}>{r.name}</option>
                  ))}
                </optgroup>
              )}
            </select>
          )}
          {repo !== null && (
            <input
              aria-label="Commit"
              class="code-input"
              placeholder="Or paste a commit sha, then Enter"
              onKeyDown={(e) => e.key === "Enter" && pickRev((e.target as HTMLInputElement).value)}
            />
          )}
          <form
            class="code-search"
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
              go({ ...base(link), q: query });
            }}
          >
            <input ref={searchBox} type="search" class="code-input" aria-label="Search every repo" placeholder="Search every repo  /" value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
          </form>
          <input ref={filterBox} class="code-input" aria-label="Filter files" placeholder="Filter files  t" value={filter} onInput={(e) => setFilter((e.target as HTMLInputElement).value)} />
        </div>
        {error !== null && <p class="error code-pad">{error}</p>}
        {repos !== null && repos.length === 0 && <p class="dim code-pad">This project names no repos.</p>}
        {link.repo !== undefined && repos !== null && repo === null && <p class="error code-pad">This project has no repo {link.repo}.</p>}
        {repo?.error !== undefined && <p class="error code-pad">{repo.error}</p>}
        {repo !== null && repo.error === undefined && repo.branches.length === 0 && <p class="dim code-pad">This repo has no branches yet.</p>}
        {ready && <Tree key={`${link.project} ${repo.name} ${link.rev}`} link={link} filter={filter} />}
      </section>
      <section class="detail code-main" aria-label="Code">
        {phone && (link.q !== undefined || link.path !== undefined) && (
          <button type="button" class="phone-back" onClick={() => go(link.q !== undefined ? { ...link, q: "" } : base(link))}>
            ‹ Files
          </button>
        )}
        {link.q !== undefined ? (
          <Results link={link} repos={repos ?? []} />
        ) : link.path !== undefined && ready ? (
          <FileView key={`${link.project} ${link.repo} ${link.rev} ${link.path}`} link={link} go={go} ask={ask} phone={phone} opener={opener} />
        ) : (
          <div class="detail-empty">{ready ? "Pick a file, or search with /." : ""}</div>
        )}
        {nav !== null && link.q === undefined && <NavPanel key={`${nav.kind} ${nav.name} ${codeHref(nav.from)}`} nav={nav} repos={repos ?? []} jump={jump} close={() => setNav(null)} />}
      </section>
    </>
  );
}

/** The directory tree: a folder's entries are fetched the first time it opens. */
function Tree({ link, filter }: { link: CodeLink; filter: string }) {
  const { project, repo, rev } = link as Required<Pick<CodeLink, "project" | "repo" | "rev">>;
  /** A folder's entries, or why they couldn't be read; absent until loaded. */
  const [dirs, setDirs] = useState<Record<string, api.TreeEntry[] | string>>({});
  const [open, setOpen] = useState<Set<string>>(() => new Set(["", ...folders(link.path)]));
  const asked = useRef(new Set<string>());
  const load = (dir: string) => {
    if (asked.current.has(dir)) return;
    asked.current.add(dir);
    api.codeTree(project, repo, rev, dir).then(
      (r) => setDirs((d) => ({ ...d, [dir]: r.entries })),
      (e: unknown) => setDirs((d) => ({ ...d, [dir]: message(e) })),
    );
  };
  // A file opened from a link or a search: open the folders above it.
  useEffect(() => setOpen((s) => new Set([...s, ...folders(link.path)])), [link.path]);
  useEffect(() => open.forEach(load), [open]);
  const needle = filter.trim().toLowerCase();
  // Filtering looks through the whole repo: fetch folders not seen yet, a few at a time, up to a cap.
  useEffect(() => {
    if (needle === "" || asked.current.size >= 400) return;
    const loaded = Object.values(dirs).flatMap((e) => (typeof e === "string" ? [] : e));
    loaded.filter((e) => e.type === "tree" && !asked.current.has(e.path)).slice(0, 6).forEach((e) => load(e.path));
  }, [needle, dirs]);

  const href = (path: string) => codeHref({ project, repo, rev, path });
  if (needle !== "") {
    const hits = Object.values(dirs)
      .flatMap((e) => (typeof e === "string" ? [] : e))
      .filter((e) => e.type === "blob" && e.path.toLowerCase().includes(needle))
      .sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path))
      .slice(0, 300);
    return (
      <div class="code-tree" role="list">
        {hits.map((e) => (
          <a role="listitem" class={`tree-row${e.path === link.path ? " on" : ""}`} href={href(e.path)}>
            {e.path}
          </a>
        ))}
        {hits.length === 0 && <p class="dim code-pad">No file matches.</p>}
      </div>
    );
  }
  const rows: ComponentChildren[] = [];
  const walk = (dir: string, depth: number) => {
    const entries = dirs[dir];
    const pad = { paddingLeft: `${12 + depth * 14}px` };
    if (entries === undefined) rows.push(<div class="tree-row dim" style={pad}>Loading…</div>);
    else if (typeof entries === "string") rows.push(<div class="tree-row error" style={pad}>{entries}</div>);
    else if (entries.length === 0 && depth === 0) rows.push(<div class="tree-row dim" style={pad}>Empty.</div>);
    else
      for (const e of entries) {
        if (e.type === "tree") {
          const on = open.has(e.path);
          rows.push(
            <button
              type="button"
              class="tree-row"
              style={pad}
              aria-expanded={on}
              onClick={() => {
                const s = new Set(open);
                if (on) s.delete(e.path);
                else s.add(e.path);
                setOpen(s);
              }}
            >
              {on ? "▾ " : "▸ "}
              {e.name}
            </button>,
          );
          if (on) walk(e.path, depth + 1);
        } else if (e.type === "commit") rows.push(<div class="tree-row dim" style={pad} title={`A submodule at ${e.sha}`}>{`◦ ${e.name}`}</div>);
        else
          rows.push(
            <a class={`tree-row${e.path === link.path ? " on" : ""}`} style={pad} href={href(e.path)} aria-current={e.path === link.path ? "page" : undefined}>
              {e.name}
            </a>,
          );
      }
  };
  walk("", 0);
  return <div class="code-tree">{rows}</div>;
}

/** One file, with line numbers; only the rows on screen are drawn. */
function FileView({ link, go, ask, phone, opener }: { link: CodeLink; go: Go; ask: (kind: Nav["kind"], name: string | null) => void; phone: boolean; opener: Opener | undefined }) {
  const [f, setF] = useState<api.CodeFileResponse | null>(null);
  /** Blame's groups once asked for (null before, a string if it failed), whether the gutter shows, and the open card. */
  const [blamed, setBlamed] = useState<BlameGroup[] | string | null>(null);
  const [blameOn, setBlameOn] = useState(false);
  const [card, setCard] = useState<BlameGroup | null>(null);
  const toggleBlame = () => {
    if (!blameOn && blamed === null) api.codeBlame(link.project, link.repo!, link.rev, link.path!).then((r) => setBlamed(groupBlame(r.ranges)), (e: unknown) => setBlamed(message(e)));
    if (blameOn) setCard(null);
    setBlameOn(!blameOn);
  };
  const groups = blameOn && Array.isArray(blamed) ? blamed : null;
  const [error, setError] = useState<string | null>(null);
  const [win, setWin] = useState({ start: 0, end: 0 });
  const scroller = useRef<HTMLDivElement>(null);
  /** The file's symbols by line, from the navigation index; empty while it indexes. */
  const [syms, setSyms] = useState<Map<number, NavSymbol[]>>(new Map());
  const [menu, setMenu] = useState<{ x: number; y: number; name: string } | null>(null);
  useEffect(() => {
    api.codeFile(link.project, link.repo!, link.rev, link.path!).then(setF, (e: unknown) => setError(message(e)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = (attempt: number) =>
      api.codeSymbols(link.project, link.repo!, link.rev, link.path!).then(
        (r) => {
          if ("indexing" in r) timer = setTimeout(() => load(attempt + 1), pollDelay(attempt));
          else {
            const m = new Map<number, NavSymbol[]>();
            for (const s of r.symbols) m.set(s.line, [...(m.get(s.line) ?? []), s]);
            setSyms(m);
          }
        },
        // No index for this file: Ctrl-click still finds the word under the mouse.
        () => undefined,
      );
    load(0);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (menu === null) return;
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);
  const lines = useMemo(() => (f?.text === undefined ? [] : splitLines(f.text)), [f]);
  const lang = langOf(link.path!);
  const measure = () => {
    const el = scroller.current;
    if (el === null) return;
    const w = windowRows(el.scrollTop, el.clientHeight, lines.length);
    setWin((old) => (old.start === w.start && old.end === w.end ? old : w));
  };
  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [lines]);
  // Bring ?L= into view when the file arrives, or when the lines move off screen.
  const first = link.lines?.[0];
  useEffect(() => {
    const el = scroller.current;
    if (el !== null && first !== undefined && ((first - 1) * ROW < el.scrollTop || first * ROW > el.scrollTop + el.clientHeight)) el.scrollTop = scrollTopFor(first, el.clientHeight);
    measure();
  }, [lines, first]);

  if (error !== null) return <p class="error code-pad">{error}</p>;
  if (f === null) return <p class="dim code-pad">Loading {link.path}…</p>;
  const [a, b] = link.lines ?? [0, -1];
  const width = `${String(lines.length).length + 2}ch`;
  return (
    <div class="code-file">
      <header class="diff-file-head code-file-head">
        <span class="diff-path">{f.path}</span>
        <span class="dim">
          {f.binary ? size(f.size) : `${lines.length.toLocaleString()} ${lines.length === 1 ? "line" : "lines"} · ${size(f.size)}`}
        </span>
        {!f.binary && (
          <button type="button" class={blameOn ? "btn on code-blame-toggle" : "btn code-blame-toggle"} aria-pressed={blameOn} title="Who changed each line, and for which ticket" onClick={toggleBlame}>
            Blame
          </button>
        )}
      </header>
      {blameOn && typeof blamed === "string" && <p class="error diff-note">{blamed}</p>}
      {blameOn && blamed === null && <p class="dim diff-note">Reading blame…</p>}
      {f.binary ? (
        <p class="dim diff-note">A binary file; there's nothing to show here.</p>
      ) : (
        <>
          {f.truncated && <p class="dim diff-note">This file is over 1 MB or 20,000 lines, so only its start is shown.</p>}
          <div class="code-scroll" ref={scroller} onScroll={measure} tabIndex={0} aria-label={`${f.path}, ${lines.length} lines`}>
            <div
              class={groups === null ? "code-lines" : "code-lines blamed"}
              onClick={(e) => {
                if (!(e.metaKey || e.ctrlKey)) return;
                const name = identAtPoint(e.clientX, e.clientY);
                if (name === null) return;
                e.preventDefault();
                ask("defs", name);
              }}
              onContextMenu={(e) => {
                const name = identAtPoint(e.clientX, e.clientY);
                if (name === null) return;
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY, name });
              }}
              style={`padding-top:${win.start * ROW}px;padding-bottom:${(lines.length - win.end) * ROW}px;--ln-w:${width}`}>
              {lines.slice(win.start, win.end).map((text, i) => {
                const n = win.start + i + 1;
                const g = groups === null ? null : groupAt(groups, n);
                return (
                  <div key={n} class={`code-row${n >= a && n <= b ? " on" : ""}${g !== null && g === card ? " picked" : ""}`}>
                    {groups !== null && (
                      <button
                        type="button"
                        class={`code-blame${g?.start === n ? " first" : ""}${g?.range.origin != null ? " forge" : ""}`}
                        tabIndex={g?.start === n ? 0 : -1}
                        title={g === null ? undefined : `${g.range.summary} (${g.range.commit.slice(0, 8)})`}
                        onClick={() => g !== null && setCard(g === card ? null : g)}
                      >
                        {g?.start === n ? blameLabel(g) : ""}
                      </button>
                    )}
                    <a
                      class="code-ln"
                      href={codeHref({ ...link, lines: [n, n] })}
                      onClick={(e) => {
                        e.preventDefault();
                        go({ ...link, lines: pickLines(link.lines ?? null, n, e.shiftKey) }, true);
                      }}
                    >
                      {n}
                    </a>
                    <span class="code-text">
                      <SymToks text={text} lang={lang} syms={syms.get(n)} />
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
          {card !== null && groups !== null && <BlameCard key={card.range.commit + card.start} g={card} project={link.project} phone={phone} opener={opener} close={() => setCard(null)} />}
          {menu !== null && (
            <div class="code-menu" role="menu" style={`left:${menu.x}px;top:${menu.y}px`}>
              <button type="button" role="menuitem" onClick={() => ask("defs", menu.name)}>
                Go to definition <kbd>F12</kbd>
              </button>
              <button type="button" role="menuitem" onClick={() => ask("refs", menu.name)}>
                Find references <kbd>⇧F12</kbd>
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A search's results, by repo and then file; each match opens the file at its line. */
function Results({ link, repos }: { link: CodeLink; repos: api.CodeRepo[] }) {
  const [r, setR] = useState<api.CodeSearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const q = link.q!;
  useEffect(() => {
    setR(null);
    setError(null);
    api.codeSearch(link.project, { q, ...(link.repo !== undefined && link.rev !== undefined && { revs: { [link.repo]: link.rev } }) }).then(setR, (e: unknown) => setError(message(e)));
  }, [link.project, q, link.repo, link.rev]);
  if (error !== null) return <p class="error code-pad">{error}</p>;
  if (r === null) return <p class="dim code-pad">Searching for “{q}”…</p>;
  // Open a match at the rev searched: this one's for the repo on screen, the default branch for the others.
  const revOf = (repo: string, sha: string) => (repo === link.repo && link.rev !== undefined ? link.rev : (repos.find((x) => x.name === repo)?.default ?? sha));
  const count = r.repos.reduce((n, x) => n + x.files.reduce((m, f) => m + f.matches.length, 0), 0);
  return (
    <div class="code-results">
      <h2 class="code-results-head">
        {count === 0 ? "No matches" : `${count.toLocaleString()} ${count === 1 ? "match" : "matches"}`} for “{q}”
      </h2>
      {r.truncated && <p class="dim">Only the first 500 matches are shown; search for something narrower.</p>}
      {r.partial && <p class="dim">A repo's search was cut short, so some matches may be missing.</p>}
      {r.problems.map((p) => (
        <p class="error">{p}</p>
      ))}
      {r.repos
        .filter((x) => x.files.length > 0)
        .map((x) => (
          <section class="code-result-repo">
            <h3>{x.repo}</h3>
            {x.files.map((f) => (
              <FileHits at={{ project: link.project, repo: x.repo, rev: revOf(x.repo, x.sha), path: f.path }} hits={f.matches} />
            ))}
          </section>
        ))}
    </div>
  );
}

/** Highlighted text with the index's symbols wrapped, so Ctrl-click and the context menu know the name. */
function SymToks({ text, lang, syms }: { text: string; lang: Lang; syms: NavSymbol[] | undefined }) {
  const spans = syms === undefined ? [] : symbolSpans(text, syms);
  if (spans.length === 0) return <Toks text={text} lang={lang} />;
  const out: ComponentChildren[] = [];
  let group = null as { sym: number; parts: ComponentChildren[] } | null;
  for (const p of splitTokens(highlight(text, lang), spans)) {
    const el = p.cls === null ? p.text : <span class={p.cls}>{p.text}</span>;
    if (p.sym === null) {
      group = null;
      out.push(el);
    } else if (group?.sym === p.sym) group.parts.push(el);
    else {
      const s = spans[p.sym]!;
      group = { sym: p.sym, parts: [el] };
      out.push(
        <span class={`sym ${s.role}`} data-name={s.name}>
          {group.parts}
        </span>,
      );
    }
  }
  return <>{out}</>;
}

/**
 * One file's matching lines, each a link to the file at that line: the
 * search's results and the references panel both list them this way.
 */
function FileHits({ at, hits, open }: { at: CodeLink; hits: { line: number; text: string }[]; open?: (to: CodeLink) => void }) {
  const lang = langOf(at.path ?? "");
  const link = (to: CodeLink) => ({
    href: codeHref(to),
    onClick: (e: MouseEvent) => {
      if (open === undefined || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      open(to);
    },
  });
  return (
    <div class="diff-file code-result-file">
      <div class="diff-file-head">
        <a class="diff-path" {...link(at)}>
          {at.path}
        </a>
      </div>
      {hits.map((m) => (
        <a class="code-row code-hit" {...link({ ...at, lines: [m.line, m.line] })}>
          <span class="code-ln">{m.line}</span>
          <span class="code-text">
            <Toks text={m.text} lang={lang} />
          </span>
        </a>
      ))}
    </div>
  );
}

/** Previews are read for this many files of references; the rest show the name alone. */
const PREVIEW_FILES = 30;

/**
 * Go to definition's picker, or find references' results, for a name asked
 * from a file. Both come from the index by name, so the panel says so; while
 * the commit indexes it says that too, and asks again, less often each time.
 */
function NavPanel({ nav, repos, jump, close }: { nav: Nav; repos: api.CodeRepo[]; jump: (to: CodeLink) => void; close: () => void }) {
  const { project, repo, rev, path } = nav.from as Required<Pick<CodeLink, "project" | "repo" | "rev" | "path">>;
  const [defs, setDefs] = useState<Extract<api.CodeDefinitionResponse, { definitions: unknown }> | null>(null);
  const [refs, setRefs] = useState<Extract<api.CodeReferencesResponse, { files: unknown }> | null>(null);
  const [indexing, setIndexing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, string[]>>({});
  const firstPick = useRef<HTMLAnchorElement>(null);
  // The picker takes the keyboard when it opens: Tab and Enter pick, Esc closes.
  useEffect(() => firstPick.current?.focus(), [defs !== null]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    let answered = false;
    const again = (attempt: number) => {
      setIndexing(true);
      timer = setTimeout(() => load(attempt + 1), pollDelay(attempt));
    };
    const load = (attempt: number): Promise<void> =>
      (nav.kind === "defs" ? api.codeDefinition(project, repo, rev, nav.name, path) : api.codeReferences(project, repo, rev, nav.name)).then(
        (r) => {
          if (gone) return;
          if ("indexing" in r) return again(attempt);
          if ("definitions" in r) {
            // Other repos still indexing: show what's here, and ask again for theirs a few times.
            if (r.pending.length > 0 && attempt < 12) again(attempt);
            else setIndexing(false);
            const c = candidates(r.definitions, { project, repo, rev }, defaults);
            const first = !answered;
            answered = true;
            // One answer, the first time it's complete: go straight there, as an editor does.
            if (c.length === 1 && r.pending.length === 0 && first) {
              close();
              jump(c[0]!.link);
            } else setDefs(r);
          } else {
            setIndexing(false);
            setRefs(r);
          }
        },
        (e: unknown) => {
          if (!gone) setError(message(e));
        },
      );
    void load(0);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, []);
  // Line previews: each file read once, at the commit searched, a few at a time.
  useEffect(() => {
    if (refs === null) return;
    let gone = false;
    const todo = refs.files.slice(0, PREVIEW_FILES).map((f) => f.path);
    const next = (): Promise<void> => {
      const p = todo.shift();
      if (p === undefined || gone) return Promise.resolve();
      return api.codeFile(project, repo, refs.sha, p).then(
        (f) => {
          if (!gone && f.text !== undefined) setPreviews((v) => ({ ...v, [p]: splitLines(f.text!) }));
          return next();
        },
        next,
      );
    };
    void Promise.all([next(), next(), next(), next()]);
    return () => {
      gone = true;
    };
  }, [refs]);

  const defaults = Object.fromEntries(repos.flatMap((r) => (r.default === undefined || r.default === null ? [] : [[r.name, r.default]])));
  const list = defs === null ? [] : candidates(defs.definitions, { project, repo, rev }, defaults);
  const count = refs?.files.reduce((n, f) => n + f.references.length, 0) ?? 0;
  const title = nav.kind === "defs" ? `Definitions of ${nav.name}` : `References to ${nav.name}`;
  return (
    <section class="code-nav" aria-label={title}>
      <header class="code-nav-head">
        <h2>
          {title}
          {nav.kind === "refs" && refs !== null && <span class="dim"> · {count.toLocaleString()} in {refs.files.length.toLocaleString()} {refs.files.length === 1 ? "file" : "files"}</span>}
        </h2>
        <span class="dim code-nav-note" title="Found with tree-sitter by matching names, so a common name lists every symbol called that">
          by name, not type
        </span>
        <button type="button" class="btn" aria-label="Close" onClick={close}>
          ×
        </button>
      </header>
      <div class="code-nav-body">
        {indexing && <p class="dim">Indexing… (results may be partial)</p>}
        {error !== null && <p class="error">{error}</p>}
        {(defs?.partial === true || refs?.partial === true) && <p class="dim">This commit has too many files to index them all, so some may be missing.</p>}
        {(defs?.truncated === true || refs?.truncated === true) && <p class="dim">Only the first {nav.kind === "defs" ? 200 : "2,000"} are listed.</p>}
        {defs !== null && list.length === 0 && !indexing && <p class="dim">No definition of {nav.name} found.</p>}
        {refs !== null && count === 0 && <p class="dim">No references to {nav.name} found.</p>}
        {list.length > 0 && (
          <ol class="code-picks">
            {list.map((c, i) => (
              <li>
                <a
                  href={codeHref(c.link)}
                  {...(i === 0 && { ref: firstPick })}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                    e.preventDefault();
                    jump(c.link);
                  }}
                >
                  <span class="code-pick-label">{c.label}</span>
                  <span class="dim">{c.detail}</span>
                </a>
              </li>
            ))}
          </ol>
        )}
        {refs?.files.map((f) => (
          <FileHits
            at={{ project, repo, rev, path: f.path }}
            hits={f.references.map((s) => ({ line: s.line, text: previews[f.path]?.[s.line - 1] ?? s.name }))}
            open={jump}
          />
        ))}
      </div>
    </section>
  );
}

const when = (iso: string | number) => new Date(typeof iso === "number" ? iso * 1000 : iso).toLocaleDateString();

/**
 * Why these lines are here: for Forge's lines the ticket, its epic, the run
 * and its log, the spec and the brief, and the diff; for others the author.
 * A ticket still on the board opens in the app; the rest unfold in the card.
 */
function BlameCard({ g, project, phone, opener, close }: { g: BlameGroup; project: string; phone: boolean; opener: Opener | undefined; close: () => void }) {
  const r = g.range;
  const o = r.origin;
  const [shown, setShown] = useState<"log" | "spec" | "brief" | "diff" | null>(null);
  const [body, setBody] = useState<ComponentChildren>(null);
  /** Which unfolding is current, so a slow one that was closed doesn't land in another. */
  const asked = useRef(0);
  const toggle = (what: NonNullable<typeof shown>, load: () => Promise<ComponentChildren>) => {
    const n = ++asked.current;
    if (shown === what) return setShown(null);
    setShown(what);
    setBody(<p class="dim">Loading…</p>);
    const done = (x: ComponentChildren) => n === asked.current && setBody(x);
    load().then(done, (e: unknown) => done(<p class="error">{message(e)}</p>));
  };
  const on = (id: number) => opener?.isOpen(project, id) === true;
  const ticket = (id: number, title: string) =>
    on(id) ? (
      <a href={`#ticket-${id}`} onClick={(e) => (e.preventDefault(), opener!.openTicket(project, id))}>
        #{id} {title}
      </a>
    ) : (
      <span title="Closed: no longer on the board">
        #{id} {title}
      </span>
    );
  const btn = (label: string, what: NonNullable<typeof shown>, load: () => Promise<ComponentChildren>) => (
    <button type="button" class={shown === what ? "link-button on" : "link-button"} aria-expanded={shown === what} onClick={() => toggle(what, load)}>
      {label}
    </button>
  );
  const spec = async () => {
    const t = (await api.ticket(o!.specTicketId)).ticket;
    const plan = t.plan === null ? null : (JSON.parse(t.plan) as { title: string }[]);
    return (
      <>
        <p class="dim">{t.id === o!.ticket.id ? "The ticket" : `The plan of epic #${t.id}`}</p>
        {plan !== null && plan.length > 0 ? (
          <ol>
            {plan.map((x) => (
              <li>{x.title}</li>
            ))}
          </ol>
        ) : (
          <pre class="blame-text">{t.body || "(no body)"}</pre>
        )}
      </>
    );
  };
  const brief = async () => {
    const b = (await api.ticket(o!.ticket.id)).brief;
    if (b === null) return <p class="dim">No brief.</p>;
    return (
      <dl class="blame-brief">
        {(
          [
            ["What changed", b.changed],
            ["What could break", b.risks],
            ["What to check", b.check],
            ["Recommendation", b.recommendation],
          ] as const
        ).map(([k, v]) => (
          <>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </>
        ))}
      </dl>
    );
  };
  const log = async () => {
    const lines = await api.runLog(o!.run!.id, 0);
    return (
      <div class="log blame-log" role="log">
        {lines.length === 0 && <div class="log-line dim">No output recorded.</div>}
        {lines.map((l) => (
          <div class="log-line">
            <span class={`log-text ${l.kind}`}>{l.line}</span>
          </div>
        ))}
      </div>
    );
  };
  return (
    <section class="code-nav blame-card" aria-label="Why is this here">
      <header class="code-nav-head">
        <h2>
          Why is this here <span class="dim">· lines {g.start === g.end ? g.start : `${g.start}–${g.end}`}</span>
        </h2>
        <button type="button" class="btn" aria-label="Close" onClick={close}>
          ×
        </button>
      </header>
      <div class="code-nav-body">
        {o === null ? (
          <p>
            {r.author || "Someone"} wrote this outside Forge, so there's no ticket for it.
          </p>
        ) : (
          <>
            <p>
              {ticket(o.ticket.id, o.ticket.title)} <span class="dim">· {o.ticket.state}{o.kind === "pr_merge" ? " · merged PR" : o.kind === "epic_merge" ? " · merged into its epic" : ""}</span>
            </p>
            {o.epic !== null && (
              <p>
                {o.epic.id === o.ticket.id ? "Epic, holding " : <>Epic {ticket(o.epic.id, o.epic.title)}</>}
                {o.epic.children.map((c, i) => (
                  <>
                    {i > 0 && ", "}
                    {ticket(c.id, c.title)}
                  </>
                ))}
              </p>
            )}
            {o.run !== null && (
              <p>
                Run #{o.run.id} <span class="dim">· {o.run.stage} · {when(o.run.started_at)}</span> {btn("Log", "log", log)}
              </p>
            )}
            <p class="blame-links">
              {btn(o.specTicketId === o.ticket.id ? "Spec: the ticket" : "Spec: the epic's plan", "spec", spec)}
              {o.briefRunId !== null && btn("Brief", "brief", brief)}
              {on(o.ticket.id) ? (
                <a href={`#ticket-${o.ticket.id}`} onClick={(e) => (e.preventDefault(), opener!.openTicket(project, o.ticket.id))}>
                  View the diff
                </a>
              ) : (
                btn("View the diff", "diff", async () => <DiffView ticket={o.ticket.id} phone={phone} />)
              )}
            </p>
          </>
        )}
        <p class="dim">
          {r.summary} · {when(r.authorTime)} · <code>{r.commit.slice(0, 10)}</code>
        </p>
        {shown !== null && <div class="blame-more">{body}</div>}
      </div>
    </section>
  );
}
