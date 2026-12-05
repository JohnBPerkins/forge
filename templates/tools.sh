#!/bin/sh
# Installs Bun, gitleaks and ast-grep at Forge's pinned versions, checked
# against their published checksums, so project checks don't download them on
# every run. ast-grep runs a repo's architecture rules (src/checks/rules.ts).
# Keep the versions in step with .github/workflows/ci.yml and
# src/checks/secret-scan.ts (GITLEAKS_VERSION).
set -eu
BUN=1.4.5
GITLEAKS=8.30.1
ASTGREP=0.51.3
case "$(uname -m)" in
  x86_64) bun=bun-linux-x64 bunsum=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
          gl=x64 glsum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
          sg=x86_64 sgsum=22803eb0c5bf83164fb7fd76d4721d355ecf0c8466ef47342c1ec7d80897ca47 ;;
  aarch64) bun=bun-linux-aarch64 bunsum=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84
           gl=arm64 glsum=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
           sg=aarch64 sgsum=5b44fd68e78744934b359b07badce347d4197ed50b341d50f1f99d056ecedb08 ;;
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
curl -fsSL -o ast-grep.zip "https://github.com/ast-grep/ast-grep/releases/download/$ASTGREP/app-$sg-unknown-linux-gnu.zip"
echo "$sgsum  ast-grep.zip" | sha256sum -c -
mkdir sg && python3 -m zipfile -e ast-grep.zip sg
install -m 755 "$(find sg -type f -name ast-grep | head -1)" /usr/local/bin/ast-grep
test "$(bun --version)" = "$BUN"
gitleaks version | grep -q "$GITLEAKS"
ast-grep --version | grep -q "$ASTGREP"
cd / && rm -rf "$OLDPWD"
