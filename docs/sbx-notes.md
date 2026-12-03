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
| Create, one host folder, caps | `sbx --no-input create --name forge-run-<id> --cpus 2 --memory 4096m --no-progress <kit> <mount>` | docs |
| Kit | `claude` for agent runs, `shell` for check sandboxes (no Claude Code and none of its Anthropic allow rules) | docs |
| Where the mount appears | the same absolute path inside the sandbox; nothing else is mounted | docs |
| Network allowlist | `sbx policy allow network --sandbox <name> host1,host2`, on top of the `deny-all` default | docs, and validator 2026-12-03: allowed hosts answer normally; anything else gets **HTTP 403 from sbx's proxy**, not a failed connection. `preflight()` refuses to run unless the machine's own policies (`APPLIES TO all` in `sbx policy ls`) are deny-all and allow no hosts. A sandbox's own rules show as `sandbox:<name>` and are removed along with the sandbox. |
| Run a command | `sbx --no-input exec -w <abs dir> -e K=V … <name> -- argv…` | docs |
| Exit code | the command's own; 125 if sbx couldn't run it | docs |
| Separate stdout and stderr | yes | validator, 2026-12-03 |
| Lines streamed before exit | yes | validator, 2026-12-03 |
| Killing `sbx exec` stops the command inside | yes (Forge also stops the whole sandbox on timeouts) | validator, 2026-12-03 |
| List | `sbx ls --json`: a top-level array of objects with `name` | docs |
| Destroy | `sbx rm --force <name>`, which also works on a running sandbox; without `--force` it asks for confirmation | docs |
| Owner (uid) of files written into the mount | the host user running sbx (uid 1001, `forge`), though the agent is uid 1000 inside. Forge can read and delete them. | validator, 2026-12-03 |

## Model credential

Forge uses the Claude subscription: one `/login`, which sbx copies into every `claude` sandbox (details below). The user decided on 2026-12-03 that the agent may read that token. Nothing else leaves the host: no GitHub token, nothing under `~/.forge`. The alternative, which keeps the credential out of the sandbox, is an API key:


`sbx secret set anthropic` stores the key on the host (Secret Service, or `~/.config/com.docker.sandboxes/` on a headless server). sbx's proxy adds it to HTTPS requests to Anthropic's hosts, so the sandbox only sees a placeholder. The plan's Phase 2 "model-key relay" isn't needed for keeping the key out of the sandbox. It may still be wanted for counting spend.

## Claude Code in the `claude` kit

- The kit resolves to `docker.io/sbx/claude:latest` (seen on validator, 2026-12-03), so the Claude Code version isn't pinned. It doesn't read the host's `~/.claude`.
- A subscription login (`/login`, run once in any `claude` sandbox) carries over to new sandboxes (seen on validator, 2026-12-03). sbx does this by copying the **real** login into every sandbox: `~/.claude/.credentials.json` holds the access token (`sk-ant-oat01…`) and the refresh token (`sk-ant-ort01…`), and `SBX_CRED_ANTHROPIC_MODE=none`, so no proxy is involved.
  - The agent can therefore read the subscription token. An API key set with `sbx secret set anthropic` stays on the host.
  - gitleaks' default rules miss these tokens, so Forge's scan adds its own rule (`anthropic-oauth-token`).
  - Decided: the subscription, with the token readable by the agent (see Model credential). Signing out of all sessions on claude.ai cuts off any copy.
- Before the agent starts, `ClaudeCodeAdapter` writes `/etc/claude-code/managed-settings.json` with `sbx exec -u root`, root-owned and mode 644. The file:
  - accepts file edits inside the run folder (`acceptEdits`); an edit anywhere else would need a prompt, and in `-p` mode nobody answers, so it's refused;
  - allows shell commands;
  - turns off bypass mode;
  - sets `DISABLE_AUTOUPDATER=1` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
- Shell commands can write anywhere inside the VM. The VM is what contains them, not Claude Code.
- The run: `claude -p "<.forge/prompt.md>" --output-format stream-json --verbose --model <model> --permission-mode acceptEdits --allowedTools Bash --no-session-persistence`, from the run folder. The prompt is read from its file inside the sandbox, so it isn't on the host's command line.
- Seen on validator, 2026-12-03:
  - `-u root` works (uid 0).
  - The agent runs as `agent` (uid 1000), in the `sudo` and `docker` groups, and can `sudo` without a password. So the managed settings file is advice the agent could undo, not a lock. The boundary is the microVM: its one mount, its network policy, and no credentials beyond the Claude login.
  - The kit had Claude Code 2.1.334.
  - The toy ticket ran end to end on the subscription: one commit, a valid `result.json`, $0.09 by Claude Code's own report.
- **To confirm:** how to pin the version. Probably a saved template (`sbx template save`) with a versioned tag.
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
