/**
 * The code viewer's navigation index (backlog Ticket 33): definitions and
 * references found by tree-sitter's tags queries, parsed in-process from blobs
 * of the read-only mirrors in src/core/code.ts. Nothing is checked out and
 * nothing in the repo runs; see "Navigation" in docs/code-viewer.md for why
 * this is tree-sitter and not language servers.
 *
 * Rows are keyed by blob sha (`code_symbols`, `code_indexed`), so a file that
 * is the same in two commits or branches is parsed once. Results are
 * approximate: a definition is matched by name (and shown with its scope), not
 * by type.
 *
 * The runtime's wasm and each grammar's are embedded with
 * `with { type: "file" }` and read with `Bun.file(path).bytes()`, so a
 * compiled binary needs nothing beside it.
 */
import { posix } from "node:path";
import { Language, Parser, Query, type Node } from "web-tree-sitter";
import runtimeWasm from "web-tree-sitter/web-tree-sitter.wasm" with { type: "file" };
import goWasm from "tree-sitter-go/tree-sitter-go.wasm" with { type: "file" };
import jsWasm from "tree-sitter-javascript/tree-sitter-javascript.wasm" with { type: "file" };
import pyWasm from "tree-sitter-python/tree-sitter-python.wasm" with { type: "file" };
import tsxWasm from "tree-sitter-typescript/tree-sitter-tsx.wasm" with { type: "file" };
import tsWasm from "tree-sitter-typescript/tree-sitter-typescript.wasm" with { type: "file" };
import { BINARY_SNIFF_BYTES, checkPath, CodeError, MAX_FILE_BYTES, refs, resolve, SAFE, syncMirror, type CodeDeps, type GitRun } from "./code";
import goTags from "./tags/go.scm" with { type: "text" };
import jsTags from "./tags/javascript.scm" with { type: "text" };
import jsxTags from "./tags/jsx.scm" with { type: "text" };
import pyTags from "./tags/python.scm" with { type: "text" };
import tsTags from "./tags/typescript.scm" with { type: "text" };
import { loadManifest } from "./manifest";

/** At most this many source files are indexed per commit; the rest are left out and the index is `partial`. */
export const MAX_INDEX_FILES = 50_000;
/** A file's parse is abandoned after this long. */
const PARSE_BUDGET_MS = 5_000;
/** Symbols kept per file. */
const MAX_FILE_SYMBOLS = 20_000;
/** Names longer than this aren't symbols anyone navigates to. */
const MAX_NAME = 200;
/** Bytes of blobs read per `cat-file --batch`. */
const BATCH_BYTES = 8 * 1024 * 1024;
const BATCH_BLOBS = 500;
/** Results returned by definitions and references. */
export const MAX_DEFINITIONS = 200;
export const MAX_REFERENCES = 2_000;

export type Lang = "typescript" | "tsx" | "javascript" | "python" | "go";

const GRAMMARS: Record<Lang, { wasm: string; tags: string }> = {
  typescript: { wasm: tsWasm, tags: tsTags },
  tsx: { wasm: tsxWasm, tags: `${tsTags}\n${jsxTags}` },
  javascript: { wasm: jsWasm, tags: `${jsTags}\n${jsxTags}` },
  python: { wasm: pyWasm, tags: pyTags },
  go: { wasm: goWasm, tags: goTags },
};

const EXTENSIONS: Record<string, Lang> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
};

/** The language a path is parsed as, by its extension; null for anything else. */
export function langOf(path: string): Lang | null {
  const dot = path.lastIndexOf(".");
  if (dot === -1 || dot < path.lastIndexOf("/")) return null;
  return EXTENSIONS[path.slice(dot).toLowerCase()] ?? null;
}

/** TS, TSX and JS name each other's symbols; Python and Go only their own. */
const family = (l: string) => (l === "typescript" || l === "tsx" || l === "javascript" ? "js" : l);

