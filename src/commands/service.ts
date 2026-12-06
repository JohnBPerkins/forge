/**
 * `forge install` / `forge uninstall`: the systemd unit that runs `forge up`
 * as a dedicated user. Run with sudo; everything else Forge does runs as that
 * user.
 */
import { chmodSync, copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../cli";
import { ConfigError, loadConfig } from "../core/config";
import { defaultRunsDir } from "../core/paths";

export const UNIT_NAME = "forge.service";
const UNIT_DIR = "/etc/systemd/system";

/**
 * Which Forge on this machine a command means (Phase 4 task 11): the main one,
 * or with --staging a second one with its own unit, binary and data folder,
 * for trying a release before the main one gets it. Both run as the same user;
 * staging's config.yaml says `instance: staging` and has its own admin_port.
 */
export interface Target {
  unit: string;
  /** Under the user's home. */
  dir: ".forge" | ".forge-staging";
  /** Its binary, from the main one's path. */
  binary: (main: string) => string;
}

export const MAIN: Target = { unit: UNIT_NAME, dir: ".forge", binary: (b) => b };
export const STAGING: Target = { unit: "forge-staging.service", dir: ".forge-staging", binary: (b) => `${b}-staging` };

export interface UnitOptions {
  user: string;
  group: string;
  uid: number;
  home: string;
  /** The command that runs Forge, without the `up`. */
  exec: string[];
  /** Its data folder under `home`; the main instance's by default. */
  dir?: Target["dir"];
}

const quote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\])/g, "\\$1")}"`);

export function unitText(o: UnitOptions): string {
  const forgeHome = join(o.home, o.dir ?? ".forge");
  const path = [...new Set([dirname(o.exec[0] as string), join(o.home, ".bun", "bin"), join(o.home, ".local", "bin"), "/usr/local/bin", "/usr/bin", "/bin"])];
  const staging = o.dir === ".forge-staging";
  return `# Written by "forge install${staging ? " --staging" : ""}". Remove with "forge uninstall${staging ? " --staging" : ""}".
[Unit]
Description=Forge${staging ? " (staging)" : ""}: tickets in, sandboxed agent runs, pull requests out
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=${o.user}
Group=${o.group}
WorkingDirectory=${o.home}
Environment=HOME=${o.home}
Environment=FORGE_HOME=${forgeHome}
Environment=XDG_RUNTIME_DIR=/run/user/${o.uid}
Environment=PATH=${path.join(":")}
ExecStart=${[...o.exec, "up"].map(quote).join(" ")}
# A crash restarts Forge, which then cleans up after itself; a clean stop doesn't.
Restart=on-failure
RestartSec=10
# On stop, SIGTERM goes to Forge alone, which stops claiming work and waits up to
# 30 minutes for running tickets; only then does systemd kill what's left.
KillMode=mixed
KillSignal=SIGTERM
TimeoutStopSec=31min
# systemd's sandboxing, kept to what sbx (KVM, its own daemon and network) still works under.
NoNewPrivileges=yes
ProtectSystem=full
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
LockPersonality=yes
SystemCallArchitectures=native
UMask=0077

[Install]
WantedBy=multi-user.target
`;
}

/** The command that runs this Forge: the compiled binary, or bun with the entry script in a checkout. */
export function forgeCommand(execPath: string = process.execPath, main: string = Bun.main): string[] {
  return main.endsWith(".ts") ? [execPath, main] : [execPath];
}

export interface Account {
  user: string;
  uid: number;
  gid: number;
  group: string;
  home: string;
}

/** Look up a user with getent. */
export function lookupAccount(user: string): Account | null {
  const run = (args: string[]) => {
    try {
      const p = Bun.spawnSync(["getent", ...args], { stdout: "pipe", stderr: "ignore" });
      return p.exitCode === 0 ? p.stdout.toString().trim() : null;
    } catch {
      return null; // no getent: not Linux
    }
  };
  const pw = run(["passwd", user]);
  if (pw === null) return null;
  const [, , uid, gid, , home] = pw.split(":");
  const group = run(["group", gid as string])?.split(":")[0] ?? user;
  return { user, uid: Number(uid), gid: Number(gid), group, home: home as string };
}

export interface ServiceDeps {
  unitDir: string;
  systemctl: (args: string[]) => { code: number; out: string };
  lookup: (user: string) => Account | null;
  isRoot: () => boolean;
  command: string[];
}

