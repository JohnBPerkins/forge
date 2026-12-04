#!/usr/bin/env bash
# Throwaway: can sbx create sandboxes from local templates with Docker Hub unreachable? Never merged.
set -u
W="$RUNNER_TEMP/ws"; mkdir -p "$W"
hr() { echo; echo "=================== $* ==================="; }
hr "wait for Docker Hub's pull limit"
for i in $(seq 1 40); do
  tok=$(curl -s -u "$DOCKER_USER:$DOCKER_TOKEN" "https://auth.docker.io/token?service=registry.docker.io&scope=repository:sbx/shell:pull" | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
  left=$(curl -sI -H "Authorization: Bearer $tok" https://registry-1.docker.io/v2/sbx/shell/manifests/latest | tr -d '\r' | awk -F'[ ;]' 'tolower($1)=="ratelimit-remaining:"{print $2}')
  echo "$(date -u +%H:%M) remaining: ${left:-unknown}"
  [ -n "$left" ] && [ "$left" -ge 6 ] && break
  sleep 60
done
hr "build"; docker buildx build --progress=plain --load -f exp/agent.dockerfile -t forge-agent:exp exp 2>&1 | grep -E '^#[0-9]+ [0-9.]+ |ERROR|error' | tail -30
docker buildx build --progress=plain --load -f exp/check.dockerfile -t forge-check:exp exp 2>&1 | grep -E '^#[0-9]+ [0-9.]+ |ERROR|error' | tail -30
docker image save forge-agent:exp -o "$RUNNER_TEMP/agent.tar"; docker image save forge-check:exp -o "$RUNNER_TEMP/check.tar"
sbx template load "$RUNNER_TEMP/agent.tar"; sbx template load "$RUNNER_TEMP/check.tar"
hr "pin the kits by digest"
sbx settings set kit.shortcuts.claude docker.io/sbx/claude@sha256:deaf44ec0816b1b4fa941210036ed9bce4c74fb449dce1000dc813eb9c69cb99; echo "set claude exit $?"
sbx settings set kit.shortcuts.shell docker.io/sbx/shell@sha256:96a819199bd0cc4002d6baecac047264f664b2567d9b3c2d216b618b166ec36e; echo "set shell exit $?"
sbx settings ls 2>&1 | head -30 || sbx settings --help | head -30
try() { # name kit template
  hr "create $1: $2 with -t $3"
  sbx -D --no-input create --name "$1" --pull never -t "$3" --no-progress "$2" "$W" > "$RUNNER_TEMP/$1.log" 2>&1; local c=$?; echo "create exit $c"
  grep -inE 'manifest|registry|docker\.io|pull|resolv|fetch|kit|429' "$RUNNER_TEMP/$1.log" | head -20
  [ $c -ne 0 ] && { tail -10 "$RUNNER_TEMP/$1.log"; return; }
  sbx --no-input exec -w "$W" "$1" -- bash -c 'id; command -v sudo && sudo -n true; echo "sudo: $?"; command -v claude && claude --version; ls -la /etc/claude-code 2>&1; ls -la ~/.claude 2>&1 | head; touch '"$W"'/x && echo "can write mount"; echo hi > /etc/forge-test 2>/dev/null && echo "CAN write /etc" || echo "cannot write /etc"'
  echo "exec exit $?"
  sbx --no-input exec -u root "$1" -- bash -c 'id; mkdir -p /etc/claude-code && echo "{}" > /etc/claude-code/x.json && echo "root exec can write /etc"'
  echo "root exec exit $?"
  sbx rm --force "$1"
}
hr "with Docker Hub reachable (fills the kit cache)"
try w-agent claude forge-agent:exp
try w-check shell forge-check:exp
hr "block Docker Hub"
echo "0.0.0.0 registry-1.docker.io auth.docker.io index.docker.io registry.hub.docker.com production.cloudflare.docker.com docker.io hub.docker.com" | sudo tee -a /etc/hosts
curl -sS -m 5 https://registry-1.docker.io/v2/ -o /dev/null && echo "STILL REACHABLE" || echo "docker hub blocked"
try b-agent claude forge-agent:exp
try b-check shell forge-check:exp
hr "blocked, without -t (the kits' own images)"
sbx -D --no-input create --name b-plain --no-progress shell "$W" > "$RUNNER_TEMP/plain.log" 2>&1; echo "plain exit $?"; tail -5 "$RUNNER_TEMP/plain.log"; sbx rm --force b-plain
