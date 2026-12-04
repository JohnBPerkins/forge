FROM docker.io/sbx/shell@sha256:96a819199bd0cc4002d6baecac047264f664b2567d9b3c2d216b618b166ec36e
USER root
RUN set -x; id agent; cat /etc/sudoers.d/* 2>/dev/null | grep -v '^#'; command -v node bun gitleaks python3 jq git curl unzip || true
RUN (gpasswd -d agent sudo || true) && rm -f /etc/sudoers.d/* && SUDO_FORCE_REMOVE=yes apt-get purge -y sudo && ! command -v sudo
USER 1000
