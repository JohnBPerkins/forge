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
   - Only if Forge is to make repos for new projects (below): **Administration: Read and write**. Forge's per-repo tokens still ask for Administration read at most; only your own sign-in uses write, to make a repo and its ruleset.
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

5. Optional, for tickets you allow to change CI (Phase 4 task 17): make a fine-grained token on the repos Forge works on with **Contents: Read and write** and **Workflows: Read and write**, and put it in `~/.forge/secrets/ci-token` (mode 600), as in step 4. Forge uses it only to push a ticket's change to `.github/workflows/` when you allowed that ticket to make one. Everything else keeps using the App, which still can't change workflows. Without the file, such a ticket stops in Needs you before anything is pushed.
6. Restart Forge (`sudo systemctl restart forge`). Each clone, push, PR and repo check now uses a token for that one repo, minted when needed and good for an hour. Then delete the `.pem` from your Mac, remove `~/.forge/secrets/github-token`, and revoke that token on GitHub. A control repo with its own `control-token` keeps using it; without one, Forge pulls the control repo with a token the App mints with Contents: read only, and refuses one GitHub grants more. The personal token is never used for the pull.
7. Optional, to approve PRs in Forge (Phase 4 task 6) and to make repos for new projects (task 9): in the App's settings, turn on **Enable Device Flow** and copy the **Client ID** (it starts `Iv`), set `github_client_id: <it>` in config.yaml, restart Forge, and connect your account in the app's Settings → Access.

### A project on an API key

Projects run on your Claude subscription unless their manifest says `model_key: api`. Those run on an Anthropic API key, which the agent never sees:

1. In the app's Settings → Keys, paste the key into **Anthropic API key**. It appears there once a project has `model_key: api`; or, as `forge`: `install -m 600 /dev/null ~/.forge/secrets/anthropic-api-key` and paste it in.
2. Never run `sbx secret set anthropic` yourself without `--sandbox`. A machine-wide key would move every project onto API billing, and Forge refuses to start while one exists (`sbx secret rm anthropic` removes it).

Forge gives each of that project's agent sandboxes the key through `sbx secret set anthropic --sandbox <name>`, and sbx's proxy adds it to requests to Anthropic.

### Repos for new projects

When intake proposes a new project for an idea, **Create project…** on the idea makes its repo as you, from a template, and sends the idea to planning. It needs step 7, the App's Administration permission (step 1), and in config.yaml:

```yaml
new_repos:
  template: you/forge-template   # a template repo (Settings → Template repository) with your CI in it
  check: bun test                # the check command the new project's manifest gets
  status_checks: [test]          # the template's CI job names, which the ruleset requires
  private: true                  # private repos need a paid plan for rulesets
```

Forge adds the repo to the App if the App is installed on selected repos only, and gives it the ruleset below (without Code Owners), so the repo check passes. Its manifest is the example's, pointed at the new repo: edit its limits on the project's page.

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

