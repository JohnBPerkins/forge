# Code viewer

The code viewer lets the owner browse a project's repos in the app: branches
and tags, directories, files, a search across every repo, and blame. Its git
layer is `src/core/code.ts`, its API `src/server/code.ts`, and its screen
`src/app/code.tsx`; its navigation index (definitions and references) is
`src/core/nav.ts`. Later tickets add navigation to the screen, blame and links
from the rest of the app.

## Where the code comes from

Forge keeps its own read-only mirror of each repo named in a project's
manifest: one bare repo per repo at `~/.forge/code/<owner>__<name>.git` (for
example `you/site` is `~/.forge/code/you__site.git`). The folder and each
mirror are mode 0700, and a mirror is made the first time it's needed.

- **Never mounted.** The mirrors sit in the control folder, which no sandbox
  ever sees (rule 2 in AGENTS.md). They're not run folders, and nothing reads
  from a run folder to show code: an agent can't change what the viewer shows.
- **Only the manifest's repos.** A project's code can only be read for repos
  its manifest (`control/projects/<project>.yaml`) names. Any other repo, or an
  unknown project, is a 404 (`CodeError`), and no mirror is made for it.
- **Fetching.** Mirrors fetch from the repo's manifest URL with the same
  credential the diff viewer uses (`tokenForUrl` and `tokenEnv`: a token
  only for github.com https URLs, passed in git's environment, never in argv or
  a file). The refspecs are `+refs/heads/*:refs/forge/code/heads/*` and
  `+refs/tags/*:refs/forge/code/tags/*`, with `--prune` and `--no-tags`, so a
  deleted branch disappears and nothing lands outside `refs/forge/code/`. The
  default branch comes from `git ls-remote --symref <url> HEAD`.
- **When.** A mirror is fetched when its last fetch is older than 5 minutes,
  or when the caller asks for a refresh. One fetch per repo runs at a time:
  callers that arrive while it runs wait for that same fetch.

`src/core` doesn't import `src/git`, so the functions take the host git as a
dependency (`CodeDeps.git`); `hostCodeGit` in `src/git/code-git.ts` is the
real one.

## Safety

Nothing in a mirrored commit runs, and nothing a caller sends reaches git as an
option.