/** One symbol in one file. Lines and columns are 1-based. */
export interface Symbol {
  name: string;
  /** From the capture: function, method, class, interface, type, enum, module, constant, variable, call, … */
  kind: string;
  role: "def" | "ref";
  line: number;
  col: number;
  /** A definition's last line; a reference's own. */
  endLine: number;
  /** The definition it sits inside (a method's class, a Go method's receiver type), or null at the top. */
  scope: string | null;
}

// ---------------------------------------------------------------- parsing

interface Grammar {
  language: Language;
  query: Query;
}

let runtime: Promise<void> | null = null;
const grammars = new Map<Lang, Promise<Grammar>>();
let parser: Parser | null = null;

function grammar(lang: Lang): Promise<Grammar> {
  let g = grammars.get(lang);
  if (g === undefined) {
    runtime ??= Bun.file(runtimeWasm)
      .bytes()
      .then((wasmBinary) => Parser.init({ wasmBinary }));
    g = runtime.then(async () => {
      const language = await Language.load(await Bun.file(GRAMMARS[lang].wasm).bytes());
      return { language, query: new Query(language, GRAMMARS[lang].tags) };
    });
    // A failed load is tried again next time rather than remembered.
    g.catch(() => grammars.delete(lang));
    grammars.set(lang, g);
  }
  return g;
}

interface Found extends Symbol {
  start: number;
  /** The definition node's span, for scopes. */
  defStart: number;
  defEnd: number;
}

/** A Go method's receiver type: `func (s *Server) Run()` is in scope Server. */
function receiverType(def: Node): string | null {
  const r = def.childForFieldName("receiver");
  if (r === null) return null;
  return r.descendantsOfType("type_identifier")[0]?.text ?? null;
}

/** Lower is kept when one name is captured twice as a definition: a function over a constant. */
const KIND_RANK: Record<string, number> = { constant: 2, variable: 2 };

/** The definitions and references tree-sitter's tags query finds in `text`. Approximate: by name, not by type. */
export async function parseSymbols(lang: Lang, text: string): Promise<Symbol[]> {
  const g = await grammar(lang);
  parser ??= new Parser();
  parser.setLanguage(g.language);
  const deadline = performance.now() + PARSE_BUDGET_MS;
  const tree = parser.parse(text, null, { progressCallback: () => performance.now() > deadline });
  if (tree === null) return [];
  try {
    const byKey = new Map<string, Found>();
    for (const match of g.query.matches(tree.rootNode)) {
      let nameNode: Node | null = null;
      let roleNode: Node | null = null;
      let capture = "";
      for (const c of match.captures) {
        if (c.name === "name") nameNode = c.node;
        else if (c.name.startsWith("definition.") || c.name.startsWith("reference.")) {
          roleNode = c.node;
          capture = c.name;
        }
      }
      if (nameNode === null || roleNode === null) continue;
      const name = nameNode.text;
      if (name === "" || name.length > MAX_NAME) continue;
      const role = capture.startsWith("definition.") ? "def" : "ref";
      const kind = capture.slice(capture.indexOf(".") + 1);
      const f: Found = {
        name,
        kind,
        role,
        line: nameNode.startPosition.row + 1,
        col: nameNode.startPosition.column + 1,
        endLine: (role === "def" ? roleNode : nameNode).endPosition.row + 1,
        scope: kind === "method" && lang === "go" ? receiverType(roleNode) : null,
        start: nameNode.startIndex,
        defStart: roleNode.startIndex,
        defEnd: roleNode.endIndex,
      };
      const key = `${role}:${f.start}`;
      const had = byKey.get(key);
      if (had === undefined || (role === "def" && (KIND_RANK[kind] ?? 0) < (KIND_RANK[had.kind] ?? 0))) byKey.set(key, f);
    }
    // A name that is a definition isn't also a reference to itself (Go's and TS's type_identifier).
    const found = [...byKey.values()].filter((f) => f.role === "def" || !byKey.has(`def:${f.start}`));
    found.sort((a, b) => a.start - b.start || (a.role === b.role ? 0 : a.role === "def" ? -1 : 1));
    withScopes(found);
    return found.slice(0, MAX_FILE_SYMBOLS).map(({ name, kind, role, line, col, endLine, scope }) => ({ name, kind, role, line, col, endLine, scope }));
  } finally {
    tree.delete();
  }
}

