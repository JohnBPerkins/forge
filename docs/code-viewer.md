# Code viewer

The code viewer lets the owner browse a project's repos in the app: branches
and tags, directories, files, a search across every repo, and blame. Its git
layer is `src/core/code.ts`. Later tickets add the API, the UI and more to this
page.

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
