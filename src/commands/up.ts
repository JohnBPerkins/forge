/**
 * `forge up` runs the loop and serves the app until SIGTERM or SIGINT. It
 * takes the lock, cleans up after a crash, and checks the machine before
 * any work.
 */
import type { Io } from "../cli";
import { ClaudeCodeAdapter } from "../agents/claude-code";
import { gitleaksProblem } from "../checks/secret-scan";
import { ConfigError, loadConfig, type Config } from "../core/config";
import { openState, type Db } from "../core/db";
import { acquireLock, LockError } from "../core/lock";
import { DRAIN_MS, Loop, manifestMaxAgents, recover, type LoopDeps } from "../core/loop";
import { defaultTemplatesDir, forgeHome, type Env } from "../core/paths";
import { VERSION } from "../core/version";
import { CONTROL_POLL_MS, controlToken, controlUrl, syncControl } from "../core/control";
import { PR_POLL_MS, refreshPrs } from "../core/prs";
import { FetchGitHubClient } from "../git/github";
import { ciCredentials, loadCredentials, readOnlyToken, TokenError } from "../git/credentials";
import { SbxError, SbxRunner } from "../runner/sbx";
import { sandboxName } from "../runner/runner";
import { mkdirSync } from "node:fs";
import { forgeCommand } from "./service";
import { releaseTemplateFetcher } from "./update";
import { startAdminServer } from "../server/admin";
import { AgentApi } from "../server/agent";
import { HealthMonitor } from "../core/health";
import { sandboxesAtOnce } from "../core/settings";
import { checkRoom } from "../core/room";
import { GitHubUserAuth } from "../git/github-user";

/** Builds what the loop runs with. Tests pass fakes. `checkHealth` runs the startup health check, which reaches the network. */
export type MakeDeps = (home: string, config: Config, db: Db) => Promise<LoopDeps & { checkHealth?: boolean }>;

/** The real thing: Docker Sandboxes, Claude Code, GitHub. Fails before any work if the machine isn't ready. */
export const realDeps: MakeDeps = async (home, config, db) => {
  const credentials = loadCredentials(home, config);
  // An installed Forge fetches missing templates from its own release; a checkout builds them (bun run templates --load).
  const installed = forgeCommand().length === 1;
  const dir = defaultTemplatesDir();
  mkdirSync(dir, { recursive: true });
  const runner = new SbxRunner([home], "sbx", { dir, ...(installed && { fetch: releaseTemplateFetcher(VERSION) }) }, config.instance);
  await runner.preflight();
  const gitleaks = await gitleaksProblem();
  if (gitleaks !== null) throw new SetupError(`${gitleaks.summary}. Install it as in docs/sbx-notes.md.`);
  return {
    db,
    home,
    config,
    runner,
    agent: new ClaudeCodeAdapter(),
    github: new FetchGitHubClient(credentials),
    credentials,
    ciCredentials: ciCredentials(home),
    maxAgents: manifestMaxAgents(home),
    checkHealth: true,
  };
};

class SetupError extends Error {}

/** How a running `forge up` hears it should stop. Tests call `stop` themselves. */
export type OnStop = (stop: () => void) => void;
const processSignals: OnStop = (stop) => {
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
};

interface Started {
  db: Db;
  deps: LoopDeps & { checkHealth?: boolean };
  release: () => void;
}

