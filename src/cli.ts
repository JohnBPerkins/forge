#!/usr/bin/env bun
import pkg from "../package.json" with { type: "json" };
import { init } from "./commands/init";
import { install, uninstall } from "./commands/service";
import { up } from "./commands/up";
import { update } from "./commands/update";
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
  up                   run Forge and serve the app until stopped (SIGTERM drains)
  usage                spend and tokens, overall, per project, per day
  install|uninstall    manage the systemd service (run with sudo)
  update <tag>         install a release: check, drain, back up, swap, restart (sudo)
  version              print the version
  help                 show this message

Tickets, their logs and project rules live in the app: see docs/validator.md.`;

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
  if (command === "usage") return usage(rest, io, env);
  if (command === "up") return up(rest, io, env);
  if (command === "install") return install(rest, io);
  if (command === "uninstall") return uninstall(rest, io);
  if (command === "update") return update(rest, io);

  io.err(`forge: unknown command "${command}". Run "forge help".`);
  return 1;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