/** Set each symbol's scope to the innermost other definition whose node holds it. `found` is sorted by start. */
function withScopes(found: Found[]): void {
  const defs = found.filter((f) => f.role === "def").sort((a, b) => a.defStart - b.defStart || b.defEnd - a.defEnd);
  const open: Found[] = [];
  let next = 0;
  for (const s of found) {
    while (next < defs.length && defs[next]!.defStart <= s.start) {
      const d = defs[next++]!;
      while (open.length > 0 && open.at(-1)!.defEnd <= d.defStart) open.pop();
      open.push(d);
    }
    while (open.length > 0 && open.at(-1)!.defEnd <= s.start) open.pop();
    if (s.scope !== null) continue;
    for (let i = open.length - 1; i >= 0; i--) {
      if (open[i] !== s) {
        s.scope = open[i]!.name;
        break;
      }
    }
  }
}

// ---------------------------------------------------------------- the files of a commit

interface SourceFile {
  path: string;
  blob: string;
  size: number;
  lang: Lang;
}

interface CommitFiles {
  /** Source files in a language Forge parses, in ls-tree's order, at most MAX_INDEX_FILES. */
  files: SourceFile[];
  /** More source files than MAX_INDEX_FILES. */
  partial: boolean;
  byBlob: Map<string, SourceFile[]>;
  paths: Set<string>;
}

const decoder = new TextDecoder();
/** The files of recent commits, by mirror and sha. */
const commitFiles = new Map<string, CommitFiles>();
const COMMIT_FILES_KEPT = 16;

async function filesOf(dir: string, git: CodeDeps["git"], sha: string): Promise<CommitFiles> {
  const key = `${dir}\0${sha}`;
  const cached = commitFiles.get(key);
  if (cached !== undefined) return cached;
  const r = await git.run(dir, [...SAFE, "ls-tree", "-r", "-z", "--long", "--full-tree", sha], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new CodeError(r.timedOut ? 504 : 404, r.timedOut ? "listing the commit's files took too long" : `couldn't list the files of ${sha.slice(0, 12)}`);
  const out: CommitFiles = { files: [], partial: false, byBlob: new Map(), paths: new Set() };
  for (const rec of decoder.decode(r.stdout).split("\0")) {
    // Regular files only: no symlinks (120000) or submodules.
    const m = /^(100644|100755) blob ([0-9a-f]+) +(\d+)\t(.*)$/s.exec(rec);
    if (m === null) continue;
    const path = m[4]!;
    const lang = langOf(path);
    if (lang === null) continue;
    if (out.files.length >= MAX_INDEX_FILES) {
      out.partial = true;
      break;
    }
    const f: SourceFile = { path, blob: m[2]!, size: Number(m[3]), lang };
    out.files.push(f);
    out.paths.add(path);
    const same = out.byBlob.get(f.blob);
    if (same === undefined) out.byBlob.set(f.blob, [f]);
    else same.push(f);
  }
  commitFiles.set(key, out);
  if (commitFiles.size > COMMIT_FILES_KEPT) commitFiles.delete(commitFiles.keys().next().value!);
  return out;
}

/** Blobs from `cat-file --batch`: `<sha> blob <size>\n<bytes>\n` each, or `<sha> missing\n`. */
function parseBatch(out: Uint8Array): Map<string, Uint8Array> {
  const blobs = new Map<string, Uint8Array>();
  let i = 0;
  while (i < out.length) {
    const nl = out.indexOf(10, i);
    if (nl === -1) break;
    const header = decoder.decode(out.subarray(i, nl));
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    if (m === null) {
      i = nl + 1;
      continue;
    }
    const size = Number(m[2]);
    blobs.set(m[1]!, out.subarray(nl + 1, nl + 1 + size));
    i = nl + 1 + size + 1;
  }
  return blobs;
}

// ---------------------------------------------------------------- indexing

export interface IndexResult {
  sha: string;
  /** Source files in the commit that were considered (at most MAX_INDEX_FILES). */
  files: number;
  /** Blobs parsed now. */
  parsed: number;
  /** Blobs already in the index, from this or another commit. */
  reused: number;
  /** Blobs left out: over 1 MB, or binary. */
  skipped: number;
  /** Symbol rows written. */
  rows: number;
  /** The commit had more than MAX_INDEX_FILES source files; the rest aren't indexed. */
  partial: boolean;
  ms: number;
}

const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));

