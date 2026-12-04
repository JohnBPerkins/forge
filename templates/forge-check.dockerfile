# Forge's check sandbox, where a project's check and acceptance commands run:
# Docker's plain shell image, pinned by digest, without sudo, with Bun and gitleaks.
FROM docker.io/sbx/shell@sha256:96a819199bd0cc4002d6baecac047264f664b2567d9b3c2d216b618b166ec36e
USER root
COPY tools.sh no-sudo.sh /tmp/forge/
RUN sh /tmp/forge/tools.sh && sh /tmp/forge/no-sudo.sh && rm -rf /tmp/forge
USER 1000
