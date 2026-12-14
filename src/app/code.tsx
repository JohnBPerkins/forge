/**
 * The code viewer (backlog Ticket 31): any repo of a project at any branch,
 * tag or commit, a directory tree loaded a folder at a time, a file with line
 * numbers, and a search over every repo. Its state lives in the hash URL
 * (src/app/code-link.ts), so every view of it is a link to share.
 *
 * Long files are windowed: only the rows on screen, plus a margin, are drawn,
 * so a 20,000-line file scrolls as smoothly as a short one. Rows are one fixed
 * height (no wrapping) to make that a division.
 */
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import * as api from "./api";
import { codeHref, type CodeLink, type LineRange } from "./code-link";
import { typing } from "./diff";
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

/** Without a file, its lines or a search: what a new repo, rev or project starts from. */
const base = (l: CodeLink): CodeLink => ({ project: l.project, ...(l.repo !== undefined && { repo: l.repo }), ...(l.rev !== undefined && { rev: l.rev }) });

/**
 * The viewer. `go` moves to another state (a new history entry, or in place
 * for `replace`); the app hears the hash change and passes the new link back.
 */
export function CodeView({ link, projects, phone, go }: { link: CodeLink; projects: string[]; phone: boolean; go: Go }) {
  /** The project's repos, with the project they're for: a list for another project is no list yet. */
  const [loaded, setLoaded] = useState<api.CodeReposResponse | null>(null);
  const repos = loaded?.project === link.project ? loaded.repos : null;
  const [error, setError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState(link.q ?? "");
  const filterBox = useRef<HTMLInputElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  useEffect(() => setQuery(link.q ?? ""), [link.q]);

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
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        // Esc closes what's open: a text field first, then the search, the filter, and on a phone the file.
        const t = e.target as HTMLElement | null;
        if (typing(e)) {
          if (t === filterBox.current && filter !== "") setFilter("");
          t?.blur();
        } else if (link.q !== undefined) go({ ...link, q: "" });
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
  }, [link, filter, phone]);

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
          <FileView key={`${link.project} ${link.repo} ${link.rev} ${link.path}`} link={link} go={go} />
        ) : (
          <div class="detail-empty">{ready ? "Pick a file, or search with /." : ""}</div>
        )}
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
function FileView({ link, go }: { link: CodeLink; go: Go }) {
  const [f, setF] = useState<api.CodeFileResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [win, setWin] = useState({ start: 0, end: 0 });
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    api.codeFile(link.project, link.repo!, link.rev, link.path!).then(setF, (e: unknown) => setError(message(e)));
  }, []);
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
      </header>
      {f.binary ? (
        <p class="dim diff-note">A binary file; there's nothing to show here.</p>
      ) : (
        <>
          {f.truncated && <p class="dim diff-note">This file is over 1 MB or 20,000 lines, so only its start is shown.</p>}
          <div class="code-scroll" ref={scroller} onScroll={measure} tabIndex={0} aria-label={`${f.path}, ${lines.length} lines`}>
            <div class="code-lines" style={`padding-top:${win.start * ROW}px;padding-bottom:${(lines.length - win.end) * ROW}px;--ln-w:${width}`}>
              {lines.slice(win.start, win.end).map((text, i) => {
                const n = win.start + i + 1;
                return (
                  <div key={n} class={n >= a && n <= b ? "code-row on" : "code-row"}>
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
                      <Toks text={text} lang={lang} />
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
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
              <div class="diff-file code-result-file">
                <div class="diff-file-head">
                  <a class="diff-path" href={codeHref({ project: link.project, repo: x.repo, rev: revOf(x.repo, x.sha), path: f.path })}>
                    {f.path}
                  </a>
                </div>
                {f.matches.map((m) => (
                  <a class="code-row code-hit" href={codeHref({ project: link.project, repo: x.repo, rev: revOf(x.repo, x.sha), path: f.path, lines: [m.line, m.line] })}>
                    <span class="code-ln">{m.line}</span>
                    <span class="code-text">
                      <Toks text={m.text} lang={langOf(f.path)} />
                    </span>
                  </a>
                ))}
              </div>
            ))}
          </section>
        ))}
    </div>
  );
}
