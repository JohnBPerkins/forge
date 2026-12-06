/**
 * Docker Sandboxes through the `sbx` CLI: one microVM per sandbox, no host
 * Docker socket. Commands and behaviour are recorded in docs/sbx-notes.md.
 *
 * One-time machine setup, done by a person as the user Forge runs as, never
 * by Forge: install sbx, `sbx login`, `sbx policy init deny-all`, and
 * a one-time Claude `/login` in a sandbox. `preflight()` checks sbx and its
 * Docker login (not the Claude one) and says what's missing, and loads
 * Forge's sandbox templates into sbx if they aren't there yet.
 *
 * Sandboxes start from Forge's templates (src/runner/templates.ts) with
 * `--pull never`, on Docker's kit for that kind of sandbox pinned by digest.
 * sbx still fetches that kit's manifest from Docker Hub on each create, which
 * counts against the Docker account's pull limit. Hitting that limit throws
 * RunnerBusyError, and the run waits (src/runner/patient.ts).
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { TEMPLATES, templateFile, type Template } from "./templates";
import { execHandle } from "./process";
import {
  assertSpecAllowed,
  ownsSandbox,
  RunnerBusyError,
  type ExecHandle,
  type ExecOptions,
  type Instance,
  type Runner,
  type Sandbox,
  type SandboxSpec,
} from "./runner";

export class SbxError extends Error {
  override name = "SbxError";
}

/** What sbx prints when Docker Hub refuses a pull for the account's rate limit (HTTP 429). */
export const PULL_LIMIT = /toomanyrequests|pull rate limit/i;

/** Where preflight finds template tars, and how it gets one that's missing (a release download). */
export interface TemplateSource {
  dir: string;
  /** Puts `<dir>/<file>` in place, or throws. */
  fetch?: (file: string, dest: string) => Promise<void>;
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Forge allows each sandbox only its manifest's hosts, which works only if the
 * machine's own policies (those that apply to "all") deny the network by
 * default and allow nothing. Reads the `sbx policy ls` table; anything it can't
 * recognise counts as a problem. Returns the problem, or null.
 */
export function defaultPolicyProblem(table: string): string | null {
  const machineWide = table
    .split("\n")
    .map((l) => l.trim().split(/\s{2,}/))
    .filter((cols) => cols[2] === "all");
  const summary = (cols: string[]) => cols.slice(3).join(" ");
  if (!machineWide.some((c) => /network:.*\bdeny when no rule decides/.test(summary(c)))) {
    return "the machine's default network policy isn't deny-all";
  }
  const open = machineWide.find((c) => /network:[^;]*\ballow\b/.test(summary(c)));
  if (open !== undefined) return `sbx policy "${open[0]}" allows network hosts for every sandbox`;
  return null;
}

/**
 * Whether `sbx secret ls --json` shows a machine-wide Anthropic API key.
 *
 * The subscription login is a machine-wide `anthropic` secret too: sbx holds
 * it and its proxy adds it (validator, 2026-12-06):
 *
 *     {"secrets": [{"scope": "global", "type": "service", "name": "anthropic", "secret": "(oauth configured)"}], ...}
 *
 * That's fine. Anything else for anthropic machine-wide counts as a key, and
 * output Forge can't read counts too, so the check fails safe.
 */
export function hasGlobalApiKey(json: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json === "" ? "{}" : json);
  } catch {
    return json.trim() !== "";
  }
  const rows = Array.isArray(parsed) ? parsed : (parsed as { secrets?: unknown } | null)?.secrets;
  if (rows === undefined) return false;
  if (!Array.isArray(rows)) return true;
  return rows.some((r) => {
    const s = r as { scope?: unknown; name?: unknown; secret?: unknown };
    const anthropic = s.name === undefined || s.name === "anthropic";
    const global = s.scope === undefined || s.scope === "global";
    return anthropic && global && !/^\(oauth configured\)$/i.test(String(s.secret ?? "").trim());
  });
}

export class SbxRunner implements Runner {
  /** sbx's proxy maps this to the host's localhost, for ports a sandbox's policy allows as `localhost:<port>`. */
  readonly hostAlias = "host.docker.internal";
  private readonly live = new Map<string, Set<ExecHandle>>();

  /** `forbidden`: folders that may never be mounted (the control folder). `sbx`: the CLI to call. */
  constructor(
    private readonly forbidden: readonly string[],
    private readonly sbx = "sbx",
    private readonly templates?: TemplateSource,
    /** Only this instance's sandboxes are listed (and so recovered and stopped). */
    private readonly instance: Instance = "production",
  ) {}