Each new sandbox still costs one Docker Hub pull (sbx looks up Docker's kit on every create), against the Docker account's limit of 200 an hour, which CI shares. A ticket uses two. At the limit a run doesn't fail: it keeps its place and tries again after 1, 2, 4, 8, then 15 minutes, for about an hour in all, and its history says "can't start yet". Only then does the ticket fail. While runs wait they hold their slots, so the queue doesn't start new ones. To stay clear of the limit with more sandboxes or a big batch of tickets, run a Docker Hub cache (below).

### A Docker Hub cache

A local caching copy of Docker Hub, as CI runs: sbx asks it instead of Docker Hub, and it asks Docker Hub about once per image instead of once per sandbox (in CI, 10 sandboxes cost 2 pulls). It needs Docker Engine (`docker version`) and port 5000 free on 127.0.0.1 (`ss -ltn | grep ':5000 '` prints nothing). As you, with sudo:

1. Make a Docker Hub access token for it (Account settings, Personal access tokens, "Public Repo Read-only"), and put it in a root-only file:

   ```bash
   sudo install -d -m 700 /etc/forge-mirror
   sudo install -m 600 /dev/null /etc/forge-mirror/env
   sudoedit /etc/forge-mirror/env
   # two lines:
   # REGISTRY_PROXY_USERNAME=<your Docker user>
   # REGISTRY_PROXY_PASSWORD=<the token>
   ```

2. sbx talks to registries only over HTTPS, so give the cache a certificate for 127.0.0.1 and have the machine trust it. A certificate the machine trusts is a certificate authority: whoever has its key could make certificates that every program on validator accepts. Its name constraints limit that to 127.0.0.1 (and `localhost`), so even the key can't vouch for github.com, api.anthropic.com or any other site. OpenSSL and Go (which sbx is written in) both enforce them. The key stays in the root-only folder.

   ```bash
   sudo openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" \
     -addext "nameConstraints=critical,permitted;IP:127.0.0.1/255.255.255.255,permitted;DNS:localhost" \
     -keyout /etc/forge-mirror/key.pem -out /etc/forge-mirror/cert.pem
   sudo cp /etc/forge-mirror/cert.pem /usr/local/share/ca-certificates/forge-mirror.crt && sudo update-ca-certificates
   ```

3. Start it. It comes back after a reboot, and keeps its cache in the `forge-mirror` volume.

   ```bash
   sudo docker run -d --name forge-mirror --restart unless-stopped -p 127.0.0.1:5000:5000 \
     -v /etc/forge-mirror:/certs:ro -v forge-mirror:/var/lib/registry --env-file /etc/forge-mirror/env \
     -e REGISTRY_HTTP_TLS_CERTIFICATE=/certs/cert.pem -e REGISTRY_HTTP_TLS_KEY=/certs/key.pem \
     -e REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io \
     registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373
   curl -s https://127.0.0.1:5000/v2/   # prints {} : running, and the certificate is trusted
   ```

4. Point sbx at it, with Forge stopped. sbx's daemon reads settings and certificates when it starts, so restart it.

   ```bash
   sudo systemctl stop forge
   sudo -iu forge sbx settings set platform.images.registryMirror 127.0.0.1:5000
   sudo -iu forge sbx daemon restart
   sudo systemctl start forge
   ```

5. After the next ticket starts, `curl -s https://127.0.0.1:5000/v2/_catalog` lists `sbx/claude` and `sbx/shell`: sbx went through the cache.

With the mirror set, sbx can't start sandboxes while the cache is down: runs then fail with sbx's connection error. Add `registry_mirror: 127.0.0.1:5000` to `~/.forge/config.yaml` and Forge checks the cache every five minutes. If it's down, a problem in the app says so. To go back to Docker Hub directly: `sudo -iu forge sbx settings unset platform.images.registryMirror`, then restart sbx's daemon as in step 4.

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

Tokens, API-equivalent cost and the limit gauges are on the app's **Usage** screen.

To look at the app without validator, `bun run demo` serves it on `http://127.0.0.1:7499` with sample data.

## The benchmark

`bun run bench` runs every case in the control repo's `bench/` folder through Forge's real flow, in real sandboxes on the Claude login, and compares pass rate, cost and time with `bench/baseline.json`. It exits 1 when a case that passed in the baseline fails. It spends model usage: four starter cases, a few dollars API-equivalent.

The starter cases are in this repo's `docs/bench/`. Copy them into the control repo's `bench/` folder. Each names a repo and the commit the agent starts from, the ticket, and an acceptance command. The three code cases' acceptance commands add a test of the fix's behavior, which the agent sees in its prompt as on any ticket; each was checked to fail at its start and pass at the real fix. No baseline is stored yet: record one the first time the implement prompt or the model changes (docs/phase-2.md, task 11).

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

It downloads the Linux binary and `SHA256SUMS` (with `secrets/github-token` if there is one; public releases don't need it), checks the checksum and the version, stops the service (draining up to 30 minutes), backs up `state.db` to `state.db.before-<tag>`, keeps the old binary as `/usr/local/bin/forge.<old version>`, installs the new one and starts the service.

It then waits up to 6 minutes for the new Forge's health check: the app answers, a sandbox starts, and GitHub and the model API can be reached. `curl -s 127.0.0.1:7420/healthz` on validator shows the same thing. If the check fails or never passes, `forge update` rolls back by itself: it puts the old binary back, restores `state.db` from the backup (the new release may have changed it), starts the old Forge and says why.

Only full releases are installed. A release that changes sandbox, credential or policy code is drafted as a **pre-release** (its title ends "(try it first)"), and `forge update` refuses it until you've tried it on staging and edited the release on GitHub to untick "Set as a pre-release". Nothing promotes it for you.

### Staging

A second Forge on validator, for trying a release before the main one gets it. It has its own unit (`forge-staging`), its own copy of the binary (`/usr/local/bin/forge-staging`), its own data folder (`~/.forge-staging`) and port, and a test project. It runs as the same `forge` user, so it shares the sbx and Docker Hub logins. Its sandboxes are named `forge-staging-…`, and each Forge only ever recovers or stops its own.

Set it up once, as `forge`:

```bash
FORGE_HOME=~/.forge-staging forge init
nano ~/.forge-staging/config.yaml        # add "instance: staging", set admin_port: 7421, and copy token_source, github_app_id and owners from ~/.forge/config.yaml
install -m 700 -d ~/.forge-staging/secrets
install -m 600 ~/.forge/secrets/github-app.pem ~/.forge-staging/secrets/   # or github-token
nano ~/.forge-staging/control/projects/test.yaml   # a test project, on a throwaway repo the App can reach
```

Then, as `nodeadmin`:

```bash
sudo /usr/local/bin/forge install --staging            # refuses unless config.yaml says instance: staging and has its own port
sudo tailscale serve --bg --https=8444 http://127.0.0.1:7421
```

To try a release: `sudo forge update vX.Y.Z --staging` (it takes pre-releases, with the same health check and rollback), use staging at `https://<validator>:8444/`, then mark the release a full release on GitHub and run `sudo forge update vX.Y.Z` for the main Forge. `sudo forge uninstall --staging` removes it.

**Backups.** Every day at 03:30 (or when Forge starts, if it missed one) Forge copies `state.db` to `~/.forge/backups/state-<day>.db` and keeps the newest 14. To restore one: `sudo systemctl stop forge`, then as `forge` copy it over `~/.forge/state.db` and delete `state.db-wal` and `state.db-shm`, then `sudo systemctl start forge`.

**Room for validator's other services.** Each sandbox gets `sandbox_cpus` (default 2) and `sandbox_memory_gb` (default 4) from config.yaml. When sandboxes at once times that leaves less than 4 GB of memory, or uses more CPUs than the machine has, `forge up` says so and a problem appears in the app.

**systemd's sandboxing.** The unit adds `ProtectSystem=full`, `ProtectKernelModules`, `ProtectKernelLogs`, `ProtectClock`, `ProtectHostname`, `RestrictSUIDSGID`, `RestrictRealtime`, `LockPersonality`, `SystemCallArchitectures=native` and `UMask=0077`. These were chosen to leave sbx's KVM, daemon and network alone. If sandboxes stop starting after `forge install`, check `journalctl -u forge` and remove options one at a time from `/etc/systemd/system/forge.service`, then tell me which one it was.

A ticket still running when the drain's 30 minutes run out, or when Forge crashes, isn't failed: it goes back to the queue with its run folder kept, and its next run starts from the agent's last commit. After three such interruptions it fails instead.

`forge install --dry-run` prints the unit without writing anything. The unit runs `forge up` as `forge`. A crash restarts it after 10 seconds, and crash recovery then stops leftover sandboxes and fails the tickets that were mid-run. A stop sends SIGTERM to Forge alone, which stops claiming work and waits up to 30 minutes for running tickets.