export const realServiceDeps = (): ServiceDeps => ({
  unitDir: UNIT_DIR,
  systemctl: (args) => {
    const p = Bun.spawnSync(["systemctl", ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode ?? 1, out: `${p.stdout.toString()}${p.stderr.toString()}`.trim() };
  },
  lookup: lookupAccount,
  isRoot: () => process.getuid?.() === 0,
  command: forgeCommand(),
});

export async function install(args: string[], io: Io, deps: ServiceDeps = realServiceDeps()): Promise<number> {
  let values: { user?: string | undefined; "dry-run"?: boolean | undefined; staging?: boolean | undefined };
  try {
    ({ values } = parseArgs({ args, options: { user: { type: "string" }, "dry-run": { type: "boolean" }, staging: { type: "boolean" } } }));
  } catch (e) {
    io.err(`forge install: ${(e as Error).message}\nUsage: forge install [--user forge] [--staging] [--dry-run]`);
    return 1;
  }
  const t = values.staging === true ? STAGING : MAIN;
  // An installed Forge gives staging its own copy of the binary, so updating one never changes the other.
  const installedBinary = deps.command.length === 1 ? deps.command[0]! : null;
  const exec = installedBinary === null ? deps.command : [t.binary(installedBinary)];
  const user = values.user ?? "forge";
  const account = deps.lookup(user);
  if (account === null) {
    io.err(`forge install: no user "${user}" (or no getent: the service is Linux only). Create the user first (docs/sbx-notes.md).`);
    return 1;
  }
  if (account.uid === 0) {
    io.err("forge install: refusing to run Forge as root; use a dedicated user");
    return 1;
  }
  const text = unitText({ user, group: account.group, uid: account.uid, home: account.home, exec, dir: t.dir });
  if (values["dry-run"] === true) {
    io.out(text.trimEnd());
    return 0;
  }
  if (!deps.isRoot()) {
    io.err('forge install: writing the systemd unit needs root; run it with sudo (or use --dry-run to see the unit)');
    return 1;
  }
  const forgeHome = join(account.home, t.dir);
  if (!existsSync(join(forgeHome, "config.yaml"))) {
    io.err(`forge install: ${forgeHome} isn't set up; run "${t === STAGING ? `FORGE_HOME=${forgeHome} ` : ""}forge init" as ${user} first`);
    return 1;
  }
  if (t === STAGING) {
    const problem = stagingProblem(account.home);
    if (problem !== null) {
      io.err(`forge install --staging: ${problem}`);
      return 1;
    }
    if (installedBinary !== null && !existsSync(exec[0]!)) {
      copyFileSync(installedBinary, exec[0]!);
      chmodSync(exec[0]!, 0o755);
      io.out(`copied ${installedBinary} to ${exec[0]} for staging`);
    }
  }
  const file = join(deps.unitDir, t.unit);
  writeFileSync(file, text, { mode: 0o644 });
  io.out(`wrote ${file}`);
  for (const step of [["daemon-reload"], ["enable", "--now", t.unit]]) {
    const r = deps.systemctl(step);
    if (r.code !== 0) {
      io.err(`forge install: systemctl ${step.join(" ")} failed: ${r.out}`);
      return 1;
    }
  }
  const short = t.unit.replace(/\.service$/, "");
  io.out(`enabled and started ${t.unit}, running "forge up" as ${user}`);
  io.out(`  logs:   journalctl -u ${short} -f`);
  io.out(`  status: systemctl status ${short}, or the app (docs/validator.md)`);
  io.out(`  runs:   ${defaultRunsDir(forgeHome)} (unless config.yaml sets runs_dir)`);
  return 0;
}

/**
 * Why staging's config.yaml can't be used yet, or null: it must say
 * `instance: staging` (so its sandboxes are named apart from the main one's)
 * and listen on a port of its own.
 */
export function stagingProblem(home: string): string | null {
  try {
    const staging = loadConfig(join(home, STAGING.dir));
    if (staging.instance !== "staging") return `${join(home, STAGING.dir, "config.yaml")} must say "instance: staging", so its sandboxes are named apart from the main Forge's`;
    const main = existsSync(join(home, MAIN.dir, "config.yaml")) ? loadConfig(join(home, MAIN.dir)) : null;
    if (main !== null && main.admin_port === staging.admin_port) return `staging's admin_port is ${staging.admin_port}, the same as the main Forge's; give it its own, e.g. 7421`;
    return null;
  } catch (e) {
    if (e instanceof ConfigError) return e.message;
    throw e;
  }
}

export async function uninstall(args: string[], io: Io, deps: ServiceDeps = realServiceDeps()): Promise<number> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--staging")) {
    io.err("Usage: forge uninstall [--staging]");
    return 1;
  }
  const t = args[0] === "--staging" ? STAGING : MAIN;
  if (!deps.isRoot()) {
    io.err("forge uninstall: removing the systemd unit needs root; run it with sudo");
    return 1;
  }
  const file = join(deps.unitDir, t.unit);
  if (!existsSync(file)) {
    io.out(`${t.unit} isn't installed`);
    return 0;
  }
  // Stopping drains running tickets for up to 30 minutes, as on any stop.
  io.out(`stopping ${t.unit} (running tickets get up to 30 minutes to finish)`);
  const stop = deps.systemctl(["disable", "--now", t.unit]);
  if (stop.code !== 0) {
    io.err(`forge uninstall: systemctl disable --now failed: ${stop.out}`);
    return 1;
  }
  rmSync(file);
  deps.systemctl(["daemon-reload"]);
  io.out(`removed ${file}. Forge's files (~/${t.dir}, the run folders) are untouched.`);
  return 0;
}
