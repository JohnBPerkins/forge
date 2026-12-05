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

### Or: a GitHub App (needed for the repo check to pass)

With a personal token, Forge's pull requests come from you, and GitHub never lets you approve your own. A ruleset that requires an approval Forge can't bypass then blocks every PR. A GitHub App fixes that: Forge's PRs come from the App, and you approve them.

1. On GitHub: Settings → Developer settings → GitHub Apps → **New GitHub App**.
   - Name: anything, e.g. `forge-<you>`. Homepage URL: your repo's URL.
   - Webhook: untick **Active**.
   - Repository permissions: **Contents: Read and write**, **Pull requests: Read and write**. Metadata stays read-only. Leave **Workflows** at No access: GitHub then refuses any push that changes `.github/workflows/`, on top of Forge's own check.
   - Where can it be installed: **Only on this account**.
2. On the App's page, note the **App ID**, then **Generate a private key** (a `.pem` file downloads).
3. **Install App** → your account → **Only select repositories**: each repo Forge works on, and the control repo if you have one.
4. On validator, as `forge`:

   ```bash
   install -m 600 /dev/null ~/.forge/secrets/github-app.pem
   nano ~/.forge/secrets/github-app.pem       # paste the whole .pem file
   ```

   and in `~/.forge/config.yaml`:

   ```yaml
   token_source: github-app
   github_app_id: 123456                      # the App ID from step 2
   ```

5. Restart Forge (`sudo systemctl restart forge`). Each clone, push, PR and repo check now uses a token for that one repo, minted when needed and good for an hour. Then delete the `.pem` from your Mac, remove `~/.forge/secrets/github-token`, and revoke that token on GitHub. A control repo with its own `control-token` keeps using it; without one, Forge pulls the control repo with the App.

### The ruleset

For each repo, in Settings → Rules → Rulesets → **New branch ruleset**:

- Enforcement: **Active**. Target: **the default branch**.
- Bypass list: **Repository admin**, set to **For pull requests only**, so you can merge your own PRs. Never add the Forge App.
- Rules: **Restrict deletions**, **Block force pushes**, **Require a pull request before merging** with 1 approval and **Require review from Code Owners**, and **Require status checks to pass** with the repo's CI jobs (for Forge itself: `test` and `security-sandboxes`).

CODEOWNERS must cover the manifest's `always_needs_you` paths. `* @you` in `.github/CODEOWNERS` covers everything.

To keep the rules in a GitHub repo instead of `~/.forge/control`, set `control: github:<you>/forge-control` in config.yaml, move `~/.forge/control` aside (or push it to that repo first), and put a token with Contents: read on that repo in `~/.forge/secrets/control-token` (mode 600). `forge up` clones it into `~/.forge/control` and pulls every minute. A commit with an invalid manifest or prompt is refused, the reason shows in the app's history, and the last good copy stays in use. The app shows rule edits as a diff to commit on GitHub.

Before every run Forge checks each github.com repo with its token: a ruleset on the default branch requiring a review and status checks, which the token can't bypass; CODEOWNERS covering `always_needs_you`; no `pull_request_target` workflows; no secrets in workflows that agent branches trigger. A project's page in the app shows what's missing and how to fix it. Until it passes, Forge won't run that project, unless its manifest says `github_check: warn`. Private repos on GitHub Free have no rulesets, so they need `warn`, a public repo, or a paid plan.

### Sandbox templates

Sandboxes start from Forge's own images (`templates/`): Docker's kit image pinned by digest, without sudo, with Bun 1.4.5 and gitleaks 8.30.1, and for agents Claude Code's managed settings and Forge's guard hook. On first start, `forge up` downloads the ones its release was built with into `~/.forge-templates/`, checks them against the release's `SHA256SUMS` and loads them into sbx. Later starts find them loaded. From a checkout, build and load them with `bun run templates --load` (needs docker).

A project's check command no longer needs to download Bun or gitleaks: they're in the check sandbox.

Each new sandbox still costs one Docker Hub pull (sbx looks up Docker's kit on every create), against the Docker account's limit of 200 an hour. A ticket uses two.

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

## The benchmark

`bun run bench` runs every case in the control repo's `bench/` folder through Forge's real flow, in real sandboxes on the Claude login, and compares pass rate, cost and time with `bench/baseline.json`. It exits 1 when a case that passed in the baseline fails. It spends model usage: four starter cases, a few dollars API-equivalent.

The starter cases are in this repo's `docs/bench/`. Copy them into the control repo's `bench/` folder. Each names a repo and the commit the agent starts from, the ticket, and an acceptance command. The three code cases add a hidden test of the fix's behavior; each was checked to fail at its start and pass at the real fix.

Run it as `forge` from a checkout, with the service stopped (bench sandboxes are named like the service's):

```bash
sudo systemctl stop forge
cd ~/forge && git pull && bun install && bun run templates --load
bun run bench --save-baseline         # then commit ./baseline.json to the control repo as bench/baseline.json
bun run bench --prompts <ref>         # the control repo's prompts as of a git ref: a regression exits 1
bun run bench --model opus --cases ci-guard-merge-commits
sudo systemctl start forge
```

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
sudo /usr/local/bin/forge update v0.1.1
```

It downloads the Linux binary and `SHA256SUMS` (with `secrets/github-token` if there is one; public releases don't need it), checks the checksum and the version, stops the service (draining up to 30 minutes), backs up `state.db` to `state.db.before-<tag>`, keeps the old binary as `/usr/local/bin/forge.<old version>`, installs the new one and starts the service. It prints the command that puts the old binary back.

`forge install --dry-run` prints the unit without writing anything. The unit runs `forge up` as `forge`. A crash restarts it after 10 seconds, and crash recovery then stops leftover sandboxes and fails the tickets that were mid-run. A stop sends SIGTERM to Forge alone, which stops claiming work and waits up to 30 minutes for running tickets.
