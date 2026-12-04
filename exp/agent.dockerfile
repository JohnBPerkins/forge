FROM docker.io/sbx/claude@sha256:deaf44ec0816b1b4fa941210036ed9bce4c74fb449dce1000dc813eb9c69cb99
USER root
RUN set -x; id agent; ls /etc/sudoers.d; cat /etc/sudoers.d/* 2>/dev/null | grep -v '^#'; command -v node bun gitleaks python3 jq unzip || true; claude --version
RUN (gpasswd -d agent sudo || true) && rm -f /etc/sudoers.d/* && SUDO_FORCE_REMOVE=yes apt-get purge -y sudo && ! command -v sudo
USER 1000
