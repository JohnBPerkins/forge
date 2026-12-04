#!/usr/bin/env bash
# Throwaway: can a template exported as an OCI layout serve as a local kit (oci://), with Docker Hub blocked? Never merged.
set -u
W="$RUNNER_TEMP/ws"; mkdir -p "$W"
hr() { echo; echo "=================== $* ==================="; }
hr "build as OCI layouts"
docker buildx create --use --name ocib --driver docker-container > /dev/null
for t in agent check; do
  docker buildx build --progress=plain -f exp/$t.dockerfile --output "type=oci,dest=$RUNNER_TEMP/$t-oci,tar=false" exp 2>&1 | grep -E '^#[0-9]+ [0-9.]+ |ERROR' | grep -vE 'Reading database|Selecting|Preparing|Unpacking|Setting up|Processing' | tail -12
  echo "--- $t layout:"; ls "$RUNNER_TEMP/$t-oci"; cat "$RUNNER_TEMP/$t-oci/index.json"; echo
done
hr "block Docker Hub before sbx touches anything"
echo "0.0.0.0 registry-1.docker.io auth.docker.io index.docker.io registry.hub.docker.com production.cloudflare.docker.com docker.io hub.docker.com dhi.io" | sudo tee -a /etc/hosts > /dev/null
curl -sS -m 5 https://registry-1.docker.io/v2/ -o /dev/null && echo "STILL REACHABLE" || echo "docker hub blocked"
try() { # name, then create args
  local n=$1; shift
  hr "create $n: $*"
  sbx -D --no-input create --name "$n" --no-progress "$@" > "$RUNNER_TEMP/$n.log" 2>&1; local c=$?; echo "create exit $c"
  grep -inE 'manifest|registry|docker\.io|pull|resolv|fetch|kit|oci|error' "$RUNNER_TEMP/$n.log" | head -12
  [ $c -ne 0 ] && return
  sbx --no-input exec -w "$W" "$n" -- bash -c 'id; command -v sudo || echo "no sudo"; command -v claude && claude --version; command -v bun gitleaks; ls ~/.claude 2>&1 | head -3; touch '"$W"'/x && echo "can write mount"'
  echo "exec exit $?"
  sbx rm --force "$n" > /dev/null
}
try o-agent "oci://$RUNNER_TEMP/agent-oci" "$W"
try o-check "oci://$RUNNER_TEMP/check-oci" "$W"
try o-agent-never --pull never "oci://$RUNNER_TEMP/agent-oci" "$W"
hr "kit.shortcuts to oci://"
sbx settings set kit.shortcuts.claude "oci://$RUNNER_TEMP/agent-oci"
try s-agent claude "$W"
hr "second create of the same oci:// kit"
try o-agent2 "oci://$RUNNER_TEMP/agent-oci" "$W"
hr "template ls"; sbx template ls --all --no-trunc; sbx template ls --json | head -c 1500; echo
