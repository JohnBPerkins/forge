FROM docker/sandbox-templates:claude-code@sha256:30ec2b1bb76e3993aff912c553a5c249ad95b595249a32fde7158eafb71bda25
USER root
RUN gpasswd -d agent sudo && rm -f /etc/sudoers.d/agent && SUDO_FORCE_REMOVE=yes apt-get purge -y sudo && ! command -v sudo
RUN set -x; command -v node npm python3 jq bun gitleaks || true; claude --version || /home/agent/.local/bin/claude --version
USER agent
