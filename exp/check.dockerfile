FROM docker/sandbox-templates:shell@sha256:7a248c96459694d181d9d51ffc9e530c0b9a4cb3d1887cc070425336b1fb5115
USER root
RUN set -x; id agent; cat /etc/sudoers.d/* 2>/dev/null | grep -v '^#'; command -v node npm python3 jq git curl || true
RUN gpasswd -d agent sudo; rm -f /etc/sudoers.d/agent; SUDO_FORCE_REMOVE=yes apt-get purge -y sudo; ! command -v sudo
USER agent
