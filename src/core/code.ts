/**
 * The code viewer's git layer (backlog Ticket 8): read-only mirrors of a
 * project's repos, and the reads the viewer needs from them — refs, a
 * directory, a file, a search across the project, and blame.
 *
 * Each repo in the project's manifest gets one bare mirror at
 * `~/.forge/code/<owner>__<name>.git` (never mounted), fetched from its URL
 * at most every five minutes unless the caller asks for a refresh, one fetch
 * per repo at a time. Only repos the manifest names are served.
 *
 * Nothing in the mirrored commits runs: git runs with no hooks or fsmonitor,
 * with --no-textconv and --no-ext-diff wherever a command takes them, blobs
 * are read raw with `cat-file blob`, and the mirrors are bare so no smudge
 * filter ever runs. Every rev and path from a caller is checked before it
 * reaches git, and paths always come after `--`. See docs/code-viewer.md.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./db";
import { loadManifest, type RepoSpec } from "./manifest";
import { paths } from "./paths";

/** What a git command printed, and how it ended. */
export interface GitRun {
  stdout: Uint8Array;
  stderr: string;
  /** The exit code, or null when it was killed. */
  code: number | null;
  timedOut: boolean;
  /** stdout reached maxBytes, so only its start is kept. */
  cut: boolean;
}

/** Where tokens come from: src/git/credentials.ts's Credentials. */
export interface TokenSource {
  token(repo: string): Promise<string>;
}

/**
 * Git on the host, passed in because src/core doesn't import src/git. The
 * real one is `hostCodeGit` in src/git/code-git.ts.
 */
export interface CodeGit {
  /** Run git in `cwd`; kill it after `timeoutMs`, or once stdout passes `maxBytes`. */
  run(cwd: string, args: string[], opts?: { timeoutMs?: number; maxBytes?: number; stdin?: string }): Promise<GitRun>;
  /** Run git against the remote `url` with the credential for it (review.ts's fetchPr's: tokenForUrl and tokenEnv). */
  remote(cwd: string, url: string, args: string[], credentials: TokenSource | undefined): Promise<GitRun>;
}

export interface CodeDeps {
  home: string;
  db: Db;
  credentials?: TokenSource | undefined;
  git: CodeGit;
  now?: () => Date;
}

export interface FetchOptions {
  /** Fetch now, even if the mirror was fetched in the last five minutes. */
  refresh?: boolean;
}

export class CodeError extends Error {
  override name = "CodeError";
  constructor(
    readonly status: 400 | 404 | 413 | 502 | 504,
    message: string,
  ) {
    super(message);
  }
}

/** A mirror is fetched again once its last fetch is older than this. */
export const FETCH_TTL_MS = 5 * 60_000;
/** Files above this are shown cut, and not blamed. */
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_FILE_LINES = 20_000;
/** A NUL in this many first bytes makes a file binary. */
export const BINARY_SNIFF_BYTES = 8192;
export const SEARCH_MAX_MATCHES = 500;
export const SEARCH_MAX_PER_FILE = 20;
/** grep and blame are killed after this long. */
export const GIT_TIMEOUT_MS = 10_000;
/** The most of grep's output read from one repo. */
const SEARCH_MAX_BYTES = 4 * 1024 * 1024;
/** A match's line is cut to this many characters. */
const MATCH_TEXT_MAX = 1000;

/** No hooks or fsmonitor. Forge's git never reads user config (git.ts). Defined here because review.ts's isn't exported; nav.ts uses it too. */
export const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const HEADS = "refs/forge/code/heads/";
const TAGS = "refs/forge/code/tags/";
const STAMP = "forge-fetched-at";
const DEFAULT_FILE = "forge-default-branch";

export interface Ref {
  name: string;
  /** The commit it points at (a tag's peeled commit). */
  sha: string;
}

export interface Refs {
  /** The remote's default branch, or null for a repo with no branches. */
  default: string | null;
  branches: Ref[];
  tags: Ref[];
}

