# Forge's agent sandbox: Docker's Claude Code image, pinned by digest (so the
# Claude Code version is pinned), without sudo, with Bun, gitleaks, and Claude
# Code's managed settings and guard hook, all root-owned.
FROM docker.io/sbx/claude@sha256:deaf44ec0816b1b4fa941210036ed9bce4c74fb449dce1000dc813eb9c69cb99
USER root
COPY tools.sh no-sudo.sh /tmp/forge/
RUN sh /tmp/forge/tools.sh
COPY managed-settings.json /etc/claude-code/managed-settings.json
COPY guard.sh /usr/local/lib/forge/guard
RUN chown -R root:root /etc/claude-code /usr/local/lib/forge \
 && chmod 755 /etc/claude-code /usr/local/lib/forge /usr/local/lib/forge/guard \
 && chmod 644 /etc/claude-code/managed-settings.json \
 && test "$(claude --version)" = "2.1.335 (Claude Code)"
RUN sh /tmp/forge/no-sudo.sh && rm -rf /tmp/forge
USER 1000
