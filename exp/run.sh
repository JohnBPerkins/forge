#!/usr/bin/env bash
# Throwaway: can sbx take kits from a registry on 127.0.0.1, with Docker Hub blocked? Never merged.
set -u
W="$RUNNER_TEMP/ws"; mkdir -p "$W"
hr() { echo; echo "=================== $* ==================="; }
hr "a CA-signed cert for 127.0.0.1, trusted by the machine, before sbx starts"
C="$RUNNER_TEMP/tls"; mkdir -p "$C"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$C/key.pem" -out "$C/cert.pem" -days 2 -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" 2>/dev/null
sudo cp "$C/cert.pem" /usr/local/share/ca-certificates/forge-test.crt && sudo update-ca-certificates 2>&1 | tail -1
sudo mkdir -p /etc/docker/certs.d/127.0.0.1:5000 && sudo cp "$C/cert.pem" /etc/docker/certs.d/127.0.0.1:5000/ca.crt
echo "$DOCKER_TOKEN" | sbx login --username "$DOCKER_USER" --password-stdin > /dev/null && sbx policy init deny-all > /dev/null && echo "sbx signed in"
hr "local TLS registry and images"
docker run -d --name reg -p 127.0.0.1:5000:5000 -v "$C:/certs" -e REGISTRY_HTTP_TLS_CERTIFICATE=/certs/cert.pem -e REGISTRY_HTTP_TLS_KEY=/certs/key.pem registry:2 > /dev/null && sleep 2 && echo "registry up"
curl -s https://127.0.0.1:5000/v2/ -o /dev/null -w "https check: %{http_code}\n"
for t in agent check; do
  docker buildx build -q --load -f exp/$t.dockerfile -t 127.0.0.1:5000/forge-$t:exp exp > /dev/null && echo "built $t"
  docker push -q 127.0.0.1:5000/forge-$t:exp
done
dig() { curl -sI -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json' "https://127.0.0.1:5000/v2/$1/manifests/exp" | tr -d '\r' | awk 'tolower($1)=="docker-content-digest:"{print $2}'; }
AGENT=127.0.0.1:5000/forge-agent@$(dig forge-agent)
CHECK=127.0.0.1:5000/forge-check@$(dig forge-check)
echo "AGENT=$AGENT"; echo "CHECK=$CHECK"
curl -s https://127.0.0.1:5000/v2/_catalog; echo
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
hr "allow the local registry as a kit source"
sbx settings set kit.allowedSources '["docker.io/","dhi.io/","127.0.0.1:5000/"]'
try l-agent "$AGENT" "$W"
try l-check "$CHECK" "$W"
try l-agent2 "$AGENT" "$W"
try l-agent-t --pull never -t "$AGENT" "$AGENT" "$W"
hr "registry log (what sbx asked for)"
docker logs reg 2>&1 | grep -oE '"(GET|HEAD) [^"]*"' | sort | uniq -c | head -20
