#!/usr/bin/env bash
# Throwaway: a local caching mirror for Docker Hub, so CI asks Docker Hub for each kit once per job. Never merged.
set -u
W="$RUNNER_TEMP/ws"; mkdir -p "$W"
hr() { echo; echo "=================== $* ==================="; }
left() {
  local tok; tok=$(curl -s -u "$DOCKER_USER:$DOCKER_TOKEN" "https://auth.docker.io/token?service=registry.docker.io&scope=repository:sbx/shell:pull" | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
  curl -sI -H "Authorization: Bearer $tok" https://registry-1.docker.io/v2/sbx/shell/manifests/latest | tr -d '\r' | awk 'tolower($1)=="ratelimit-remaining:"{print $2}'
}
hr "cert, trusted before sbx starts"
C="$RUNNER_TEMP/tls"; mkdir -p "$C"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$C/key.pem" -out "$C/cert.pem" -days 2 -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" 2>/dev/null
sudo cp "$C/cert.pem" /usr/local/share/ca-certificates/forge-test.crt && sudo update-ca-certificates > /dev/null
echo "$DOCKER_TOKEN" | sbx login --username "$DOCKER_USER" --password-stdin > /dev/null && sbx policy init deny-all > /dev/null && echo "sbx signed in"
hr "caching mirror"
docker run -d --name mirror -p 127.0.0.1:5000:5000 -v "$C:/certs" -e REGISTRY_HTTP_TLS_CERTIFICATE=/certs/cert.pem -e REGISTRY_HTTP_TLS_KEY=/certs/key.pem \
  -e REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io -e REGISTRY_PROXY_USERNAME="$DOCKER_USER" -e REGISTRY_PROXY_PASSWORD="$DOCKER_TOKEN" registry:2 > /dev/null && sleep 2
curl -s https://127.0.0.1:5000/v2/ -o /dev/null -w "mirror https: %{http_code}\n"
sbx settings set platform.images.registryMirror 127.0.0.1:5000
hr "templates (docker builds anonymously)"
for t in agent check; do docker buildx build -q --load -f exp/$t.dockerfile -t forge-$t:exp exp > /dev/null && docker image save forge-$t:exp -o "$RUNNER_TEMP/$t.tar" && sbx template load "$RUNNER_TEMP/$t.tar" > /dev/null && echo "loaded $t"; done
echo "Docker Hub pulls left before: $(left)"
for i in 1 2 3 4 5; do
  sbx --no-input create --name a$i --no-progress --pull never -t forge-agent:exp docker.io/sbx/claude@sha256:deaf44ec0816b1b4fa941210036ed9bce4c74fb449dce1000dc813eb9c69cb99 "$W" > "$RUNNER_TEMP/a$i.log" 2>&1; echo "agent create $i exit $? $(grep -iE 'error|resolv' "$RUNNER_TEMP/a$i.log" | head -2 | tr '\n' ' ')"
  sbx --no-input create --name c$i --no-progress --pull never -t forge-check:exp docker.io/sbx/shell@sha256:96a819199bd0cc4002d6baecac047264f664b2567d9b3c2d216b618b166ec36e "$W" > "$RUNNER_TEMP/c$i.log" 2>&1; echo "check create $i exit $? $(grep -iE 'error|resolv' "$RUNNER_TEMP/c$i.log" | head -2 | tr '\n' ' ')"
  [ $i = 1 ] && sbx --no-input exec -w "$W" a1 -- bash -c 'id; command -v sudo || echo "no sudo"; claude --version; ls ~/.claude | head -3'
  sbx rm --force a$i c$i > /dev/null 2>&1
done
echo "Docker Hub pulls left after 10 sandboxes: $(left)"
hr "what sbx asked the mirror for"
docker logs mirror 2>&1 | grep -oE '"(GET|HEAD) /v2/[^"]*"' | sed -E 's/sha256:[0-9a-f]{64}/<digest>/' | sort | uniq -c
