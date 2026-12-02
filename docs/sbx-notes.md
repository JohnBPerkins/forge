# Docker Sandboxes (`sbx`) on validator

Notes for `SbxRunner` (`src/runner/sbx.ts`), from trying `sbx` by hand on validator.

**Status: waiting for the hands-on session.** Every item below is still to confirm.

| Need | Command | Confirmed |
| --- | --- | --- |
| Install, version, sign-in | | |
| KVM available | `ls -l /dev/kvm` | |
| Create with one host folder mounted (read-write), named | | |
| Run a command: separate stdout and stderr, streamed, exit code passed through | | |
| Network allowlist (egress) | | |
| CPU and memory caps | | |
| List sandboxes by name | | |
| Stop and destroy | | |
| Owner (uid) of files the sandbox writes into the mount | | |
| Is Claude Code in the template? How to pin its version and turn off self-update | | |
| Can sbx give the agent `ANTHROPIC_API_KEY` without it sitting in the sandbox env? | | |
