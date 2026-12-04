#!/bin/sh
# Docker's images let the agent user run anything as root through sudo, which
# would make every file below only advice. Remove sudo itself, not just the rule.
set -eu
gpasswd -d agent sudo 2>/dev/null || true
rm -f /etc/sudoers.d/*
SUDO_FORCE_REMOVE=yes apt-get purge -y -qq sudo > /dev/null
! command -v sudo
