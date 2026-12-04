# Running Forge on validator

Everything below runs as the `forge` user (`sudo -iu forge`) unless it says `sudo`. Machine setup for Docker Sandboxes (sbx, its login, deny-all policy, the Claude login) is in `docs/sbx-notes.md`.

## Install the binary

```bash
cd ~/forge && git pull && bun install && bun run build
sudo install -m 755 dist/forge /usr/local/bin/forge
forge version
```

gitleaks 8.30.1 must be on the `forge` user's PATH (`~/.local/bin`, see `docs/sbx-notes.md`). The service's PATH includes `~/.local/bin` and `~/.bun/bin`.

## Set up Forge's files

```bash
forge init                                   # ~/.forge and ~/.forge-runs
install -m 600 /dev/null ~/.forge/secrets/github-token
nano ~/.forge/secrets/github-token           # paste the token: one line, nothing else
```

The token is a fine-grained GitHub token limited to the repos Forge works on, with **Contents: read and write** and **Pull requests: read and write**. Only the Forge process reads it; it never enters a sandbox.

Add a project: copy `~/.forge/control/projects/example.yaml` to `<name>.yaml`, edit it, and commit it in `~/.forge/control`.

## Work tickets

Until the app exists, tickets go in through these Phase 1 stopgap commands. They're removed once the app covers them (see AGENTS.md).

```bash
forge ticket add <project> "<title>" --body-file ticket.md --accept "<command that must pass>"
forge run-once          # one ticket, in the foreground
forge log <id>          # what happened, step by step
forge usage             # tokens and API-equivalent cost
```

## The app

`forge up` serves the app's admin API on `127.0.0.1:7420` (`admin_port` in config.yaml). Tailscale publishes it to your tailnet and tells Forge who is asking. Forge answers only the logins listed in `owners`.

```bash
sudo tailscale serve --bg http://127.0.0.1:7420    # once; it survives reboots
tailscale serve status                             # shows https://<validator's tailnet name>/
```

On validator, run `tailscale serve` with `--https=8443`, because another service holds ports 80 and 443.

From your Mac, open `https://<validator's tailnet name>/api/me`. The first time, the reply names your login and says it isn't an owner. Add that login to `~/.forge/config.yaml`, then restart Forge:

```yaml
owners: [you@example.com]
```

Requests from tagged devices carry no login, so they're refused.

## The service

```bash
sudo loginctl enable-linger forge            # keeps /run/user/<uid> for sbx when nobody is logged in
sudo /usr/local/bin/forge install            # writes /etc/systemd/system/forge.service, enables and starts it
forge status                                 # service state, running tickets, recent events
journalctl -u forge -f                       # Forge's output
sudo /usr/local/bin/forge uninstall          # stops (draining up to 30 min) and removes the unit
```

`forge install --dry-run` prints the unit without writing anything. The unit runs `forge up` as `forge`. A crash restarts it after 10 seconds, and crash recovery then stops leftover sandboxes and fails the tickets that were mid-run. A stop sends SIGTERM to Forge alone, which stops claiming work and waits up to 30 minutes for running tickets.
