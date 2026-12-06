# Docker Sandboxes (`sbx`) notes

How `SbxRunner` (`src/runner/sbx.ts`) drives Docker Sandboxes. The sources are the [Docker Sandboxes docs](https://docs.docker.com/ai/sandboxes/) (read 2026-12-02) and runs on validator. Rows marked **to confirm** aren't covered by the docs; `test/integration/sbx.test.ts` checks them.

## One-time machine setup (a person does this, never Forge)

Run these as the user Forge runs as. sbx keeps its login, secrets and policy per user.

```bash
sudo useradd -m -s /bin/bash forge && sudo usermod -aG kvm forge
curl -fsSL https://get.docker.com | sudo REPO_ONLY=1 sh && sudo apt install -y docker-sbx
sudo -iu forge
read -rs DOCKER_PAT; echo "$DOCKER_PAT" | sbx login --username <docker-id> --password-stdin; unset DOCKER_PAT
sbx policy init deny-all     # machine default: no network; Forge allows each sandbox its manifest's egress
mkdir -p ~/login && sbx run --name forge-login claude ~/login   # /login with the Claude subscription, /exit
sbx rm --force forge-login && rm -rf ~/login                       # the login is kept and copied into later sandboxes
```

- A Docker account is required. It's free, and a read-only personal access token is enough. Forge never holds this token.
- KVM: `lsmod | grep kvm` should list a kvm module. The user must be in the `kvm` group.
- Ubuntu 24.04 or later.
- `SbxRunner.preflight()` checks that sbx runs and can list sandboxes, and names the command to run if not.

## Commands Forge uses

| Need | Command | Source |
| --- | --- | --- |
| Create, one host folder, caps | `sbx --no-input create --name forge-run-<id> --cpus 2 --memory 4096m --no-progress --pull never -t localhost/forge-agent:<hash> docker.io/sbx/claude@sha256:<digest> <mount>` | CI, 2026-12-04 |
| Kit and image | Forge's template (`-t`, see "Templates" below) on Docker's kit for that kind of sandbox, pinned by digest: `sbx/claude` for agent runs, `sbx/shell` for check sandboxes (no Claude Code and none of its Anthropic allow rules) | CI, 2026-12-04 |
| Where the mount appears | the same absolute path inside the sandbox; nothing else is mounted | docs |
| Reach one host port | Inside the sandbox, `host.docker.internal:<port>`; sbx's proxy maps it to the host's `localhost:<port>`, which the sandbox's policy must allow as `localhost:<port>` (`sbx policy allow network --sandbox <name> localhost:<port>`). Forge gives agent sandboxes the agent API's port this way and nothing else of the host. | Docker's docs ("Develop and test locally"); `test/security/agent-api.test.ts` checks it in CI |
| Network allowlist | `sbx policy allow network --sandbox <name> host1,host2`, on top of the `deny-all` default | docs, and validator 2026-12-03: allowed hosts answer normally; anything else gets **HTTP 403 from sbx's proxy**, not a failed connection. `preflight()` refuses to run unless the machine's own policies (`APPLIES TO all` in `sbx policy ls`) are deny-all and allow no hosts. A sandbox's own rules show as `sandbox:<name>` and are removed along with the sandbox. |
| Run a command | `sbx --no-input exec -w <abs dir> -e K=V … <name> -- argv…` | docs |
| Exit code | the command's own; 125 if sbx couldn't run it | docs |
| Separate stdout and stderr | yes | validator, 2026-12-03 |
| Lines streamed before exit | yes | validator, 2026-12-03 |
| Killing `sbx exec` stops the command inside | yes (Forge also stops the whole sandbox on timeouts) | validator, 2026-12-03 |
| List | `sbx ls --json`: a top-level array of objects with `name` | docs |
| Destroy | `sbx rm --force <name>`, which also works on a running sandbox; without `--force` it asks for confirmation | docs |
| Owner (uid) of files written into the mount | the host user running sbx (uid 1001, `forge`), though the agent is uid 1000 inside. Forge can read and delete them. | validator, 2026-12-03 |

## Templates

Forge's own images (`templates/`, built by `bun run templates`), one per kind of sandbox. Each is Docker's kit image pinned by digest, with sudo removed, Bun and gitleaks at Forge's versions, and, for agents, Claude Code's managed settings and Forge's guard hook, root-owned. The tag is a hash of the template's files: `localhost/forge-agent:<hash>`.

- **Loading:** `sbx template load <tar>` puts an image saved with `docker image save` into sbx's store, and `sbx create --pull never -t <tag> <kit> <mount>` starts a sandbox from it (CI, 2026-12-04). sbx's store is separate from Docker's. `forge up` loads missing templates from `~/.forge-templates/` (`$FORGE_TEMPLATES`), and an installed Forge first downloads them from its own release.
- **Kits come from a registry every time.** sbx resolves the kit on each create, even one pinned by digest and used before: with Docker Hub blocked, creating fails ("fetch manifest … connection refused"). So each sandbox costs one Docker Hub pull, against the Docker account's 200 pulls an hour (`ratelimit-limit: 200;w=3600`). Validator uses two per ticket.
- **What doesn't avoid that** (CI, 2026-12-04):
  - `kit.shortcuts.<agent>` pinned by digest: still fetched.
  - `oci://`: a registry reference without the `docker.io` default, not a local path.
  - A registry on `127.0.0.1`: sbx only speaks HTTPS to registries. With a trusted certificate it connects, but it won't take an ordinary image as a kit: it copies a kit's blobs with a 4 MiB limit each, and Docker's kits carry markers that ours don't.
- **What does:** a registry mirror (`sbx settings set platform.images.registryMirror 127.0.0.1:5000`) that caches Docker Hub. sbx sends kit lookups to it, and 10 sandboxes cost 2 Docker Hub pulls. CI runs one (`registry:2` as a pull-through cache, with a self-signed certificate the runner trusts, installed before sbx first runs), and validator can too (docs/validator.md, "A Docker Hub cache"); sbx's daemon reads the setting and the machine's certificates when it starts. At the limit itself, sbx's create fails with `response status code 429: toomanyrequests`; Forge then waits and tries again (`src/runner/patient.ts`). The mirror also rewrites bare image names such as `forge-agent:x` as Docker Hub names, which is why templates are named `localhost/…`.
- **sudo:** Docker's images give `agent` passwordless sudo (`/etc/sudoers.d/agent`). Removing the package needs `SUDO_FORCE_REMOVE=yes`. `sbx exec -u root` and the kit's own root setup steps still work without it.

## Model credential

Forge uses the Claude subscription: one `/login`, which sbx copies into every `claude` sandbox (details below). The user decided on 2026-12-03 that the agent may read that token. Nothing else leaves the host: no GitHub token, nothing under `~/.forge`. The alternative, which keeps the credential out of the sandbox, is an API key:


`sbx secret set anthropic` stores the key on the host (Secret Service, or `~/.config/com.docker.sandboxes/` on a headless server). sbx's proxy adds it to HTTPS requests to Anthropic's hosts, so the sandbox only sees a placeholder. The plan's Phase 2 "model-key relay" isn't needed for keeping the key out of the sandbox. It may still be wanted for counting spend.

**Decided (Phase 4 task 12, 2026-12-06): sbx's secret store, scoped to each sandbox. No relay.**

- **Where the key lives:** a project with `model_key: api` in its manifest runs on the key in `~/.forge/secrets/anthropic-api-key`.
- **How a sandbox gets it:** for each of that project's agent sandboxes, Forge runs `sbx secret set anthropic --sandbox <name> --force` with the key on stdin, never on a command line. Docker's docs: a sandbox-scoped secret takes precedence over a global one. Before removing the sandbox, Forge runs `sbx secret rm anthropic --sandbox <name>`.
- **Who doesn't get it:** check sandboxes, intake, and projects on the subscription (the default).
- **A machine-wide `anthropic` secret is refused at startup**, since every sandbox would use it and quietly bill the API instead of the subscription.
- **Spend:** a relay isn't needed for it. Forge already counts spend from Claude Code's usage events and stops a run's sandbox at its spend cap.
- **Not in Docker's docs, so to check on validator before relying on it:**
  - that `--sandbox` scoping works for `anthropic` in the `claude` kit;
  - that the key takes precedence over the copied subscription login there;
  - that streaming works through the proxy.

  `test/integration/claude.test.ts` with an API-key project covers all three: the run's Claude Code reports API usage, and `env` and `~/.claude` inside the sandbox show no key.

## Claude Code in the `claude` kit

- The kit resolved to `docker.io/sbx/claude:latest` (validator, 2026-12-03), which isn't pinned. Forge now pins it by digest, and its agent template checks the version at build time (2.1.335 on 2026-12-04). It doesn't read the host's `~/.claude`.
- A subscription login (`/login`, run once in any `claude` sandbox) carries over to new sandboxes (seen on validator, 2026-12-03). sbx does this by copying the **real** login into every sandbox: `~/.claude/.credentials.json` holds the access token (`sk-ant-oat01…`) and the refresh token (`sk-ant-ort01…`), and `SBX_CRED_ANTHROPIC_MODE=none`, so no proxy is involved.
  - The agent can therefore read the subscription token. An API key set with `sbx secret set anthropic` stays on the host.
  - gitleaks' default rules miss these tokens, so Forge's scan adds its own rule (`anthropic-oauth-token`).
  - Decided: the subscription, with the token readable by the agent (see Model credential). Signing out of all sessions on claude.ai cuts off any copy.
- Forge's agent template bakes in `/etc/claude-code/managed-settings.json` (`templates/managed-settings.json`), root-owned and mode 644, and `ClaudeCodeAdapter` refuses to start Claude Code unless that file is exactly Forge's. The file:
  - accepts file edits inside the run folder (`acceptEdits`); an edit anywhere else would need a prompt, and in `-p` mode nobody answers, so it's refused;
  - allows shell commands;
  - turns off bypass mode;
  - runs only managed hooks (`allowManagedHooksOnly`), so the kit's own hooks and any a repo brings are off;
  - runs Forge's guard (`templates/guard.sh`) before each tool call: it blocks `git push`, changes under `.github/workflows/` (unless Forge sets `FORGE_ALLOW_CI=1` for a ticket the owner allowed to change CI), reads of credential files and edits outside the run folder. It matches the text of each tool call, so it stops an agent that follows its instructions, not one trying to get around it: a glob such as `cat ~/.claude/.cred*`, a script, or an alias gets past it. What it guards doesn't depend on it: there's no push credential in the sandbox, Forge's CI guard fails any run that touches `.github/workflows/`, writes outside the mount don't reach the host, and the owner has accepted that the agent can read the Claude login;
  - sets `DISABLE_AUTOUPDATER=1` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
- Shell commands can write anywhere inside the VM. The VM is what contains them, not Claude Code.
- The run: `claude -p "<.forge/prompt.md>" --output-format stream-json --verbose --model <model> --permission-mode acceptEdits --allowedTools Bash --no-session-persistence`, from the run folder. The prompt is read from its file inside the sandbox, so it isn't on the host's command line.
- Seen on validator, 2026-12-03:
  - `-u root` works (uid 0).
  - The agent runs as `agent` (uid 1000), in the `sudo` and `docker` groups, and can `sudo` without a password. So the managed settings file was advice the agent could undo, not a lock. Forge's templates remove sudo, so the settings and guard stay as installed. The boundary is still the microVM: its one mount, its network policy, and no credentials beyond the Claude login.
  - The kit had Claude Code 2.1.334.
  - The toy ticket ran end to end on the subscription: one commit, a valid `result.json`, $0.09 by Claude Code's own report.
- The 2026-12-04 kit (2.1.335) declares the Claude login as proxy-managed: the sandbox's `~/.claude/.credentials.json` holds placeholders (`sk-ant-oat01-proxy-managed`), and sbx's proxy adds the real token. **To confirm** on validator, since the 2026-12-03 kit copied the real token in.
  - Seen on validator, 2026-12-06: sbx holds the login itself, as a machine-wide `anthropic` secret. `sbx secret ls --json` shows it as `{"scope": "global", "type": "service", "name": "anthropic", "secret": "(oauth configured)"}`.
  - Forge's startup check refuses a machine-wide anthropic entry other than this one, which would be an API key. v0.2.0's check refused this one too, so the update rolled back. A sandbox-scoped API key (task 12) takes precedence over it, per Docker's docs.
  - Still to look at inside a sandbox: whether `~/.claude/.credentials.json` now holds the placeholder.
- Check sandboxes (`shell` kit) get HTTP 403 from `api.anthropic.com` unless the manifest's egress allows it, and they don't get the Claude login file (validator, 2026-12-03). With the subscription, sbx adds no credential through its proxy (`SBX_CRED_ANTHROPIC_MODE=none`).

## Environment variables

Values passed with `-e` are on the `sbx exec` command line, so other host users can see them in `ps`. Sandbox env never holds secrets, by design (AGENTS.md rule 1), so this is acceptable. Keys go through `sbx secret` instead.

## Running the integration test

On validator, as the `forge` user, in a checkout of this repo:

```bash
bun install
FORGE_INTEGRATION=1 bun test test/integration
# also run Claude Code on a toy ticket (a few cents of model use):
FORGE_INTEGRATION=1 FORGE_CLAUDE=1 bun test test/integration
```