export interface TreeEntry {
  name: string;
  /** From the repo's root. */
  path: string;
  /** tree: a directory; blob: a file or symlink; commit: a submodule. */
  type: "tree" | "blob" | "commit";
  mode: string;
  sha: string;
  /** Bytes, for a blob; null otherwise. */
  size: number | null;
}

export interface CodeFile {
  path: string;
  blob: string;
  size: number;
  binary: boolean;
  /** The text, or its start when truncated; absent for a binary file. */
  text?: string;
  truncated: boolean;
}

export interface SearchOptions extends FetchOptions {
  /** The rev to search in each repo, by `owner/name`; a repo not listed is searched at its default branch. */
  revs?: Record<string, string>;
  /** Extended regex instead of a fixed string. */
  regex?: boolean;
  /** Default false: case is ignored. */
  caseSensitive?: boolean;
  /** Only paths matching this glob, e.g. `src/**\/*.ts`. */
  pathGlob?: string;
}

export interface SearchMatch {
  repo: string;
  /** The commit searched. */
  sha: string;
  path: string;
  line: number;
  column: number;
  text: string;
}

export interface SearchResult {
  matches: SearchMatch[];
  /** The 500-match cap was reached. */
  truncated: boolean;
  /** A repo's search was cut short (time or output), so matches may be missing. */
  partial: boolean;
  /** Repos that couldn't be searched, and why. */
  problems: string[];
}

export interface BlameRange {
  /** 1-based lines of the file, inclusive. */
  start: number;
  end: number;
  commit: string;
  author: string;
  /** Unix seconds. */
  authorTime: number;
  summary: string;
}

// ---------------------------------------------------------------- checks

/** Refuse a rev git could read as an option, or that couldn't be one. */
export function checkRev(rev: unknown): string {
  if (typeof rev !== "string" || rev === "" || rev.length > 256) throw new CodeError(400, "a rev is a branch, tag or commit");
  if (rev.startsWith("-")) throw new CodeError(400, `refusing rev "${rev}": it starts with "-"`);
  if (/[\0\n\r]/.test(rev)) throw new CodeError(400, "a rev can't hold NUL or a line break");
  return rev;
}

/** Refuse an absolute path, one containing "..", or a NUL. "" is the repo's root. Trailing slashes are dropped. */
export function checkPath(path: unknown): string {
  if (typeof path !== "string") throw new CodeError(400, "a path is text");
  if (path.includes("\0")) throw new CodeError(400, "a path can't hold NUL");
  if (path.startsWith("/")) throw new CodeError(400, `refusing absolute path "${path}"`);
  if (path.includes("..")) throw new CodeError(400, `refusing path "${path}": it contains ".."`);
  return path.replace(/\/+$/, "");
}

// ---------------------------------------------------------------- mirrors

interface Mirror {
  dir: string;
  spec: RepoSpec;
  git: CodeGit;
}

const inflight = new Map<string, Promise<Mirror>>();

/** The repo's manifest entry; anything the project's manifest doesn't name is a 404. */
function repoSpec(home: string, project: string, repo: string): RepoSpec {
  let spec: RepoSpec | undefined;
  try {
    spec = loadManifest(home, project).repos.find((r) => r.name === repo);
  } catch {
    throw new CodeError(404, `no project "${project}"`);
  }
  if (spec === undefined) throw new CodeError(404, `${repo} isn't a repo of project ${project}`);
  return spec;
}

const mirrorPath = (home: string, repo: string) => join(paths(home).code, `${repo.replace("/", "__")}.git`);