  /** Run sbx. `input` goes to its stdin: how a secret reaches it, never on the command line. */
  private async run(args: string[], input?: string): Promise<Ran> {
    let proc;
    try {
      proc = Bun.spawn([this.sbx, "--no-input", ...args], { stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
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
    const policy = await this.run(["policy", "ls"]);
    if (policy.code !== 0) throw new SbxError(`sbx policy ls exited ${policy.code}: ${policy.stderr.trim()}`);
    const problem = defaultPolicyProblem(policy.stdout);
    if (problem !== null) {
      throw new SbxError(`${problem}, so sandboxes could reach hosts their manifest doesn't allow. Run "sbx policy init deny-all" and remove machine-wide network allow rules.`);
    }
    // A machine-wide Anthropic API key would quietly move every project on the subscription onto API billing (task 12).
    // The subscription login is a machine-wide anthropic secret too, and that's expected.
    const secrets = await this.run(["secret", "ls", "--global", "--service", "anthropic", "--json"]);
    if (secrets.code === 0 && hasGlobalApiKey(secrets.stdout)) {
      throw new SbxError(`sbx has a machine-wide Anthropic API key, which every sandbox would use instead of the subscription. Remove it with "sbx secret rm anthropic" and sign in again with /login in a claude sandbox if that removes the login too; Forge gives an API key only to the sandboxes of projects with model_key: api`);
    }
    for (const t of Object.values(TEMPLATES)) await this.ensureTemplate(t);
  }

  /** Load a template into sbx unless it's there: from its tar, fetching the tar first if need be. */
  private async ensureTemplate(t: Template): Promise<void> {
    const ls = await this.must(["template", "ls", "--json"]);
    const tag = t.ref.split(":")[1] as string;
    const name = t.name;
    const rows = JSON.parse(ls === "" ? "[]" : ls) as unknown;
    if (Array.isArray(rows) && rows.some((r) => JSON.stringify(r).includes(name) && JSON.stringify(r).includes(tag))) return;
    if (this.templates === undefined) throw new SbxError(`sandbox template ${t.ref} isn't loaded into sbx. From a checkout, run "bun run templates --load".`);
    const tar = join(this.templates.dir, templateFile(t));
    if (!existsSync(tar)) {
      if (this.templates.fetch === undefined) {
        throw new SbxError(`sandbox template ${t.ref} isn't loaded, and ${tar} doesn't exist. From a checkout, run "bun run templates --load".`);
      }
      try {
        await this.templates.fetch(templateFile(t), tar);
      } catch (e) {
        throw new SbxError(`sandbox template ${t.ref} isn't loaded, and fetching it failed: ${(e as Error).message}`);
      }
    }
    await this.must(["template", "load", tar]);
  }

  async start(spec: SandboxSpec): Promise<Sandbox> {
    assertSpecAllowed(spec, this.forbidden);
    if (!existsSync(spec.mount)) throw new SbxError(`mount ${spec.mount} doesn't exist`);
    const template = TEMPLATES[spec.kind ?? "plain"];
    const create = [
      "create",
      "--name",
      spec.name,
      "--cpus",
      String(spec.cpus),
      "--memory",
      `${Math.round(spec.memoryGb * 1024)}m`,
      "--no-progress",
      "--pull",
      "never",
      "-t",
      template.ref,
      template.base,
      spec.mount,
    ];
    const created = await this.run(create);
    if (created.code !== 0) {
      const why = created.stderr.trim() || created.stdout.trim();
      if (PULL_LIMIT.test(why)) {
        // Nothing should exist yet, but a later try reuses the name.
        await this.stop(spec.name).catch(() => {});
        throw new RunnerBusyError(`Docker Hub's pull limit for sbx's Docker account was reached: ${why}`);
      }
      throw new SbxError(`sbx ${create.join(" ")} exited ${created.code}: ${why}`);
    }
    const handles = new Set<ExecHandle>();
    this.live.set(spec.name, handles);
    try {
      if (spec.egress.length > 0) {
        await this.must(["policy", "allow", "network", "--sandbox", spec.name, spec.egress.join(",")]);
      }
      // The API key for this sandbox alone, on stdin; sbx's proxy adds it to requests to Anthropic.
      if (spec.modelKey !== undefined) {
        const set = await this.run(["secret", "set", "anthropic", "--sandbox", spec.name, "--force"], spec.modelKey);
        if (set.code !== 0) throw new SbxError(`sbx couldn't give ${spec.name} the API key: ${set.stderr.trim() || set.stdout.trim()}`);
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
    if (!(await this.names()).includes(name)) return;
    // A key scoped to it goes first; a sandbox on the subscription has none, so a failure here is fine.
    await this.run(["secret", "rm", "anthropic", "--sandbox", name, "--force"]);
    await this.must(["rm", "--force", name]);
    await Promise.all([...(handles ?? [])].map((h) => h.exited));
  }

  /** This instance's sandboxes, which crash recovery stops: never the other instance's, nor one made by hand. */
  async list(): Promise<string[]> {
    return (await this.names()).filter((n) => ownsSandbox(this.instance, n));
  }

  /** Every sandbox sbx knows, by name. */
  private async names(): Promise<string[]> {
    const rows = JSON.parse(await this.must(["ls", "--json"])) as unknown;
    if (!Array.isArray(rows)) throw new SbxError("sbx ls --json didn't return a list");
    return rows.map((r) => (r as { name?: unknown }).name).filter((n): n is string => typeof n === "string");
  }
}
