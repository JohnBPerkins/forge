import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forgeCommand, install, lookupAccount, uninstall, unitText, type ServiceDeps } from "../../src/commands/service";
import { capture, tempDir } from "../helpers";

const UNIT = `# Written by "forge install". Remove with "forge uninstall".
[Unit]
Description=Forge: tickets in, sandboxed agent runs, pull requests out
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=forge
Group=forge
WorkingDirectory=/home/forge
Environment=HOME=/home/forge
Environment=FORGE_HOME=/home/forge/.forge
Environment=XDG_RUNTIME_DIR=/run/user/1001
Environment=PATH=/usr/local/bin:/home/forge/.bun/bin:/home/forge/.local/bin:/usr/bin:/bin
ExecStart=/usr/local/bin/forge up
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

describe("the unit", () => {
  test("runs forge up as the user, restarts on a crash and outlasts the 30-minute drain", () => {
    expect(unitText({ user: "forge", group: "forge", uid: 1001, home: "/home/forge", exec: ["/usr/local/bin/forge"] })).toBe(UNIT);
  });

  test("from a checkout, it runs bun with the entry script", () => {
    expect(forgeCommand("/home/forge/.bun/bin/bun", "/home/forge/forge/src/cli.ts")).toEqual(["/home/forge/.bun/bin/bun", "/home/forge/forge/src/cli.ts"]);
    expect(forgeCommand("/usr/local/bin/forge", "/$bunfs/root/forge")).toEqual(["/usr/local/bin/forge"]);
    const text = unitText({ user: "forge", group: "forge", uid: 1001, home: "/home/forge", exec: ["/home/forge/.bun/bin/bun", "/home/forge/my forge/src/cli.ts"] });
    expect(text).toContain('ExecStart=/home/forge/.bun/bin/bun "/home/forge/my forge/src/cli.ts" up');
  });
});

describe("forge install and uninstall", () => {
  function deps(over: Partial<ServiceDeps> = {}) {
    const unitDir = tempDir();
    const home = tempDir();
    mkdirSync(join(home, ".forge"));
    writeFileSync(join(home, ".forge", "config.yaml"), "control: local\n");
    const calls: string[][] = [];
    const d: ServiceDeps = {
      unitDir,
      systemctl: (args) => {
        calls.push(args);
        return { code: 0, out: "" };
      },
      lookup: (user) => (user === "forge" ? { user, uid: 1001, gid: 1001, group: "forge", home } : null),
      isRoot: () => true,
      command: ["/usr/local/bin/forge"],
      ...over,
    };
    return { d, calls, unitDir, home, file: join(unitDir, "forge.service") };
  }

  test("writes the unit, reloads systemd, and enables and starts it", async () => {
    const t = deps();
    const io = capture();
    expect(await install([], io, t.d)).toBe(0);
    expect(readFileSync(t.file, "utf8")).toBe(unitText({ user: "forge", group: "forge", uid: 1001, home: t.home, exec: ["/usr/local/bin/forge"] }));
    expect(t.calls).toEqual([["daemon-reload"], ["enable", "--now", "forge.service"]]);
    expect(io.stdout.join("\n")).toContain("journalctl -u forge -f");
  });

  test("--dry-run prints the unit and touches nothing", async () => {
    const t = deps({ isRoot: () => false });
    const io = capture();
    expect(await install(["--dry-run"], io, t.d)).toBe(0);
    expect(io.stdout.join("\n")).toContain("ExecStart=/usr/local/bin/forge up");
    expect(existsSync(t.file)).toBe(false);
    expect(t.calls).toEqual([]);
  });

  test.each([
    ["without root", { isRoot: () => false }, [], "needs root"],
    ["for a user that doesn't exist", {}, ["--user", "nobody-here"], 'no user "nobody-here"'],
    ["to run as root", { lookup: () => ({ user: "root", uid: 0, gid: 0, group: "root", home: "/root" }) }, ["--user", "root"], "refusing to run Forge as root"],
  ] as const)("refuses %s", async (_, over, args, message) => {
    const t = deps(over);
    const io = capture();
    expect(await install([...args], io, t.d)).toBe(1);
    expect(io.stderr.join("")).toContain(message);
    expect(existsSync(t.file)).toBe(false);
  });

  test("refuses a user who hasn't run forge init", async () => {
    const t = deps({ lookup: (user) => ({ user, uid: 1001, gid: 1001, group: "forge", home: tempDir() }) });
    const io = capture();
    expect(await install([], io, t.d)).toBe(1);
    expect(io.stderr.join("")).toContain('run "forge init" as forge first');
  });

  test("a failing systemctl is reported", async () => {
    const t = deps({ systemctl: (args) => ({ code: args[0] === "enable" ? 1 : 0, out: "Unit file is masked" }) });
    const io = capture();
    expect(await install([], io, t.d)).toBe(1);
    expect(io.stderr.join("")).toContain("systemctl enable --now forge.service failed: Unit file is masked");
  });

  test("uninstall stops and disables the service, then removes the unit", async () => {
    const t = deps();
    await install([], capture(), t.d);
    t.calls.length = 0;
    const io = capture();
    expect(await uninstall([], io, t.d)).toBe(0);
    expect(t.calls).toEqual([["disable", "--now", "forge.service"], ["daemon-reload"]]);
    expect(existsSync(t.file)).toBe(false);
    expect(io.stdout.join("\n")).toContain("Forge's files (~/.forge, the run folders) are untouched");
  });

  test("uninstall when nothing is installed is fine", async () => {
    const t = deps();
    const io = capture();
    expect(await uninstall([], io, t.d)).toBe(0);
    expect(io.stdout).toEqual(["forge.service isn't installed"]);
    expect(t.calls).toEqual([]);
  });

  test.skipIf(process.platform !== "linux")("lookupAccount reads the account database", () => {
    expect(lookupAccount("root")).toMatchObject({ user: "root", uid: 0, home: "/root" });
    expect(lookupAccount("no-such-user-forge-test")).toBeNull();
  });
});