function lastFetch(dir: string): number | null {
  try {
    const n = Number(readFileSync(join(dir, STAMP), "utf8"));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** stdout of a git run that must succeed. */
function must(r: GitRun, what: string): string {
  if (r.code !== 0) throw new Error(`${what}: ${r.timedOut ? "timed out" : r.stderr.trim() || `exited ${r.code}`}`);
  return decoder.decode(r.stdout);
}

async function fetchInto(deps: CodeDeps, dir: string, spec: RepoSpec): Promise<void> {
  const root = paths(deps.home).code;
  try {
    if (!existsSync(dir)) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      chmodSync(root, 0o700);
      must(await deps.git.run(root, ["init", "--bare", "--quiet", dir]), "git init");
      chmodSync(dir, 0o700);
    }
    must(await deps.git.remote(dir, spec.url, [...SAFE, "fetch", "--quiet", "--prune", "--no-tags", spec.url, `+refs/heads/*:${HEADS}*`, `+refs/tags/*:${TAGS}*`], deps.credentials), "git fetch");
    const head = must(await deps.git.remote(dir, spec.url, [...SAFE, "ls-remote", "--symref", spec.url, "HEAD"], deps.credentials), "git ls-remote");
    const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head);
    writeFileSync(join(dir, DEFAULT_FILE), m?.[1] ?? "");
  } catch (e) {
    throw new CodeError(502, `couldn't fetch ${spec.name}: ${(e as Error).message}`);
  }
  writeFileSync(join(dir, STAMP), String((deps.now ?? (() => new Date()))().getTime()));
}

/**
 * The repo's mirror, fetched first if its last fetch is older than five
 * minutes or `refresh` is set. While a fetch of a repo runs, every caller
 * gets that same fetch's promise.
 */
export function syncMirror(deps: CodeDeps, project: string, repo: string, opts: FetchOptions = {}): Promise<Mirror> {
  let spec: RepoSpec;
  try {
    spec = repoSpec(deps.home, project, repo);
  } catch (e) {
    return Promise.reject(e);
  }
  const dir = mirrorPath(deps.home, spec.name);
  const running = inflight.get(dir);
  if (running !== undefined) return running;
  const last = lastFetch(dir);
  const now = (deps.now ?? (() => new Date()))().getTime();
  if (opts.refresh !== true && last !== null && now - last < FETCH_TTL_MS) return Promise.resolve({ dir, spec, git: deps.git });
  const p = fetchInto(deps, dir, spec)
    .then(() => ({ dir, spec, git: deps.git }))
    .finally(() => inflight.delete(dir));
  inflight.set(dir, p);
  return p;
}

// ---------------------------------------------------------------- reads