async function start(name: string, io: Io, env: Env, make: MakeDeps): Promise<Started | number> {
  const home = forgeHome(env);
  let config: Config;
  try {
    config = loadConfig(home);
  } catch (e) {
    if (e instanceof ConfigError) {
      io.err(`forge ${name}: ${e.message}`);
      return 1;
    }
    throw e;
  }
  let release: () => void;
  try {
    release = acquireLock(home);
  } catch (e) {
    if (e instanceof LockError) {
      io.err(`forge ${name}: ${e.message}`);
      return 1;
    }
    throw e;
  }
  const db = openState(home);
  try {
    const deps = await make(home, config, db);
    const r = await recover(db, deps.runner);
    if (r.sandboxes.length > 0 || r.tickets.length > 0) {
      io.out(`recovered after a crash: stopped ${r.sandboxes.length} sandbox(es), failed ticket(s) ${r.tickets.join(", ") || "none"}`);
    }
    return { db, deps, release };
  } catch (e) {
    db.close();
    release();
    if (e instanceof SetupError || e instanceof SbxError || e instanceof TokenError) {
      io.err(`forge ${name}: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

export async function up(
  args: string[],
  io: Io,
  env: Env,
  make: MakeDeps = realDeps,
  onStop: OnStop = processSignals,
  graceMs = DRAIN_MS,
  prPollMs = PR_POLL_MS,
): Promise<number> {
  if (args.length > 0) {
    io.err("Usage: forge up");
    return 1;
  }
  const s = await start("up", io, env, make);
  if (typeof s === "number") return s;
  const { config } = s.deps;
  // A control repo on GitHub: pull it now and then every minute; a bad commit is refused and the last good copy kept.
  const url = controlUrl(config);
  const pull = async () => {
    if (url === null) return;
    try {
      // Read-only: control-token, or the App's Contents-read token; never one that can write (task 9).
      const r = await syncControl(s.db, s.deps.home, url, controlToken(s.deps.home) ?? (await readOnlyToken(s.deps.credentials, url)));
      if (r.state === "updated") io.out(`forge up: control repo now at ${r.commit.slice(0, 12)}`);
      if (r.state === "rejected") io.err(`forge up: control repo commit ${r.commit.slice(0, 12)} is invalid, keeping the last good copy: ${r.problems.join("; ")}`);
    } catch (e) {
      io.err(`forge up: can't pull the control repo: ${(e as Error).message}`);
    }
  };
  await pull();
  const pulling = url === null ? undefined : setInterval(() => void pull(), CONTROL_POLL_MS);
  // The agent API: the one listener sandboxes may reach, on its own port (src/server/agent.ts).
  const agentApi = new AgentApi({ db: s.db, home: s.deps.home });
  io.out(`forge up: agent API on 127.0.0.1:${agentApi.port}, for agent sandboxes only`);
  const loop = new Loop({ ...s.deps, agentApi }, { log: (l) => io.out(l) });
  // What `forge update` waits for before calling a release good (task 11).
  const health = new HealthMonitor();
  let admin;
  try {
    admin = startAdminServer(
      {
        db: s.db,
        home: s.deps.home,
        owners: config.owners,
        sandboxes: config.sandboxes,
        control: loop,
        github: s.deps.github,
        control_source: config.control,
        token_source: config.token_source,
        time_zone: config.time_zone,
        health,
        ...(s.deps.credentials !== undefined && { credentials: s.deps.credentials }),
        ...(config.github_client_id !== null && { user: new GitHubUserAuth(s.deps.home, config.github_client_id) }),
        github_app_id: config.github_app_id,
        new_repos: config.new_repos,
      },
      config.admin_port,
    );
  } catch (e) {
    await agentApi.stop();
    s.db.close();
    s.release();
    io.err(`forge up: can't serve the admin API on 127.0.0.1:${config.admin_port}: ${(e as Error).message}`);
    return 1;
  }
  io.out(`forge up: admin API on ${admin.url}`);
  if (s.deps.checkHealth === true) {
    void health.run({ runner: s.deps.runner, runsDir: config.runs_dir, sandboxName: sandboxName(config.instance, "health") }).then((h) =>
      io[h.ok ? "out" : "err"](`forge up: health ${h.ok ? "ok" : "check failed"}: ${h.checks.map((c) => `${c.name} ${c.ok ? "ok" : `failed (${c.detail})`}`).join(", ")}`),
    );
  }
  if (config.owners.length === 0) io.out(`forge up: config.yaml lists no owners, so the admin API refuses every request`);
  // Merged or closed PRs drop out of Needs you.
  const prs = setInterval(() => {
    refreshPrs(s.db, s.deps.github).then(
      (r) => r.errors.forEach((e) => io.err(`forge up: checking PR ${e}`)),
      (e: unknown) => io.err(`forge up: checking PRs: ${(e as Error).message}`),
    );
  }, prPollMs);
  let stopping: Promise<void> | undefined;
  onStop(() => {
    io.out("forge up: stopping, no new tickets will be claimed");
    stopping ??= loop.stop(graceMs);
  });
  const atOnce = sandboxesAtOnce(s.db, s.deps.config.sandboxes);
  // Room for the machine's other services (task 10): said, not enforced.
  const room = checkRoom(s.db, atOnce, { cpus: config.sandbox_cpus, memoryGb: config.sandbox_memory_gb });
  if (room !== null) io.err(`forge up: ${room}`);
  io.out(`forge up: running${config.instance === "staging" ? " as the staging instance" : ""} (up to ${atOnce} at once)`);
  try {
    await loop.run();
    await stopping;
    io.out("forge up: stopped");
    return 0;
  } finally {
    clearInterval(prs);
    clearInterval(pulling);
    await admin.stop();
    await agentApi.stop();
    s.db.close();
    s.release();
  }
}
