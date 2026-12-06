/**
 * Shared setup for the security suite: a full run (workspace, sandbox, agent,
 * checks, push) with a sentinel GitHub token, and helpers to look for that
 * token anywhere it shouldn't be.
 *
 * Sandboxes are fake by default. With FORGE_INTEGRATION=1 (validator, and the
 * security job in CI) they're real Docker Sandboxes, recorded the same way.
 */
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "../../src/agents/adapter";
import { FakeAgent, type FakeAgentScript } from "../../src/agents/fake";
import { runTicket } from "../../src/core/flow";
import { staticCredentials, type Credentials } from "../../src/git/credentials";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner, type FakeExec } from "../../src/runner/fake";
import type { ExecOptions, Runner, Sandbox, SandboxSpec } from "../../src/runner/runner";
import { SbxRunner } from "../../src/runner/sbx";
import { makeToyForge, type ToyOptions } from "../fixtures";
import { tempDir } from "../helpers";

/** A fake token, built at runtime so no scanner ever sees a literal one. */
export const TOKEN = ["ghp", "_", "SecuritySuiteSentinel", "0123456789abcdefXYZ"].join("");
/** The token as it travels to git in the extra header, base64-encoded. */
export const TOKEN_FORMS = [TOKEN, Buffer.from(`x-access-token:${TOKEN}`).toString("base64")];

export const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] };
export const COMMIT_HELLO = 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "add hello"';

export const INTEGRATION = process.env.FORGE_INTEGRATION === "1";

/**
 * Records what a runner starts and runs. When Forge stops a sandbox, it also
 * copies the sandbox's mount as it was then: what the sandbox could see and
 * leave behind, before Forge cleans up the run folder.
 */
export class RecordingRunner implements Runner {
  readonly started: SandboxSpec[] = [];
  readonly execs: FakeExec[] = [];
  /** Sandbox name → a copy of its mount, taken when it was stopped. */
  readonly snapshots = new Map<string, string>();
  constructor(private readonly inner: Runner) {}
  async start(spec: SandboxSpec): Promise<Sandbox> {
    this.started.push(spec);
    const box = await this.inner.start(spec);
    return {
      name: box.name,
      workdir: box.workdir,
      exec: (argv: string[], o: ExecOptions = {}) => {
        this.execs.push({ sandbox: spec.name, argv, env: { ...spec.env, ...o.env }, cwd: o.cwd ?? "", root: o.root === true });
        return box.exec(argv, o);
      },
    };
  }
  async stop(name: string): Promise<void> {
    const spec = this.started.find((s) => s.name === name);
    if (spec !== undefined && !this.snapshots.has(name) && existsSync(spec.mount)) {
      const copy = tempDir();
      cpSync(spec.mount, copy, { recursive: true, verbatimSymlinks: true });
      this.snapshots.set(name, copy);
    }
    await this.inner.stop(name);
  }
  list = () => this.inner.list();
}

/**
 * `fake: true` keeps a test on the fake runner even with FORGE_INTEGRATION=1,
 * for a test of what Forge asks of a runner that uses host files a real sandbox can't see.
 */
export async function runWith(script: FakeAgentScript, opts: ToyOptions & { agent?: AgentAdapter; fake?: boolean; ci?: string; ciCredentials?: Credentials; modelKey?: string } = {}) {
  // A project on an API key (Phase 4 task 12): the key in secrets/, and model_key: api in its manifest.
  const forge = await makeToyForge(opts.modelKey === undefined ? opts : { ...opts, manifestExtra: `${opts.manifestExtra ?? ""}model_key: api\n` });
  if (opts.modelKey !== undefined) writeFileSync(join(forge.home, "secrets", "anthropic-api-key"), `${opts.modelKey}\n`, { mode: 0o600 });
  // A ticket the owner allowed to change CI (Phase 4 task 17).
  if (opts.ci !== undefined) forge.db.run("UPDATE tickets SET ci = ? WHERE id = ?", [opts.ci, forge.ticketId]);
  const mainBefore = (await git(forge.origin, ["rev-parse", "refs/heads/main"])).trim();
  const runner = new RecordingRunner(INTEGRATION && opts.fake !== true ? new SbxRunner([forge.home]) : new FakeRunner([forge.home]));
  const github = new FakeGitHubClient();
  const outcome = await runTicket(
    {
      db: forge.db,
      home: forge.home,
      config: forge.config,
      runner,
      agent: opts.agent ?? new FakeAgent(script),
      github,
      credentials: staticCredentials(TOKEN),
      ...(opts.ciCredentials !== undefined && { ciCredentials: opts.ciCredentials }),
    },
    forge.ticketId,
  );
  // On real sandboxes, say how each run ended, so a CI failure shows why.
  if (INTEGRATION) console.log(`run ended ${outcome.state}: ${outcome.reason ?? ""}`);
  const refs = (await git(forge.origin, ["for-each-ref", "--format=%(refname)"])).trim().split("\n");
  const mainAfter = (await git(forge.origin, ["rev-parse", "refs/heads/main"])).trim();
  return { forge, runner, github, outcome, refs, mainBefore, mainAfter };
}

/** Files under `dir` (symlinks not followed) whose bytes contain any form of the token. */
export function filesWithToken(dir: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && TOKEN_FORMS.some((t) => readFileSync(full).includes(t))) hits.push(full);
    }
  };
  walk(dir);
  return hits;
}

export const containsToken = (text: string): boolean => TOKEN_FORMS.some((t) => text.includes(t));
