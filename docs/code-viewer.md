# Code viewer

The code viewer lets the owner browse a project's repos in the app: branches
and tags, directories, files, a search across every repo, and blame. Its git
layer is `src/core/code.ts`, its API `src/server/code.ts`, and its screen
`src/app/code.tsx`. Later tickets add navigation, blame and links from the
rest of the app.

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

## Bundle budget

`test/server/app.test.ts` caps the app's bundle (JS and CSS) at 200,000
bytes. It was 134,875 B before the viewer's screen and is **150,922 B** after
it (JS 124,831 B, CSS 26,091 B), measured on a fresh build with Bun 1.4.5.
Navigation (nav-ui) brought it to **160,861 B** (JS 133,172 B, CSS 27,689 B).
That leaves about 39 KB for the rest of the viewer: blame and
open-from-everywhere both run `app.test.ts`. A lazy chunk doesn't help: Bun's
HTML-import bundler inlines `import()` into the one chunk.
