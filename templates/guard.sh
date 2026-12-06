#!/bin/bash
# Forge's PreToolUse hook for Claude Code (installed by forge-agent.dockerfile,
# wired in by managed-settings.json). Exit 2 blocks the tool call, and Claude
# sees the message. It blocks:
# - git push: Forge pushes the branch itself, after its own checks;
# - edits under .github/workflows/: agents can't change CI (AGENTS.md rule 5),
#   unless Forge set FORGE_ALLOW_CI=1 for a ticket the owner approved to (Phase 4
#   task 17; Forge's CI guard and push credential decide either way);
# - reads of credential files;
# - file edits outside the run folder: $FORGE_RUN_DIR, which Forge sets when it
#   starts Claude Code (the agent can't change it: its shell commands run as
#   children), or, without it, the directory Claude Code is in now.
# This is a second line: the sandbox holds no GitHub credential, and Forge's
# checks run outside it either way.
set -u
block() { echo "Forge blocks this: $1" >&2; exit 2; }
# An absolute path with . and .. resolved, without touching the filesystem.
norm() {
  local p=$1 part out=()
  [[ $p == /* ]] || p="${cwd%/}/$p"
  IFS=/ read -ra parts <<< "$p"
  for part in "${parts[@]}"; do
    case $part in
      '' | .) ;;
      ..) [ ${#out[@]} -gt 0 ] && unset 'out[${#out[@]}-1]' ;;
      *) out+=("$part") ;;
    esac
  done
  [ ${#out[@]} -eq 0 ] && echo / || printf '/%s' "${out[@]}"
}
command -v jq > /dev/null || block "its guard can't run (no jq)"
in=$(cat)
tool=$(jq -r '.tool_name // ""' <<< "$in")
cwd=$(jq -r '.cwd // ""' <<< "$in")
# Not the current directory: an agent that has cd'd into a repo still writes .forge/result.json in the run folder.
root=${FORGE_RUN_DIR:-$cwd}
SECRETS='(\.claude/\.credentials\.json|\.git-credentials|\.netrc|(^|/)\.ssh(/|$)|\.docker/config\.json|\.config/gh(/|$)|/proc/[^[:space:]]*/environ)'
case "$tool" in
  Bash)
    cmd=$(jq -r '.tool_input.command // ""' <<< "$in")
    grep -qE '(^|[^[:alnum:]_.-])git([[:space:]][^|;&]*)?[[:space:]]push([[:space:]]|$)' <<< "$cmd" && block "git push. Commit your work; Forge pushes the branch after its checks."
    grep -qE "$SECRETS" <<< "$cmd" && block "reading credential files."
    [ "${FORGE_ALLOW_CI:-}" != 1 ] && grep -qE '\.github/workflows' <<< "$cmd" && grep -qE '(>|\btee\b|\bcp\b|\bmv\b|\brm\b|\bsed[[:space:]]+-i|\btouch\b|\bmkdir\b|\binstall\b|\bln\b|\bgit[[:space:]]+(add|rm|mv|checkout|restore))' <<< "$cmd" && block "changing CI workflows (.github/workflows/)."
    ;;
  Edit|Write|MultiEdit|NotebookEdit)
    f=$(jq -r '.tool_input.file_path // .tool_input.notebook_path // ""' <<< "$in")
    abs=$(norm "$f")
    [ "${FORGE_ALLOW_CI:-}" != 1 ] && case "$abs" in */.github/workflows/*) block "changing CI workflows (.github/workflows/)." ;; esac
    case "$abs" in "${root%/}"/*) ;; *) block "writing outside the run folder (${root:-unknown})." ;; esac
    ;;
  Read|Grep|Glob)
    p=$(jq -r '.tool_input.file_path // .tool_input.path // ""' <<< "$in")
    grep -qE "$SECRETS" <<< "$p" && block "reading credential files."
    ;;
esac
exit 0
