/**
 * Docker Sandboxes through the `sbx` CLI: one microVM per sandbox, no host
 * Docker socket. Commands and behaviour are recorded in docs/sbx-notes.md.
 *
 * One-time machine setup, done by a person as the user Forge runs as, never
 * by Forge: install sbx, `sbx login`, `sbx policy init deny-all`, and
 * a one-time Claude `/login` in a sandbox. `preflight()` checks sbx and its
 * Docker login (not the Claude one) and says what's missing.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { execHandle } from "./process";
import {
  assertSpecAllowed,
  SANDBOX_PREFIX,
  type ExecHandle,
  type ExecOptions,
  type Runner,
  type Sandbox,
  type SandboxSpec,
} from "./runner";

export class SbxError extends Error {
  override name = "SbxError";
}

/** sbx's agent kit for each kind of sandbox. */
const KITS = { agent: "claude", plain: "shell" } as const;

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export class SbxRunner implements Runner {
  private readonly live = new Map<string, Set<ExecHandle>>();

  /** `forbidden`: folders that may never be mounted (the control folder). `sbx`: the CLI to call. */
  constructor(
    private readonly forbidden: readonly string[],
    private readonly sbx = "sbx",
  ) {}

  private async run(args: string[]): Promise<Ran> {
    let proc;
    try {
      proc = Bun.spawn([this.sbx, "--no-input", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    } catch (e) {
      throw new SbxError(`can't run ${this.sbx}: ${(e as Error).message}. Install Docker Sandboxes (docs/sbx-notes.md).`);
    }
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  private async must(args: string[]): Promise<string> {
    const r = await this.run(args);
    if (r.code !== 0) throw new SbxError(`sbx ${args.join(" ")} exited ${r.code}: ${r.stderr.trim() || r.stdout.trim()}`);
    return r.stdout;
  }

  /** Check the one-time setup before taking any work. Throws with the command that fixes it. */
  async preflight(): Promise<void> {
    const version = await this.run(["version"]);
    if (version.code !== 0) throw new SbxError(`sbx isn't working: ${version.stderr.trim()}`);
    const ls = await this.run(["ls", "--json"]);
    if (ls.code !== 0) {
      throw new SbxError(
        `sbx can't list sandboxes (${ls.stderr.trim()}). As the user Forge runs as, run "sbx login" and "sbx policy init deny-all".`,
      );
    }
  }

  async start(spec: SandboxSpec): Promise<Sandbox> {
    assertSpecAllowed(spec, this.forbidden);
    if (!existsSync(spec.mount)) throw new SbxError(`mount ${spec.mount} doesn't exist`);
    const kit = KITS[spec.kind ?? "plain"];
    await this.must([
      "create",
      "--name",
      spec.name,
      "--cpus",
      String(spec.cpus),
      "--memory",
      `${Math.round(spec.memoryGb * 1024)}m`,
      "--no-progress",
      kit,
      spec.mount,
    ]);
    const handles = new Set<ExecHandle>();
    this.live.set(spec.name, handles);
    try {
      if (spec.egress.length > 0) {
        await this.must(["policy", "allow", "network", "--sandbox", spec.name, spec.egress.join(",")]);
      }
    } catch (e) {
      await this.stop(spec.name);
      throw e;
    }

    return {
      name: spec.name,
      // sbx mounts the folder at the same absolute path inside the sandbox.
      workdir: spec.mount,
      exec: (argv: string[], opts: ExecOptions = {}): ExecHandle => {
        if (this.live.get(spec.name) !== handles) throw new SbxError(`sandbox ${spec.name} is stopped`);
        const env = { ...spec.env, ...opts.env };
        const args = [this.sbx, "--no-input", "exec", "-w", resolve(spec.mount, opts.cwd ?? ".")];
        if (opts.root === true) args.push("-u", "root");
        for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
        args.push(spec.name, "--", ...argv);
        const proc = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
        const h = execHandle(proc);
        handles.add(h);
        void h.exited.then(() => handles.delete(h));
        return h;
      },
    };
  }

  async stop(name: string): Promise<void> {
    const handles = this.live.get(name);
    this.live.delete(name);
    for (const h of handles ?? []) h.kill();
    if (!(await this.list()).includes(name)) return;
    await this.must(["rm", "--force", name]);
    await Promise.all([...(handles ?? [])].map((h) => h.exited));
  }

  async list(): Promise<string[]> {
    const rows = JSON.parse(await this.must(["ls", "--json"])) as unknown;
    if (!Array.isArray(rows)) throw new SbxError("sbx ls --json didn't return a list");
    return rows
      .map((r) => (r as { name?: unknown }).name)
      .filter((n): n is string => typeof n === "string" && n.startsWith(SANDBOX_PREFIX));
  }
}
