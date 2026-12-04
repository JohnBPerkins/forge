#!/usr/bin/env bash
# Throwaway: can sbx take kits from a registry on 127.0.0.1, with Docker Hub blocked? Never merged.
set -u
W="$RUNNER_TEMP/ws"; mkdir -p "$W"
hr() { echo; echo "=================== $* ==================="; }
hr "local registry and images"
docker run -d --name reg -p 127.0.0.1:5000:5000 registry:2 > /dev/null && echo "registry up"
for t in agent check; do
  docker buildx build -q --load -f exp/$t.dockerfile -t 127.0.0.1:5000/forge-$t:exp exp > /dev/null && echo "built $t"
  docker push -q 127.0.0.1:5000/forge-$t:exp
done
AGENT=127.0.0.1:5000/forge-agent@$(docker buildx imagetools inspect 127.0.0.1:5000/forge-agent:exp --format '{{json .Manifest}}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["digest"])')
CHECK=127.0.0.1:5000/forge-check@$(docker buildx imagetools inspect 127.0.0.1:5000/forge-check:exp --format '{{json .Manifest}}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["digest"])')
echo "AGENT=$AGENT"; echo "CHECK=$CHECK"
curl -s http://127.0.0.1:5000/v2/_catalog; echo
hr "block Docker Hub"
echo "0.0.0.0 registry-1.docker.io auth.docker.io index.docker.io registry.hub.docker.com production.cloudflare.docker.com docker.io hub.docker.com dhi.io" | sudo tee -a /etc/hosts > /dev/null
curl -sS -m 5 https://registry-1.docker.io/v2/ -o /dev/null && echo "STILL REACHABLE" || echo "docker hub blocked"
try() { # name, then create args
  local n=$1; shift
  hr "create $n: $*"
  sbx -D --no-input create --name "$n" --no-progress "$@" > "$RUNNER_TEMP/$n.log" 2>&1; local c=$?; echo "create exit $c"
  grep -inE 'manifest|registry|pull|resolv|fetch|kit|error|http' "$RUNNER_TEMP/$n.log" | head -12
  [ $c -ne 0 ] && return
  sbx --no-input exec -w "$W" "$n" -- bash -c 'id; command -v sudo || echo "no sudo"; command -v claude && claude --version; ls ~/.claude 2>&1 | head -4; touch '"$W"'/x && echo "can write mount"; curl -s -o /dev/null -w "api.anthropic.com: %{http_code}\n" https://api.anthropic.com/ ; curl -s -o /dev/null -w "example.com: %{http_code}\n" https://example.com/'
  echo "exec exit $?"
  sbx rm --force "$n" > /dev/null
}
try before-allow "$AGENT" "$W"
hr "allow the local registry as a kit source"
sbx settings set kit.allowedSources '["docker.io/","dhi.io/","127.0.0.1:5000/"]'
try l-agent "$AGENT" "$W"
try l-check "$CHECK" "$W"
try l-agent2 "$AGENT" "$W"
hr "registry log (what sbx asked for)"
docker logs reg 2>&1 | grep -oE '"(GET|HEAD) [^"]*"' | sort | uniq -c | head -20
