/**
 * Sandbox runners. Forge talks to sandboxes only through this interface, so
 * tests use `FakeRunner` and validator uses `SbxRunner` (Docker Sandboxes).
 */
import { isInside } from "../core/paths";

export interface SandboxSpec {
  /** Unique name, e.g. `forge-run-12`; crash recovery finds sandboxes by it. */
  name: string;
  /** The one host folder mounted into the sandbox, read-write. */
  mount: string;
  /** Hosts the sandbox may reach. Empty means no network. */
  egress: string[];
  cpus: number;
  memoryGb: number;
  /** Environment for every command run in the sandbox. Never a GitHub token. */
  env: Record<string, string>;
  /**
   * What the sandbox is for. "agent" includes the agent tool (Claude Code);
   * "plain" (the default) is a bare shell, as used for Forge's own checks.
   */
  kind?: "agent" | "plain";
  /**
   * An Anthropic API key for this sandbox alone (Phase 4 task 12), for a
   * project on an API key. sbx keeps it in its own secret store, scoped to
   * this sandbox, and its proxy adds it to requests to Anthropic: it never
   * enters the sandbox's environment, files or mounts. Absent: the owner's
   * subscription login, as before.
   */
  modelKey?: string;
}

export interface OutputLine {
  stream: "stdout" | "stderr";
  line: string;
}

export interface ExecHandle {
  /** Output lines in the order they arrive, ending when the command exits. */
  lines: AsyncIterable<OutputLine>;
  /** The command's exit code. Non-zero if it was killed. */
  exited: Promise<number>;
  kill(): void;
}

export interface ExecOptions {
  /** Working folder, relative to the mount. Defaults to the mount itself. */
  cwd?: string;
  env?: Record<string, string>;
  /** Run as root instead of the sandbox's own user, for setup the agent mustn't be able to undo. */
  root?: boolean;
}

export interface Sandbox {
  readonly name: string;
  /** Where the mount appears inside the sandbox. */
  readonly workdir: string;
  exec(argv: string[], opts?: ExecOptions): ExecHandle;
}

export interface Runner {
  /** The name a sandbox reaches this machine by; absent means 127.0.0.1 (the fake runner runs on the host). */
  readonly hostAlias?: string;
  start(spec: SandboxSpec): Promise<Sandbox>;
  /** Stop and destroy a sandbox by name. Stopping one that doesn't exist is not an error. */
  stop(name: string): Promise<void>;
  /** Names of the sandboxes that exist now, including ones left by a crashed Forge. */
  list(): Promise<string[]>;
}

export const SANDBOX_PREFIX = "forge-";

/**
 * Which Forge on this machine (Phase 4 task 11): the main one, or a staging
 * one with its own data folder and port. Their sandboxes are named apart, and
 * each only ever lists, recovers and stops its own.
 */
export type Instance = "production" | "staging";

const prefixOf = (instance: Instance) => (instance === "staging" ? `${SANDBOX_PREFIX}staging-` : SANDBOX_PREFIX);

/** A sandbox's name: `forge-run-12`, or `forge-staging-run-12` on staging; `forge-health` has no number. */
export function sandboxName(instance: Instance, kind: "run" | "check" | "health", id?: number): string {
  return `${prefixOf(instance)}${kind}${id === undefined ? "" : `-${id}`}`;
}

/** Whether a sandbox is this instance's: an exact match, so the main Forge never touches staging's or the other way round. */
export function ownsSandbox(instance: Instance, name: string): boolean {
  return new RegExp(`^${prefixOf(instance)}((run|check)-\\d+|health)$`).test(name);
}

export class SandboxSpecError extends Error {
  override name = "SandboxSpecError";
}

/**
 * Checks every runner makes before starting a sandbox. `forbidden` holds the
 * control folder: nothing in it may ever be mounted (AGENTS.md rule 2).
 */
export function assertSpecAllowed(spec: SandboxSpec, forbidden: readonly string[]): void {
  if (!spec.name.startsWith(SANDBOX_PREFIX)) {
    throw new SandboxSpecError(`sandbox name "${spec.name}" must start with "${SANDBOX_PREFIX}"`);
  }
  for (const f of forbidden) {
    if (isInside(spec.mount, f) || isInside(f, spec.mount)) {
      throw new SandboxSpecError(`refusing to mount ${spec.mount}: it overlaps ${f}`);
    }
  }
  if (!Number.isFinite(spec.cpus) || spec.cpus <= 0 || !Number.isFinite(spec.memoryGb) || spec.memoryGb <= 0) {
    throw new SandboxSpecError("every sandbox needs a CPU and memory cap");
  }
}

/**
 * The runner can't start sandboxes for now, for a reason outside Forge that
 * passes on its own (Docker Hub's pull limit). Trying again later may work.
 */
export class RunnerBusyError extends Error {
  override name = "RunnerBusyError";
}
