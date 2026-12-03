#!/usr/bin/env bun
import pkg from "../package.json" with { type: "json" };
import { init } from "./commands/init";
import { log } from "./commands/log";
import { ticket } from "./commands/ticket";
import { install, uninstall } from "./commands/service";
import { status } from "./commands/status";
import { runOnce, up } from "./commands/up";
import { usage } from "./commands/usage";
import type { Env } from "./core/paths";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const HELP = `forge ${pkg.version}

Usage: forge <command> [options]

Commands:
  init                 set up ~/.forge (config, control repo)
  ticket add|list|show manage tickets
  run-once             work the oldest queued ticket
  up                   run the loop until stopped (SIGTERM drains)
  usage                spend and tokens, overall, per project, per day
  log <ticket-id>      show the audit log for a ticket
  install|uninstall    manage the systemd service (run with sudo)
  status               show running tickets and recent events
  version              print the version
  help                 show this message`;

const defaultIo: Io = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

/** Run the CLI and return the process exit code. */
export async function main(argv: string[], io: Io = defaultIo, env: Env = process.env): Promise<number> {
  const [command, ...rest] = argv;

  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    io.out(HELP);
    return 0;
  }

  if (command === "version" || command === "--version" || command === "-v") {
    io.out(pkg.version);
    return 0;
  }

  if (command === "init") return init(io, env);
  if (command === "ticket") return ticket(rest, io, env);
  if (command === "usage") return usage(rest, io, env);
  if (command === "log") return log(rest, io, env);
  if (command === "up") return up(rest, io, env);
  if (command === "install") return install(rest, io);
  if (command === "uninstall") return uninstall(rest, io);
  if (command === "status") return status(rest, io, env);
  if (command === "run-once") return runOnce(rest, io, env);

  io.err(`forge: unknown command "${command}". Run "forge help".`);
  return 1;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