async function revParse(m: Mirror, rev: string): Promise<string | null> {
  const r = await m.git.run(m.dir, [...SAFE, "rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], { timeoutMs: GIT_TIMEOUT_MS });
  const out = text(r).trim();
  return r.code === 0 && /^[0-9a-f]{40,64}$/.test(out) ? out : null;
}

/** A caller's rev as a full commit sha: a branch, then a tag, then anything else git reads as a commit. */
async function resolveIn(m: Mirror, rev: unknown): Promise<string> {
  const r = checkRev(rev);
  for (const c of [`${HEADS}${r}`, `${TAGS}${r}`, r]) {
    const sha = await revParse(m, c);
    if (sha !== null) return sha;
  }
  throw new CodeError(404, `no commit "${r}" in ${m.spec.name}`);
}

const decoder = new TextDecoder();
const text = (r: GitRun) => decoder.decode(r.stdout);

function defaultBranch(dir: string, branches: Ref[]): string | null {
  let named = "";
  try {
    named = readFileSync(join(dir, DEFAULT_FILE), "utf8").trim();
  } catch {}
  const names = branches.map((b) => b.name);
  if (names.includes(named)) return named;
  return ["main", "master"].find((n) => names.includes(n)) ?? names[0] ?? null;
}

async function readRefs(m: Mirror): Promise<Refs> {
  const out = must(await m.git.run(m.dir, [...SAFE, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(*objectname)", "refs/forge/code/"], { timeoutMs: GIT_TIMEOUT_MS }), "git for-each-ref");
  const branches: Ref[] = [];
  const tags: Ref[] = [];
  for (const line of out.split("\n")) {
    const [ref, sha, peeled] = line.split("\0");
    if (ref === undefined || sha === undefined) continue;
    if (ref.startsWith(HEADS)) branches.push({ name: ref.slice(HEADS.length), sha });
    else if (ref.startsWith(TAGS)) tags.push({ name: ref.slice(TAGS.length), sha: peeled !== undefined && peeled !== "" ? peeled : sha });
  }
  return { default: defaultBranch(m.dir, branches), branches, tags };
}

/** A repo's branches and tags with their commits, and its default branch. */
export async function refs(deps: CodeDeps, project: string, repo: string, opts: FetchOptions = {}): Promise<Refs> {
  return readRefs(await syncMirror(deps, project, repo, opts));
}

/** A branch, tag or commit of the repo as its full commit sha. */
export async function resolve(deps: CodeDeps, project: string, repo: string, rev: string, opts: FetchOptions = {}): Promise<string> {
  return resolveIn(await syncMirror(deps, project, repo, opts), rev);
}

function parseLsTree(out: string, parent: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const rec of out.split("\0")) {
    const m = /^(\d+) (tree|blob|commit) ([0-9a-f]+) +(-|\d+)\t(.*)$/s.exec(rec);
    if (m === null) continue;
    const [, mode, type, sha, size, p] = m;
    const name = p!.slice(p!.lastIndexOf("/") + 1);
    entries.push({ name, path: parent === "" ? name : `${parent}/${name}`, type: type as TreeEntry["type"], mode: mode!, sha: sha!, size: size === "-" ? null : Number(size) });
  }
  return entries;
}

/** The entry at `path` in commit `sha`, or a 404. */
async function entryAt(m: Mirror, sha: string, path: string): Promise<TreeEntry> {
  const out = must(await m.git.run(m.dir, [...SAFE, "--literal-pathspecs", "ls-tree", "-z", "--long", "--full-tree", sha, "--", path], { timeoutMs: GIT_TIMEOUT_MS }), "git ls-tree");
  const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const e = parseLsTree(out, parent).find((x) => x.path === path);
  if (e === undefined) throw new CodeError(404, `no "${path}" at ${sha.slice(0, 12)} in ${m.spec.name}`);
  return e;
}

const byName = (a: TreeEntry, b: TreeEntry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** One level of a directory at a commit ("" for the root): directories first, then files, each by name. */
export async function tree(deps: CodeDeps, project: string, repo: string, sha: string, dir = "", opts: FetchOptions = {}): Promise<TreeEntry[]> {
  const d = checkPath(dir);
  const m = await syncMirror(deps, project, repo, opts);
  const commit = await resolveIn(m, sha);
  let treeSha = `${commit}^{tree}`;
  if (d !== "") {
    const e = await entryAt(m, commit, d);
    if (e.type !== "tree") throw new CodeError(404, `"${d}" isn't a directory`);
    treeSha = e.sha;
  }
  const entries = parseLsTree(must(await m.git.run(m.dir, [...SAFE, "ls-tree", "-z", "--long", treeSha], { timeoutMs: GIT_TIMEOUT_MS }), "git ls-tree"), d);
  const dirs = entries.filter((e) => e.type === "tree").sort(byName);
  const files = entries.filter((e) => e.type !== "tree").sort(byName);
  return [...dirs, ...files];
}

/** A blob's start, up to `max` bytes. */
async function readBlob(m: Mirror, blob: string, max: number): Promise<GitRun> {
  const r = await m.git.run(m.dir, [...SAFE, "cat-file", "blob", blob], { maxBytes: max, timeoutMs: GIT_TIMEOUT_MS });
  if (r.timedOut) throw new CodeError(504, "reading the file took too long");
  if (r.code !== null && r.code !== 0) throw new CodeError(404, `couldn't read blob ${blob}: ${r.stderr.trim()}`);
  return r;
}

/** A file at a commit: its text, cut above 1 MB or 20,000 lines, or just its size if it's binary. */
export async function file(deps: CodeDeps, project: string, repo: string, sha: string, path: string, opts: FetchOptions = {}): Promise<CodeFile> {
  const p = checkPath(path);
  if (p === "") throw new CodeError(400, "which file?");
  const m = await syncMirror(deps, project, repo, opts);
  const commit = await resolveIn(m, sha);
  const e = await entryAt(m, commit, p);
  if (e.type !== "blob") throw new CodeError(404, `"${p}" isn't a file`);
  const size = e.size ?? 0;
  const r = await readBlob(m, e.sha, MAX_FILE_BYTES);
  const bytes = r.stdout;
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { path: p, blob: e.sha, size, binary: true, truncated: false };
  let truncated = r.cut || size > MAX_FILE_BYTES;
  let body = decoder.decode(bytes);
  // Cut at a whole line when the bytes ran out mid-way.
  if (truncated && body.includes("\n")) body = body.slice(0, body.lastIndexOf("\n") + 1);
  let n = 0;
  for (let i = body.indexOf("\n"); i !== -1; i = body.indexOf("\n", i + 1)) {
    if (++n === MAX_FILE_LINES) {
      if (i + 1 < body.length) {
        body = body.slice(0, i + 1);
        truncated = true;
      }
      break;
    }
  }
  return { path: p, blob: e.sha, size, binary: false, text: body, truncated };
}

/**
 * Search every repo of a project at a commit each (its default branch unless
 * `revs` names one): a fixed string unless `regex`, case ignored unless
 * `caseSensitive`. At most 500 matches in all and 20 per file; a repo whose
 * grep takes over ten seconds is cut short and the result marked partial.
 */
export async function search(deps: CodeDeps, project: string, query: string, opts: SearchOptions = {}): Promise<SearchResult> {
  if (typeof query !== "string" || query === "" || query.length > 1000) throw new CodeError(400, "search for 1 to 1000 characters");
  if (/[\0\n\r]/.test(query)) throw new CodeError(400, "a search can't hold NUL or a line break");
  let glob: string | null = null;
  if (opts.pathGlob !== undefined && opts.pathGlob !== "") glob = checkPath(opts.pathGlob);
  let repos: string[];
  try {
    repos = loadManifest(deps.home, project).repos.map((r) => r.name);
  } catch {
    throw new CodeError(404, `no project "${project}"`);
  }
  for (const name of Object.keys(opts.revs ?? {})) {
    if (!repos.includes(name)) throw new CodeError(404, `${name} isn't a repo of project ${project}`);
  }
  const out: SearchResult = { matches: [], truncated: false, partial: false, problems: [] };
  for (const repo of repos) {
    if (out.matches.length >= SEARCH_MAX_MATCHES) {
      out.truncated = true;
      break;
    }
    let m: Mirror;
    let sha: string;
    try {
      m = await syncMirror(deps, project, repo, opts);
      const rev = opts.revs?.[repo] ?? (await readRefs(m)).default;
      if (rev === null) {
        out.problems.push(`${repo}: no branches`);
        continue;
      }
      sha = await resolveIn(m, rev);
    } catch (e) {
      if (e instanceof CodeError && e.status === 400) throw e;
      out.problems.push(`${repo}: ${(e as Error).message}`);
      continue;
    }
    const args = [...SAFE, "grep", "-z", "-n", "--column", "-I", "--no-textconv", "--no-color", "--full-name", opts.regex === true ? "-E" : "-F", ...(opts.caseSensitive === true ? [] : ["-i"]), "-m", String(SEARCH_MAX_PER_FILE), "-e", query, sha, "--", ...(glob === null ? [] : [`:(glob)${glob}`])];
    const r = await m.git.run(m.dir, args, { timeoutMs: GIT_TIMEOUT_MS, maxBytes: SEARCH_MAX_BYTES });
    if (r.timedOut || r.cut) out.partial = true;
    // 1 is "no match"; anything else that isn't a kill is an error, such as a bad regex.
    if (r.code !== null && r.code !== 0 && r.code !== 1) {
      const msg = r.stderr.trim();
      if (opts.regex === true) throw new CodeError(400, `git grep refused the search: ${msg}`);
      out.problems.push(`${repo}: git grep failed: ${msg}`);
      continue;
    }
    const lines = text(r).split("\n");
    // A killed grep's last line may be incomplete.
    if (r.code === null || lines.at(-1) === "") lines.pop();
    const prefix = `${sha}:`;
    for (const line of lines) {
      const [name, ln, col, ...rest] = line.split("\0");
      if (name === undefined || ln === undefined || col === undefined || rest.length === 0) continue;
      if (out.matches.length >= SEARCH_MAX_MATCHES) {
        out.truncated = true;
        break;
      }
      const t = rest.join("\0");
      out.matches.push({ repo, sha, path: name.startsWith(prefix) ? name.slice(prefix.length) : name, line: Number(ln), column: Number(col), text: t.length > MATCH_TEXT_MAX ? t.slice(0, MATCH_TEXT_MAX) : t });
    }
  }
  return out;
}

/** Parse `blame --porcelain` into runs of lines from the same commit. */
export function parseBlame(porcelain: string): BlameRange[] {
  const info = new Map<string, { author: string; authorTime: number; summary: string }>();
  const lines: { line: number; commit: string }[] = [];
  let cur: { commit: string; line: number } | null = null;
  for (const l of porcelain.split("\n")) {
    if (l.startsWith("\t")) {
      if (cur !== null) lines.push({ line: cur.line, commit: cur.commit });
      continue;
    }
    const h = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(l);
    if (h !== null) {
      cur = { commit: h[1]!, line: Number(h[2]) };
      if (!info.has(cur.commit)) info.set(cur.commit, { author: "", authorTime: 0, summary: "" });
      continue;
    }
    if (cur === null) continue;
    const i = info.get(cur.commit)!;
    const sp = l.indexOf(" ");
    const key = sp === -1 ? l : l.slice(0, sp);
    const value = sp === -1 ? "" : l.slice(sp + 1);
    if (key === "author") i.author = value;
    else if (key === "author-time") i.authorTime = Number(value);
    else if (key === "summary") i.summary = value;
  }
  lines.sort((a, b) => a.line - b.line);
  const ranges: BlameRange[] = [];
  for (const { line, commit } of lines) {
    const last = ranges.at(-1);
    if (last !== undefined && last.commit === commit && last.end === line - 1) last.end = line;
    else ranges.push({ start: line, end: line, commit, ...info.get(commit)! });
  }
  return ranges;
}

/** Who last changed each line of a file at a commit, as runs of lines. Files over 1 MB are refused. */
export async function blame(deps: CodeDeps, project: string, repo: string, sha: string, path: string, opts: FetchOptions = {}): Promise<BlameRange[]> {
  const p = checkPath(path);
  if (p === "") throw new CodeError(400, "which file?");
  const m = await syncMirror(deps, project, repo, opts);
  const commit = await resolveIn(m, sha);
  const e = await entryAt(m, commit, p);
  if (e.type !== "blob") throw new CodeError(404, `"${p}" isn't a file`);
  if ((e.size ?? 0) > MAX_FILE_BYTES) throw new CodeError(413, `"${p}" is over ${MAX_FILE_BYTES} bytes, too big to blame`);
  const r = await m.git.run(m.dir, [...SAFE, "blame", "--porcelain", "--no-textconv", commit, "--", p], { timeoutMs: GIT_TIMEOUT_MS });
  if (r.timedOut) throw new CodeError(504, `blaming "${p}" took over ${GIT_TIMEOUT_MS / 1000} s`);
  if (r.code !== 0) throw new CodeError(404, `couldn't blame "${p}": ${r.stderr.trim()}`);
  return parseBlame(text(r));
}