- Every command runs with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`,
  and Forge's git never reads `~/.gitconfig` or `/etc/gitconfig`
  (`src/git/git.ts`), so no alias, hook, credential helper or user setting
  applies.
- `--no-textconv` / `--no-ext-diff` wherever a command takes them: `git grep`
  and `git blame` get `--no-textconv`.
- Files are read with `git cat-file blob <sha>`, never with `--textconv` or
  `--filters`. The mirrors are bare, with no working tree, so no smudge or
  clean filter ever runs.
- Revs: refused if they start with `-` (such as `--upload-pack=…`), or hold a
  NUL or a line break, then checked with
  `git rev-parse --verify --end-of-options <rev>^{commit}`. A rev is looked up
  as a branch, then a tag, then anything git reads as a commit; every other
  command gets the full commit sha that comes back.
- Paths: refused if absolute, if they contain `..`, or if they hold a NUL.
  They always come after `--` (and `ls-tree` runs with `--literal-pathspecs`).
  A search's path glob gets the same checks, then becomes a `:(glob)` pathspec.

## Limits

| What | Limit |
| --- | --- |
| Fetch | at most every 5 minutes per repo unless refreshed; one at a time |
| File | 1 MB or 20,000 lines; above either, the start is returned (cut at a whole line) with `truncated: true` |
| Binary | a NUL in the first 8 KB: no text is returned |
| Search | 500 matches in all, 20 per file; `truncated: true` when the 500 cap is hit |
| Search time | each repo's `git grep` is killed after 10 s (or past 4 MB of output); the result says `partial: true` |
| Blame | files over 1 MB are refused (413); `git blame` is killed after 10 s (504) |

## Functions

All take `{ home, db, credentials?, git }` and an optional `{ refresh }`.

- `refs(project, repo)`: branches and tags with their commits (a tag's peeled
  commit), and the default branch.
- `resolve(project, repo, rev)`: the full commit sha.
- `tree(project, repo, sha, dir)`: one level of a directory from
  `ls-tree -z --long`, as name, path, type (`tree`, `blob` or `commit` for a
  submodule), mode, sha and size. Directories first, then files, each sorted.
- `file(project, repo, sha, path)`: `{ path, blob, size, binary, text?, truncated }`.
- `search(project, query, { revs?, regex?, caseSensitive?, pathGlob? })`:
  `git grep -z -n --column -I --no-textconv` at one commit per repo (its
  default branch unless `revs` names one), over every repo of the project. A
  fixed string (`-F`) unless `regex` (extended, `-E`); case is ignored unless
  `caseSensitive`.
- `blame(project, repo, sha, path)`: `blame --porcelain --no-textconv`, as
  ranges of lines `{ start, end, commit, author, authorTime, summary }`.

## Navigation

Go to definition and find references (Ticket 33): `src/core/nav.ts`, served by
`src/server/code.ts`.

### Decision: tree-sitter, not language servers

The spec left open whether navigation comes from language servers (tsserver,
pyright, gopls) or from tree-sitter. It's **tree-sitter**:

- **Language servers would run untrusted code on Forge's machine.** They'd run
  outside any sandbox, against code agents wrote. tsserver loads tsconfig
  plugins, and gopls runs `go list` and build tooling, so either would execute
  what's in the repo. That goes against rule 4 (checks run in Forge's process
  without trusting what an agent wrote) and against this viewer's own rule that
  nothing in a mirrored commit runs.
- **They need a checkout plus installed dependencies for every ref.** The
  mirrors are bare, and installing dependencies would run install scripts.
- **They're heavy to keep running** across many repos and branches.

tree-sitter parses blobs from the bare mirror in-process, in WebAssembly, with
no checkout and nothing executed. Its results are **approximate**: a definition
is found by its name (and shown with its scope), not by type, so `open` finds
every method called `open`, ranked as below. The UI must say so.

### Dependencies

Pinned exactly so every grammar's ABI (14 or 15) loads in the runtime:

| Package | Version | Why |
| --- | --- | --- |
| `web-tree-sitter` | 0.27.3 | the tree-sitter runtime in WebAssembly: parses in-process, with no native addon |
| `tree-sitter-typescript` | 0.23.2 | `.ts`/`.mts`/`.cts` and `.tsx`, with prebuilt `tree-sitter-typescript.wasm` and `tree-sitter-tsx.wasm` |
| `tree-sitter-javascript` | 0.25.0 | `.js`/`.jsx`/`.mjs`/`.cjs`, with a prebuilt `.wasm` |
| `tree-sitter-python` | 0.25.0 | `.py`/`.pyi`, with a prebuilt `.wasm` |
| `tree-sitter-go` | 0.25.0 | `.go`, with a prebuilt `.wasm` |

Only the `.wasm` files are used; the packages' native bindings are never loaded,
and Bun doesn't run their install scripts (none is in `trustedDependencies`).
The runtime's `web-tree-sitter.wasm` and each grammar's `.wasm` are imported
with `with { type: "file" }`, read with `Bun.file(path).bytes()` and passed as
`wasmBinary` to `Parser.init` and to `Language.load`, so the compiled binary
needs nothing beside it (`test/core/nav-compiled.test.ts` proves it).

### The index

Tags queries in `src/core/tags/*.scm` (after each grammar's `queries/tags.scm`,
with the doc-comment captures dropped and module-level constants and TS types
added) capture `@name` with `@definition.<kind>` or `@reference.<kind>`. Each
file becomes rows of `code_symbols` (migration 25): name, kind, `def` or `ref`,
1-based line and column of the name, a definition's last line, and its scope
(the enclosing definition, such as a method's class; a Go method's receiver
type). `code_indexed` records each blob parsed, even one with no symbols.

Rows are keyed by **blob sha**, so a file unchanged across commits and branches
is parsed once and shared.

- `indexCommit(project, repo, sha)` lists the commit with `ls-tree -r`, keeps
  regular files with a known extension, and parses only blobs not in
  `code_indexed`, read in batches with `git cat-file --batch`. It yields to
  the event loop between files. Files over 1 MB and binary files are skipped;
  a parse is abandoned after 5 s; at most 20,000 symbols are kept per file.
  It stops at **50,000 source files** per commit and reports `partial`.
- `definitions(project, repo, sha, name, fromPath?)`: the same file first, then
  files `fromPath` imports (TS/JS `./`/`../` imports with or without an
  extension or `index`; Python `from .x import`; Go: its own package's folder
  and folders its import paths end with), then the rest of the repo (same
  language family first), then the project's other repos at their default
  branch. Another repo not yet indexed starts indexing and is listed in
  `pending`. At most 200. Imports are read from the first 64 KB of the file
  only, with patterns that run in linear time, because the file may be one an
  agent wrote to make a regex backtrack and stall the server's event loop.
- `references(project, repo, sha, name)`: grouped by file, by path then line.
  At most 2,000.
- `symbolsAt(project, repo, sha, path, line?, col?)`: the symbols whose name
  covers the position, or every symbol of the file.

### Routes

- `GET /api/code/:project/:repo/symbols?rev=&path=&line=&col=`: the symbols
  under the cursor (all of the file's without `line`).
- `GET /api/code/:project/:repo/definition?rev=&name=&path=`
- `GET /api/code/:project/:repo/references?rev=&name=`

`rev` defaults to the default branch. Each waits up to 300 ms for its commit's
index; while the commit is still indexing it answers `{ indexing: true, sha }`
and indexing goes on in the background, one run per commit at a time however
many callers ask. The client asks again. A failed index is a 502 and is tried
again on the next request.

### Cost

Measured with Bun 1.4.5 on the sandbox's x86-64 machine, from an empty index:

| Fixture | Source files | First index | Rows | Next commit (1 file changed) | Again |
| --- | --- | --- | --- | --- | --- |
| Forge itself | 212 | 1.3 s | 27,371 | — | 5 ms |
| Forge plus vendored `node_modules` (TypeScript, Playwright, …), ten copies each with a distinct header | 6,620 (6,380 parsed, 70 over 1 MB) | 65 s | 1,870,000 (403,613 definitions) | 91 ms, 415 rows | 22 ms |

The large fixture's `state.db` grew to 327 MB, mostly references in big
vendored bundles; a definition lookup there took 19 ms and references to a
common name (`push`, 43 files) 79 ms. The process peaked at 278 MB resident.

## The screen

`src/app/code.tsx`, the `code` view of the app: the Code entry in the sidebar
(and the phone's menu), or Browse code on a project's Rules and limits.

- **Links.** Every state is a hash URL, built and read by the pure
  `codeHref` and `parseCodeHash` in `src/app/code-link.ts`:
  `#/code/<project>/<repo>/<rev>/<path>?L=12-30&q=<search>`. The project, repo
  (`owner/name`, so its slash is `%2F`) and rev are one encoded segment each;
  the path keeps its slashes and each part is encoded, so spaces, `#`, `?` and
  unicode survive. A link may stop early: a project opens its first repo, a
  repo its default branch. `L` is one line (`L=12`) or a range, and is only kept
  with a path. `main.tsx` opens the viewer from the hash on load and on
  `hashchange`; the other views still live only in state. Leaving the viewer
  clears the hash with a new history entry, so Back returns to the code.
- **Picking.** A project, a repo, then a branch or tag, or a pasted commit.
  Fetch asks every repo of the project to fetch now (`POST …/refresh`).
- **Tree.** Loaded a folder at a time as folders open; the folders above an
  opened file open by themselves. The file filter (`t`) matches paths and
  fetches folders not seen yet, a few at a time, up to 400 folders.
- **File.** Highlighted with `src/app/highlight.ts` (shared with the diff
  viewer). Windowed: rows are one fixed height (18px, `ROW`), and only the
  rows on screen plus 60 above and below (`MARGIN`) are drawn, so a 20,000-line
  file costs the same as a short one. `?L=` lines are marked and scrolled a
  third of the way down. Clicking a line number sets `L` to it, and shift-click
  stretches from the first picked line; these replace the history entry rather
  than add one. Binary files and truncated files show a notice.
- **Search** (`/`) runs over every repo of the project: the repo on screen at
  its rev, the others at their default branch. Results are grouped by repo,
  then file, and each opens the file at its line.
- **Keys.** `t` the file filter, `/` the search, Esc closes: a text field, then
  the search, then the filter, then (on a phone) the file.
- **Phone.** The tree and the file take turns filling the screen, as the
  other views' list and detail do; ‹ Files goes back.
- **Navigation** (Ticket 34). The file's symbols come from the navigation
  index's `symbols` route (Ticket 33) and are drawn as `.sym` spans on the
  visible rows, so they show as clickable; a column that doesn't land on the
  name (the index may count bytes) falls back to the nearest whole word.
  Cmd/Ctrl-click or F12 (at the caret) goes to the definition: one answer
  opens straight away, several show a picker of repo, path and line in the
  server's ranked order (this file, imported, this repo, another repo).
  Shift-F12, or Find references in the right-click menu, opens a panel under
  the file with the references grouped by file, previewed from the first 30
  files; opening one updates the hash link. Alt-Left/Right step back and
  forward through these jumps (`visit` and `step`, capped at 100); the hash
  still gives the browser's Back. While a commit indexes the panel says
  "Indexing… (results may be partial)" and asks again after 1 s, 1.5 s, …
  up to 10 s. Results are found by name, and the panel says "by name, not
  type". The pure parts are `src/app/code-nav.ts`; the references reuse the
  search's per-file result list (`FileHits`). Esc closes the panel.

## Blame

Blame (Ticket 35) knows which lines Forge wrote. `GET
/api/code/:project/:repo/blame?rev=&path=` returns `blame`'s ranges, and each
range's commit is looked up with `originsOf` (`src/core/provenance.ts`) in the
`commit_origins` table, for that repo only. A range then carries an `origin`:

- `kind`: `agent`, `epic_merge` or `pr_merge` (below);
- `ticket`: its id, title, state and project;
- `run`: its id, stage and `started_at`, or null;
- `epic`: the ticket's epic (id, title), or, when the ticket is itself an epic
  (its squash-merged PR), the epic with its `children`, whose work the lines
  hold;
- `specTicketId`: whose spec applies, the ticket's own, or its epic's plan when
  only the epic has one;
- `briefRunId`: the run that wrote the ticket's latest brief, or null.

A commit Forge has no record of has `origin: null` and shows its git author,
time and summary, as plain blame does.

### Which sha maps to what

| Kind | The sha | Recorded when | Maps to |
| --- | --- | --- | --- |
| `agent` | each commit an agent made in its sandbox | Forge has run its checks and pushed them to `agent/<id>` | the ticket and the run that made it |
| `epic_merge` | the merge of a child ticket into its epic's branch | the child merges into `agent/<epic>` | the child ticket and its run |
| `pr_merge` | the PR's commit on the default branch: a merge, squash or rebase commit | Forge sees the PR merged on GitHub | the ticket whose PR it was; for an epic, the epic with its children |

One sha can hold several kinds (a fast-forward epic merge is also the agent's
commit); the most specific wins: `agent`, then `epic_merge`, then `pr_merge`.
So with a merge commit or a rebase, the default branch keeps the agent's own
commits and blame names each child ticket. With a squash, only the squash
commit is on the default branch, and its lines name the epic, with a list of
its children.

### The screen

A **Blame** button in the file's header adds a gutter (asked for once, the
first time it's turned on). Consecutive lines from one commit are one group
(`groupBlame` in `src/app/code-blame.ts`). Its first line shows
`#<ticket> <short title>` for Forge's lines or `<author> · <age>` for the
others, and the summary and short sha on hover. Clicking a group opens a card
under the file, "Why is this here". It shows the ticket (title, state, and
whether the lines came from a merge), its epic or children, the run with its
log, the spec (the epic's plan or the ticket's body) and the brief, then the
commit summary, date and sha, and **View the diff**.

Tickets open the way the Usage screen opens them (`openTicket`): a ticket
still on the board opens in its project, and View the diff then shows its PR's
diff viewer. A closed ticket isn't on the board, so its log, spec, brief and
diff unfold inside the card. The diff viewer shows only open PRs, so a merged
ticket's diff there is empty.

## Bundle budget

`test/server/app.test.ts` caps the app's bundle (JS and CSS) at 200,000
bytes. It was 134,875 B before the viewer's screen and is **150,922 B** after
it (JS 124,831 B, CSS 26,091 B), measured on a fresh build with Bun 1.4.5.
Navigation (nav-ui) brought it to **160,861 B** (JS 133,172 B, CSS 27,689 B).
Blame (Ticket 35) brought it to **167,283 B** (JS 138,493 B, CSS 28,790 B).
That leaves about 32 KB for the rest of the viewer: open-from-everywhere runs
`app.test.ts` too. A lazy chunk doesn't help: Bun's
HTML-import bundler inlines `import()` into the one chunk.
