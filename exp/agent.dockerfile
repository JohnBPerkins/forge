FROM docker/sandbox-templates:claude-code
USER root
RUN set -x; id agent; getent group sudo; ls -la /etc/sudoers.d; cat /etc/sudoers /etc/sudoers.d/* 2>/dev/null | grep -v '^#' | grep -v '^$'; command -v claude node npm bun git curl; ls -la "$(command -v claude)"; readlink -f "$(command -v claude)"; claude --version; cat /etc/os-release | head -3; ls -la /etc/claude-code 2>&1; echo HOME=$HOME; ls -la /home/agent /home/agent/.local/bin 2>&1 | head -30
RUN set -x; gpasswd -d agent sudo || true; rm -f /etc/sudoers.d/*; apt-get purge -y sudo || true; command -v sudo || echo "no sudo binary"
USER agent
