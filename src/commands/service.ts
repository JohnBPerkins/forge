/**
 * `forge install` / `forge uninstall`: the systemd unit that runs `forge up`
 * as a dedicated user. Run with sudo; everything else Forge does runs as that
 * user.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../cli";
import { defaultRunsDir } from "../core/paths";

export const UNIT_NAME = "forge.service";
const UNIT_DIR = "/etc/systemd/system";

export interface UnitOptions {
  user: string;
  group: string;
  uid: number;
  home: string;
  /** The command that runs Forge, without the `up`. */
  exec: string[];
}

const quote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\])/g, "\\$1")}"`);

export function unitText(o: UnitOptions): string {
  const forgeHome = join(o.home, ".forge");
  const path = [...new Set([dirname(o.exec[0] as string), join(o.home, ".bun", "bin"), join(o.home, ".local", "bin"), "/usr/local/bin", "/usr/bin", "/bin"])];
  return `# Written by "forge install". Remove with "forge uninstall".
[Unit]
Description=Forge: tickets in, sandboxed agent runs, pull requests out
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
  let values: { user?: string | undefined; "dry-run"?: boolean | undefined };
  try {
    ({ values } = parseArgs({ args, options: { user: { type: "string" }, "dry-run": { type: "boolean" } } }));
  } catch (e) {
    io.err(`forge install: ${(e as Error).message}\nUsage: forge install [--user forge] [--dry-run]`);
    return 1;
  }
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
  const text = unitText({ user, group: account.group, uid: account.uid, home: account.home, exec: deps.command });
  if (values["dry-run"] === true) {
    io.out(text.trimEnd());
    return 0;
  }
  if (!deps.isRoot()) {
    io.err('forge install: writing the systemd unit needs root; run it with sudo (or use --dry-run to see the unit)');
    return 1;
  }
  const forgeHome = join(account.home, ".forge");
  if (!existsSync(join(forgeHome, "config.yaml"))) {
    io.err(`forge install: ${forgeHome} isn't set up; run "forge init" as ${user} first`);
    return 1;
  }
  const file = join(deps.unitDir, UNIT_NAME);
  writeFileSync(file, text, { mode: 0o644 });
  io.out(`wrote ${file}`);
  for (const step of [["daemon-reload"], ["enable", "--now", UNIT_NAME]]) {
    const r = deps.systemctl(step);
    if (r.code !== 0) {
      io.err(`forge install: systemctl ${step.join(" ")} failed: ${r.out}`);
      return 1;
    }
  }
  io.out(`enabled and started ${UNIT_NAME}, running "forge up" as ${user}`);
  io.out(`  logs:   journalctl -u forge -f`);
  io.out(`  status: systemctl status forge, or the app (docs/validator.md)`);
  io.out(`  runs:   ${defaultRunsDir(forgeHome)} (unless config.yaml sets runs_dir)`);
  return 0;
}

export async function uninstall(args: string[], io: Io, deps: ServiceDeps = realServiceDeps()): Promise<number> {
  if (args.length > 0) {
    io.err("Usage: forge uninstall");
    return 1;
  }
  if (!deps.isRoot()) {
    io.err("forge uninstall: removing the systemd unit needs root; run it with sudo");
    return 1;
  }
  const file = join(deps.unitDir, UNIT_NAME);
  if (!existsSync(file)) {
    io.out(`${UNIT_NAME} isn't installed`);
    return 0;
  }
  // Stopping drains running tickets for up to 30 minutes, as on any stop.
  io.out(`stopping ${UNIT_NAME} (running tickets get up to 30 minutes to finish)`);
  const stop = deps.systemctl(["disable", "--now", UNIT_NAME]);
  if (stop.code !== 0) {
    io.err(`forge uninstall: systemctl disable --now failed: ${stop.out}`);
    return 1;
  }
  rmSync(file);
  deps.systemctl(["daemon-reload"]);
  io.out(`removed ${file}. Forge's files (~/.forge, the run folders) are untouched.`);
  return 0;
}
