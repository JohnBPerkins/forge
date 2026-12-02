/**
 * A runner for tests: commands run as plain host processes in the mounted
 * folder, with only the sandbox's environment. It isolates nothing, so it is
 * only for scripted commands in tests. It records every spec and command so
 * security tests can inspect what would have entered a sandbox.
 */
import { resolve } from "node:path";
import { assertSpecAllowed, type ExecHandle, type ExecOptions, type Runner, type Sandbox, type SandboxSpec } from "./runner";
import { execHandle } from "./process";

export interface FakeExec {
  sandbox: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  /** Asked to run as root. The fake runs everything as the test's own user. */
  root: boolean;
}

export class FakeRunner implements Runner {
  readonly started: SandboxSpec[] = [];
  readonly execs: FakeExec[] = [];
  private readonly live = new Map<string, Set<ExecHandle>>();

  /** `forbidden`: folders that may never be mounted. `existing`: sandboxes left over from a crash. */
  constructor(
    private readonly forbidden: readonly string[],
    existing: string[] = [],
  ) {
    for (const name of existing) this.live.set(name, new Set());
  }

  async start(spec: SandboxSpec): Promise<Sandbox> {
    assertSpecAllowed(spec, this.forbidden);
    if (this.live.has(spec.name)) throw new Error(`sandbox ${spec.name} already exists`);
    this.started.push(spec);
    const handles = new Set<ExecHandle>();
    this.live.set(spec.name, handles);

    return {
      name: spec.name,
      workdir: spec.mount,
      exec: (argv: string[], opts: ExecOptions = {}): ExecHandle => {
        if (this.live.get(spec.name) !== handles) throw new Error(`sandbox ${spec.name} is stopped`);
        const cwd = resolve(spec.mount, opts.cwd ?? ".");
        const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: spec.mount, ...spec.env, ...opts.env };
        this.execs.push({ sandbox: spec.name, argv, env, cwd, root: opts.root === true });
        const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
        const h = execHandle(proc);
        handles.add(h);
        void h.exited.then(() => handles.delete(h));
        return h;
      },
    };
  }

  async stop(name: string): Promise<void> {
    const handles = this.live.get(name);
    if (handles === undefined) return;
    this.live.delete(name);
    for (const h of handles) h.kill();
    await Promise.all([...handles].map((h) => h.exited));
  }

  async list(): Promise<string[]> {
    return [...this.live.keys()];
  }
}
