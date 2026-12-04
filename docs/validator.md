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

To keep the rules in a GitHub repo instead of `~/.forge/control`, set `control: github:<you>/forge-control` in config.yaml, move `~/.forge/control` aside (or push it to that repo first), and put a token with Contents: read on that repo in `~/.forge/secrets/control-token` (mode 600). `forge up` clones it into `~/.forge/control` and pulls every minute. A commit with an invalid manifest or prompt is refused, the reason shows in the app's history, and the last good copy stays in use. The app shows rule edits as a diff to commit on GitHub.

Before every run Forge checks each github.com repo with its token: a ruleset on the default branch requiring a review and status checks, which the token can't bypass; CODEOWNERS covering `always_needs_you`; no `pull_request_target` workflows; no secrets in workflows that agent branches trigger. A project's page in the app shows what's missing and how to fix it. Until it passes, Forge won't run that project, unless its manifest says `github_check: warn`. Private repos on GitHub Free have no rulesets, so they need `warn`, a public repo, or a paid plan.

A manifest's `egress` lists only the project's own hosts: Forge adds the model API (`api.anthropic.com`) for agent sandboxes itself, and check sandboxes never get it, even if a manifest lists it.

Add a project in the app (New project in the sidebar), or copy `~/.forge/control/projects/example.yaml` to `<name>.yaml`, edit it, and commit it in `~/.forge/control`.

## The app

`forge up` serves the app's admin API on `127.0.0.1:7420` (`admin_port` in config.yaml). Tailscale publishes it to your tailnet and tells Forge who is asking. Forge answers only the logins listed in `owners`.

```bash
sudo tailscale serve --bg --https=8443 http://127.0.0.1:7420    # once; it survives reboots
tailscale serve status    # shows https://<validator's tailnet name>:8443
```

Port 8443 because another service already holds 80 and 443 on validator. Without `:8443` you reach that service, not Forge. If the page is a blank `502`, Tailscale is fine but `forge up` isn't running.

From your Mac, open `https://<validator's tailnet name>:8443/api/me`. The first time, the reply names your login and says it isn't an owner. Add that login to `~/.forge/config.yaml`, then restart Forge:

```yaml
owners: [you@example.com]
```

Requests from tagged devices carry no login, so they're refused.

Then open `https://<validator's tailnet name>:8443/`. Everything happens there:

- **Quick entry** (the pencil above the list, or ⌘N) adds a ticket: the first line is its title, the rest is what the agent reads, and an optional acceptance command must pass before Forge pushes.
- **Needs you** holds tickets Forge stopped on, each saying why, with the checks it ran. Send back queues the ticket again with your note for the next agent; Reject closes it. Pull requests whose checks passed wait here too, linking to GitHub, until they're merged or closed.
- **Running** shows each agent's output as it works, its spend against the limit, and Stop.
- **Queued** runs top to bottom. Run next moves a ticket to the top; Remove closes it.
- **Projects** show each manifest's rules. Edit rules shows the change as a diff and commits it to `~/.forge/control` once you confirm; runs that start afterwards use it.
- Every ticket's **History** is its audit log, step by step.
- **Stop all agents** (bottom of the sidebar) stops every sandbox at once and starts nothing new until you click Resume. Running tickets come back to Needs you.
- **Pause project** on a project's rules stops new work for it; running tickets finish.

Spend caps pause work by themselves: `limits.spend_per_day_usd` and `limits.spend_per_month_usd` in a manifest, and `spend_per_month_usd` in config.yaml for the whole machine. They count API-equivalent spend, in UTC days and months. A run that reaches a cap is stopped and comes back to Needs you, and the project (or the machine) stays paused until you resume it.

`forge usage` still prints tokens and API-equivalent cost, until the Usage screen arrives in Phase 4.

To look at the app without validator, `bun run demo` serves it on `http://127.0.0.1:7499` with sample data.

## The service

```bash
sudo loginctl enable-linger forge            # keeps /run/user/<uid> for sbx when nobody is logged in
sudo /usr/local/bin/forge install            # writes /etc/systemd/system/forge.service, enables and starts it
systemctl status forge                       # service state
journalctl -u forge -f                       # Forge's output
sudo /usr/local/bin/forge uninstall          # stops (draining up to 30 min) and removes the unit
```

To update to a published release (see `.github/workflows/release.yml`; publish the draft first):

```bash
sudo /usr/local/bin/forge update v0.1.0
```

It downloads the Linux binary and `SHA256SUMS` with the GitHub token, checks the checksum and the version, stops the service (draining up to 30 minutes), backs up `state.db` to `state.db.before-<tag>`, keeps the old binary as `/usr/local/bin/forge.<old version>`, installs the new one and starts the service. It prints the command that puts the old binary back.

`forge install --dry-run` prints the unit without writing anything. The unit runs `forge up` as `forge`. A crash restarts it after 10 seconds, and crash recovery then stops leftover sandboxes and fails the tickets that were mid-run. A stop sends SIGTERM to Forge alone, which stops claiming work and waits up to 30 minutes for running tickets.
