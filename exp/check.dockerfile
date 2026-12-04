FROM docker.io/sbx/shell-image:latest
USER root
RUN set -x; id agent; cat /etc/os-release | head -3; command -v sudo git curl bash; ls -la /etc/sudoers.d 2>&1; cat /etc/sudoers.d/* 2>/dev/null
RUN set -x; gpasswd -d agent sudo || true; rm -f /etc/sudoers.d/*; apt-get purge -y sudo || true; command -v sudo || echo "no sudo binary"
USER agent