function indexedAmong(db: CodeDeps["db"], blobs: string[]): Set<string> {
  const have = new Set<string>();
  for (let i = 0; i < blobs.length; i += 500) {
    const chunk = blobs.slice(i, i + 500);
    const rows = db.query<{ blob: string }, string[]>(`SELECT blob FROM code_indexed WHERE blob IN (${chunk.map(() => "?").join(",")})`).all(...chunk);
    for (const r of rows) have.add(r.blob);
  }
  return have;
}

/**
 * Index every source file of a commit not yet in the index: list its blobs
 * with `ls-tree -r`, then parse each unindexed one under 1 MB, yielding to the
 * event loop between files. Stops at 50,000 files and reports `partial`.
 *
 * This runs one index without the single-flight bookkeeping: the server and
 * every other caller outside tests go through ensureIndexed, so a commit is
 * indexed once at a time and its state is visible to indexState.
 */
export async function indexCommit(deps: CodeDeps, project: string, repo: string, sha: string): Promise<IndexResult> {
  const t0 = performance.now();
  const m = await syncMirror(deps, project, repo);
  const commit = await resolve(deps, project, repo, sha);
  const cf = await filesOf(m.dir, m.git, commit);
  const blobs = [...cf.byBlob.keys()];
  const have = indexedAmong(deps.db, blobs);
  const result: IndexResult = { sha: commit, files: cf.files.length, parsed: 0, reused: have.size, skipped: 0, rows: 0, partial: cf.partial, ms: 0 };
  const todo: SourceFile[] = [];
  for (const blob of blobs) {
    if (have.has(blob)) continue;
    const f = cf.byBlob.get(blob)![0]!;
    if (f.size > MAX_FILE_BYTES) result.skipped++;
    else todo.push(f);
  }
  const insert = deps.db.prepare("INSERT INTO code_symbols (blob, lang, name, kind, role, line, col, end_line, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const done = deps.db.prepare("INSERT OR REPLACE INTO code_indexed (blob, at) VALUES (?, ?)");
  const store = deps.db.transaction((f: SourceFile, syms: Symbol[], at: string) => {
    // Another index of the same blob may have finished meanwhile.
    if (deps.db.query("SELECT 1 FROM code_indexed WHERE blob = ?").get(f.blob) !== null) return 0;
    for (const s of syms) insert.run(f.blob, f.lang, s.name, s.kind, s.role, s.line, s.col, s.endLine, s.scope);
    done.run(f.blob, at);
    return syms.length;
  });
  const now = () => (deps.now ?? (() => new Date()))().toISOString();

  for (let i = 0; i < todo.length; ) {
    const batch: SourceFile[] = [];
    let bytes = 0;
    while (i < todo.length && batch.length < BATCH_BLOBS && (batch.length === 0 || bytes + todo[i]!.size <= BATCH_BYTES)) {
      bytes += todo[i]!.size;
      batch.push(todo[i++]!);
    }
    const r: GitRun = await m.git.run(m.dir, [...SAFE, "cat-file", "--batch"], { stdin: batch.map((f) => `${f.blob}\n`).join(""), timeoutMs: 60_000 });
    if (r.code !== 0) throw new CodeError(r.timedOut ? 504 : 502, r.timedOut ? "reading files to index took too long" : "couldn't read files to index");
    const read = parseBatch(r.stdout);
    for (const f of batch) {
      const body = read.get(f.blob);
      if (body === undefined) continue;
      let syms: Symbol[] = [];
      if (body.subarray(0, BINARY_SNIFF_BYTES).includes(0)) result.skipped++;
      else {
        syms = await parseSymbols(f.lang, decoder.decode(body));
        result.parsed++;
      }
      result.rows += store(f, syms, now());
      await yieldToLoop();
    }
  }
  result.ms = Math.round(performance.now() - t0);
  return result;
}

// ---------------------------------------------------------------- indexing in the background

export type IndexState = { state: "indexing" } | { state: "done"; partial: boolean } | { state: "failed"; error: string };

/** Commits indexed or being indexed in this process, by mirror and sha. */
const states = new Map<string, { state: IndexState; promise: Promise<IndexResult> | null }>();
const STATES_KEPT = 1000;

const stateKey = (deps: CodeDeps, project: string, repo: string, sha: string) => `${deps.home}\0${project}\0${repo}\0${sha}`;

/**
 * Where indexing of a commit (a full sha) stands, starting it in the
 * background when it hasn't run in this process. One index per commit runs at
 * a time; a failed one is tried again on the next call. Waits up to `waitMs`
 * for it to finish, so an already-indexed commit answers at once.
 */
export async function ensureIndexed(deps: CodeDeps, project: string, repo: string, sha: string, waitMs = 0): Promise<IndexState> {
  const key = stateKey(deps, project, repo, sha);
  let s = states.get(key);
  if (s === undefined || s.state.state === "failed") {
    const entry: { state: IndexState; promise: Promise<IndexResult> | null } = { state: { state: "indexing" }, promise: null };
    entry.promise = indexCommit(deps, project, repo, sha).then(
      (r) => {
        entry.state = { state: "done", partial: r.partial };
        entry.promise = null;
        return r;
      },
      (e: unknown) => {
        entry.state = { state: "failed", error: (e as Error).message };
        entry.promise = null;
        throw e;
      },
    );
    entry.promise.catch(() => {});
    states.set(key, entry);
    if (states.size > STATES_KEPT) {
      for (const [k, v] of states) {
        if (v.promise === null) {
          states.delete(k);
          break;
        }
      }
    }
    s = entry;
  }
  if (s.promise !== null && waitMs === Number.POSITIVE_INFINITY) await s.promise.catch(() => {});
  else if (s.promise !== null && waitMs > 0) {
    let timer: Timer | undefined;
    await Promise.race([s.promise.catch(() => {}), new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer);
  }
  return s.state;
}

/** Where indexing of a commit stands in this process, without starting it. */
export function indexState(deps: CodeDeps, project: string, repo: string, sha: string): IndexState | null {
  return states.get(stateKey(deps, project, repo, sha))?.state ?? null;
}

// ---------------------------------------------------------------- queries

interface Row {
  blob: string;
  lang: string;
  name: string;
  kind: string;
  role: "def" | "ref";
  line: number;
  col: number;
  end_line: number | null;
  scope: string | null;
}

const toSymbol = (r: Row): Symbol => ({ name: r.name, kind: r.kind, role: r.role, line: r.line, col: r.col, endLine: r.end_line ?? r.line, scope: r.scope });

/** Rows for `name` in `role`, in blobs the commit holds, with each path the blob is at. */
function rowsIn(deps: CodeDeps, cf: CommitFiles, name: string, role: "def" | "ref"): { path: string; lang: string; row: Row }[] {
  const out: { path: string; lang: string; row: Row }[] = [];
  for (const row of deps.db.query<Row, [string, string]>("SELECT * FROM code_symbols WHERE name = ? AND role = ?").all(name, role)) {
    for (const f of cf.byBlob.get(row.blob) ?? []) out.push({ path: f.path, lang: f.lang, row });
  }
  return out;
}

export type Tier = "file" | "imports" | "repo" | "project";

export interface Definition extends Symbol {
  repo: string;
  sha: string;
  path: string;
  lang: string;
  /** Why it's ranked where it is: the same file, a file the asking file imports, the repo, another repo of the project. */
  tier: Tier;
}

export interface DefinitionsResult {
  definitions: Definition[];
  /** More than MAX_DEFINITIONS were found. */
  truncated: boolean;
  /** A commit searched had more than 50,000 files, so some weren't indexed. */
  partial: boolean;
  /** Other repos of the project whose default branch is still being indexed, so they weren't searched. */
  pending: string[];
}

const TS_EXTS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

/** How much of a file importedPaths reads: imports sit at the top, and a bound keeps an agent-written file from costing more. */
export const IMPORT_SCAN_CHARS = 64 * 1024;
/** At most this many Go import specs are resolved from one file. */
const MAX_GO_SPECS = 500;
/** A longer Go import path is ignored; real ones are far shorter. */
const MAX_GO_SPEC_CHARS = 256;

/**
 * Paths in the commit that the file at `from` imports, by relative path:
 * `./x` and `../x` in TS and JS (with or without an extension, or a folder's
 * index), `from .x import` in Python, and for Go the files of its own package
 * (its folder) and of any folder an import path ends with. Read with regexes,
 * so approximate like the rest. Only the first IMPORT_SCAN_CHARS characters
 * are read, and every pattern is linear in its input, since the file may be
 * one an agent wrote to stall the server.
 */
export function importedPaths(from: string, fullText: string, paths: Set<string>): Set<string> {
  const text = fullText.length > IMPORT_SCAN_CHARS ? fullText.slice(0, IMPORT_SCAN_CHARS) : fullText;
  const out = new Set<string>();
  const dir = posix.dirname(from) === "." ? "" : posix.dirname(from);
  const lang = langOf(from);
  const add = (p: string) => {
    if (p !== from && paths.has(p)) out.add(p);
  };
  if (lang === "typescript" || lang === "tsx" || lang === "javascript") {
    // One whitespace run before an optional `(`, so a long run can't be split two ways.
    const re = /\b(?:from|import|require)\s*(?:\(\s*)?["'](\.{1,2}\/[^"'\n]*)["']/g;
    for (const m of text.matchAll(re)) {
      const base = posix.normalize(posix.join(dir, m[1]!)).replace(/\/$/, "");
      if (base.startsWith("..")) continue;
      add(base);
      const stem = base.replace(/\.(m|c)?js$/, "");
      for (const ext of TS_EXTS) {
        add(`${stem}${ext}`);
        add(`${base}/index${ext}`);
      }
    }
  } else if (lang === "python") {
    // The module name starts with a word character, so it can't share the dots.
    for (const m of text.matchAll(/^[ \t]*from[ \t]+(\.+)(\w[\w.]*)?[ \t]+import[ \t]+([^\n#]+)/gm)) {
      let base = dir;
      for (let i = 1; i < m[1]!.length; i++) base = posix.dirname(base) === "." ? "" : posix.dirname(base);
      const mod = (m[2] ?? "").replaceAll(".", "/");
      const target = mod === "" ? base : base === "" ? mod : `${base}/${mod}`;
      for (const p of [`${target}.py`, `${target}.pyi`, `${target}/__init__.py`]) add(p);
      // `from . import x`: x may be a module beside the file.
      for (const name of m[3]!.replace(/[()]/g, "").split(",")) {
        const n = name.trim().split(/\s+/)[0] ?? "";
        if (/^\w+$/.test(n)) for (const p of [`${target === "" ? "" : `${target}/`}${n}.py`, `${target === "" ? "" : `${target}/`}${n}/__init__.py`]) add(p);
      }
    }
  } else if (lang === "go") {
    const specs: string[] = [];
    const kw = /\bimport\b/g;
    for (let m = kw.exec(text); m !== null && specs.length < MAX_GO_SPECS; m = kw.exec(text)) {
      let i = m.index + m[0].length;
      while (i < text.length && /\s/.test(text[i]!)) i++;
      if (text[i] === "(") {
        // A block: up to its `)`, or the end if it never closes. Scanning goes on after it, so each character is read once.
        const close = text.indexOf(")", i + 1);
        const end = close === -1 ? text.length : close;
        for (const s of text.slice(i + 1, end).matchAll(/"([^"\n]+)"/g)) specs.push(s[1]!);
        kw.lastIndex = end;
      } else {
        // A single import sits on its line; read a bounded piece of it.
        const s = /^(?:[\w.]+[ \t]+)?"([^"\n]+)"/.exec(text.slice(i, i + MAX_GO_SPEC_CHARS + 64));
        if (s !== null) specs.push(s[1]!);
      }
    }
    const allDirs = new Set<string>();
    for (const p of paths) {
      const d = posix.dirname(p);
      if (d !== ".") allDirs.add(d);
    }
    const dirs = new Set<string>([dir]);
    for (const spec of specs.slice(0, MAX_GO_SPECS)) {
      if (spec.length > MAX_GO_SPEC_CHARS) continue;
      // A folder matches when the import path is it or ends with `/` and it.
      const parts = spec.split("/");
      for (let k = 0; k < parts.length; k++) {
        const suffix = parts.slice(k).join("/");
        if (allDirs.has(suffix)) dirs.add(suffix);
      }
    }
    for (const p of paths) {
      const d = posix.dirname(p) === "." ? "" : posix.dirname(p);
      if (dirs.has(d) && p.endsWith(".go")) add(p);
    }
  }
  return out;
}

async function readText(dir: string, git: CodeDeps["git"], blob: string): Promise<string> {
  const r = await git.run(dir, [...SAFE, "cat-file", "blob", blob], { maxBytes: MAX_FILE_BYTES, timeoutMs: 10_000 });
  return r.code === 0 || r.cut ? decoder.decode(r.stdout) : "";
}

/** The commit must be indexed; a caller checks with ensureIndexed first. */
function needIndexed(deps: CodeDeps, project: string, repo: string, sha: string): { partial: boolean } {
  const s = indexState(deps, project, repo, sha);
  if (s?.state === "done") return { partial: s.partial };
  if (s?.state === "failed") throw new CodeError(502, `couldn't index ${repo} at ${sha.slice(0, 12)}: ${s.error}`);
  throw new CodeError(400, `${repo} at ${sha.slice(0, 12)} isn't indexed yet`);
}

/** Refuse a name that's empty, over 200 characters, or more than one line. */
export function checkName(name: unknown): string {
  if (typeof name !== "string" || name === "" || name.length > MAX_NAME || /[\0\n\r]/.test(name)) throw new CodeError(400, `a name is 1 to ${MAX_NAME} characters on one line`);
  return name;
}

/**
 * Definitions of `name` at a commit, best first: in the file `fromPath`, then
 * in files it imports, then anywhere in the repo (same language first), then
 * in the project's other repos at their default branch. An other repo not yet
 * indexed is started in the background and listed in `pending`. Indexes this
 * commit first if it isn't.
 */
export async function definitions(deps: CodeDeps, project: string, repo: string, sha: string, name: string, fromPath?: string): Promise<DefinitionsResult> {
  const n = checkName(name);
  const from = fromPath === undefined || fromPath === "" ? undefined : checkPath(fromPath);
  const m = await syncMirror(deps, project, repo);
  const commit = await resolve(deps, project, repo, sha);
  await ensureIndexed(deps, project, repo, commit, Number.POSITIVE_INFINITY);
  let { partial } = needIndexed(deps, project, repo, commit);
  const cf = await filesOf(m.dir, m.git, commit);

  const fromFile = from === undefined ? undefined : cf.files.find((f) => f.path === from);
  const imports = fromFile === undefined ? new Set<string>() : importedPaths(fromFile.path, await readText(m.dir, m.git, fromFile.blob), cf.paths);
  const fromFamily = fromFile === undefined ? null : family(fromFile.lang);
  const rank: Record<Tier, number> = { file: 0, imports: 1, repo: 2, project: 3 };

  const defs: Definition[] = rowsIn(deps, cf, n, "def").map(({ path, lang, row }) => ({
    ...toSymbol(row),
    repo,
    sha: commit,
    path,
    lang,
    tier: path === from ? "file" : imports.has(path) ? "imports" : "repo",
  }));

  const pending: string[] = [];
  let others: string[] = [];
  try {
    others = loadManifest(deps.home, project).repos.map((r) => r.name).filter((r) => r !== repo);
  } catch {}
  for (const other of others) {
    try {
      const om = await syncMirror(deps, project, other);
      const d = (await refs(deps, project, other)).default;
      if (d === null) continue;
      const osha = await resolve(deps, project, other, d);
      const st = await ensureIndexed(deps, project, other, osha);
      if (st.state !== "done") {
        if (st.state === "indexing") pending.push(other);
        continue;
      }
      partial ||= st.partial;
      const ocf = await filesOf(om.dir, om.git, osha);
      for (const { path, lang, row } of rowsIn(deps, ocf, n, "def")) defs.push({ ...toSymbol(row), repo: other, sha: osha, path, lang, tier: "project" });
    } catch {
      // A repo that can't be fetched or read just isn't searched.
    }
  }

  const sameFamily = (d: Definition) => (fromFamily === null || family(d.lang) === fromFamily ? 0 : 1);
  defs.sort((a, b) => rank[a.tier] - rank[b.tier] || sameFamily(a) - sameFamily(b) || (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.line - b.line);
  return { definitions: defs.slice(0, MAX_DEFINITIONS), truncated: defs.length > MAX_DEFINITIONS, partial, pending };
}

export interface ReferenceFile {
  path: string;
  references: Symbol[];
}

export interface ReferencesResult {
  files: ReferenceFile[];
  /** More than MAX_REFERENCES were found. */
  truncated: boolean;
  partial: boolean;
}

/** References to `name` in a repo at a commit, grouped by file (by path, then line). Indexes the commit first if it isn't. */
export async function references(deps: CodeDeps, project: string, repo: string, sha: string, name: string): Promise<ReferencesResult> {
  const n = checkName(name);
  const m = await syncMirror(deps, project, repo);
  const commit = await resolve(deps, project, repo, sha);
  await ensureIndexed(deps, project, repo, commit, Number.POSITIVE_INFINITY);
  const { partial } = needIndexed(deps, project, repo, commit);
  const cf = await filesOf(m.dir, m.git, commit);
  const rows = rowsIn(deps, cf, n, "ref").sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.row.line - b.row.line || a.row.col - b.row.col);
  const files: ReferenceFile[] = [];
  for (const { path, row } of rows.slice(0, MAX_REFERENCES)) {
    let f = files.at(-1);
    if (f === undefined || f.path !== path) files.push((f = { path, references: [] }));
    f.references.push(toSymbol(row));
  }
  return { files, truncated: rows.length > MAX_REFERENCES, partial };
}

export interface SymbolsResult {
  path: string;
  blob: string | null;
  /** The symbols at the position (line, and column when given), or every symbol in the file when no line is given. */
  symbols: Symbol[];
}

/**
 * The symbols of a file at a commit: those whose name covers `line`:`col`
 * (1-based) — the symbol under the cursor — or all of them when `line` is
 * absent. A file Forge doesn't parse has none. Indexes the commit first if it isn't.
 */
export async function symbolsAt(deps: CodeDeps, project: string, repo: string, sha: string, path: string, line?: number, col?: number): Promise<SymbolsResult> {
  const p = checkPath(path);
  if (p === "") throw new CodeError(400, "which file?");
  const m = await syncMirror(deps, project, repo);
  const commit = await resolve(deps, project, repo, sha);
  await ensureIndexed(deps, project, repo, commit, Number.POSITIVE_INFINITY);
  needIndexed(deps, project, repo, commit);
  const cf = await filesOf(m.dir, m.git, commit);
  const f = cf.files.find((x) => x.path === p);
  if (f === undefined) return { path: p, blob: null, symbols: [] };
  const rows = deps.db.query<Row, [string]>("SELECT * FROM code_symbols WHERE blob = ? ORDER BY line, col").all(f.blob);
  const at = rows.filter((r) => line === undefined || (r.line === line && (col === undefined || (col >= r.col && col < r.col + r.name.length))));
  return { path: p, blob: f.blob, symbols: at.map(toSymbol) };
}

/** For tests: forget what this process indexed, so the next call starts again from the database. */
export function resetNavState(): void {
  states.clear();
  commitFiles.clear();
}
