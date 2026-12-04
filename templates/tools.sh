#!/bin/sh
# Installs Bun and gitleaks at Forge's pinned versions, checked against their
# published checksums, so project checks don't download them on every run.
# Keep the versions in step with .github/workflows/ci.yml and
# src/checks/secret-scan.ts (GITLEAKS_VERSION).
set -eu
BUN=1.4.5
GITLEAKS=8.30.1
case "$(uname -m)" in
  x86_64) bun=bun-linux-x64 bunsum=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
          gl=x64 glsum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  aarch64) bun=bun-linux-aarch64 bunsum=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84
           gl=arm64 glsum=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
cd "$(mktemp -d)"
curl -fsSL -o bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN/$bun.zip"
echo "$bunsum  bun.zip" | sha256sum -c -
python3 -m zipfile -e bun.zip .
install -m 755 "$bun/bun" /usr/local/bin/bun
ln -sf bun /usr/local/bin/bunx
curl -fsSL -o gitleaks.tgz "https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS/gitleaks_${GITLEAKS}_linux_$gl.tar.gz"
echo "$glsum  gitleaks.tgz" | sha256sum -c -
tar -xzf gitleaks.tgz gitleaks
install -m 755 gitleaks /usr/local/bin/gitleaks
test "$(bun --version)" = "$BUN"
gitleaks version | grep -q "$GITLEAKS"
cd / && rm -rf "$OLDPWD"
