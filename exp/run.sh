#!/usr/bin/env bash
# Throwaway: find out how sbx uses local templates. Never merged.
set -u
W="$RUNNER_TEMP/ws"; mkdir -p "$W"
hr() { echo; echo "=================== $* ==================="; }
hr versions; sbx version; docker version --format '{{.Server.Version}}'
hr "create help"; sbx create --help
hr "template help"; sbx template --help; sbx template load --help
hr "build agent image"; docker buildx build --progress=plain --load -f exp/agent.dockerfile -t forge-agent:exp exp 2>&1 | tail -80
hr "build check image"; docker buildx build --progress=plain --load -f exp/check.dockerfile -t forge-check:exp exp 2>&1 | tail -60
hr "save and load"; docker image save forge-agent:exp -o "$RUNNER_TEMP/agent.tar"; docker image save forge-check:exp -o "$RUNNER_TEMP/check.tar"; ls -la "$RUNNER_TEMP"/*.tar
sbx template load "$RUNNER_TEMP/agent.tar"; echo "load agent exit $?"
sbx template load "$RUNNER_TEMP/check.tar"; echo "load check exit $?"
sbx template ls --all --no-trunc
try() { # name kit template
  hr "create $1 ($2 with -t $3, --pull never), debug"
  sbx -D --no-input create --name "$1" --pull never -t "$3" --no-progress "$2" "$W" > "$RUNNER_TEMP/$1.log" 2>&1; echo "create exit $?"
  grep -inE 'manifest|registry|docker\.io|pull|resolv|fetch|http' "$RUNNER_TEMP/$1.log" | head -40
  echo "--- tail of debug log"; tail -15 "$RUNNER_TEMP/$1.log"
  hr "inside $1"
  sbx --no-input exec -w "$W" "$1" -- bash -c 'id; whoami; echo PATH=$PATH; command -v sudo && (sudo -n true; echo "sudo -n exit $?") || echo "no sudo"; command -v claude && claude --version; ls -la /etc/claude-code 2>&1; touch '"$W"'/x && echo "can write mount"; echo hi > /etc/forge-test 2>&1 || echo "cannot write /etc"'
  echo "exec exit $?"
  sbx rm --force "$1"
}
try t-agent claude forge-agent:exp
try t-check shell forge-check:exp
hr "second create of the agent template, to see if it fetches again"
try t-agent2 claude forge-agent:exp
hr "the plain kits, for comparison"
sbx -D --no-input create --name t-plain --no-progress shell "$W" > "$RUNNER_TEMP/plain.log" 2>&1; echo "plain create exit $?"
grep -inE 'manifest|registry|docker\.io|pull|resolv|fetch' "$RUNNER_TEMP/plain.log" | head -20
sbx --no-input exec "t-plain" -- bash -c 'id; command -v sudo; sudo -n true; echo "sudo exit $?"'
sbx rm --force t-plain
hr "images sbx knows"; sbx template ls --all --no-trunc
