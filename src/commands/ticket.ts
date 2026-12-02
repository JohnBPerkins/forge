import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../cli";
import { ConfigError, loadConfig } from "../core/config";
import { openState } from "../core/db";
import { loadManifest, ManifestError } from "../core/manifest";
import { forgeHome, type Env } from "../core/paths";
import { addTicket, getTicket, listTickets, TICKET_STATES, type Ticket, type TicketState } from "../core/tickets";

const USAGE = `Usage:
  forge ticket add <project> "<title>" [--body-file <file>] [--accept "<command>"]
  forge ticket list [--state <${TICKET_STATES.join("|")}>]
  forge ticket show <id>`;

class UsageError extends Error {}

/** node:util parseArgs throws a TypeError with an ERR_PARSE_ARGS_* code on a bad option. */
function isParseArgsError(e: unknown): e is TypeError {
  return e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS");
}

/** `forge ticket add|list|show`. */
export async function ticket(args: string[], io: Io, env: Env, cwd: string = process.cwd()): Promise<number> {
  const [sub, ...rest] = args;
  try {
    const home = forgeHome(env);
    loadConfig(home);
    switch (sub) {
      case "add":
        return add(home, rest, io, cwd);
      case "list":
        return list(home, rest, io);
      case "show":
        return show(home, rest, io);
      default:
        throw new UsageError(sub === undefined ? "missing subcommand" : `unknown subcommand "${sub}"`);
    }
  } catch (e) {
    if (e instanceof UsageError || isParseArgsError(e)) {
      io.err(`forge ticket: ${e.message}\n${USAGE}`);
      return 1;
    }
    if (e instanceof ConfigError || e instanceof ManifestError) {
      io.err(`forge ticket: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

function add(home: string, args: string[], io: Io, cwd: string): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { "body-file": { type: "string" }, accept: { type: "string" } },
  });
  const [project, title, ...extra] = positionals;
  if (project === undefined || title === undefined || title.trim() === "") {
    throw new UsageError("add needs a project and a title");
  }
  if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}" (quote the title)`);
  if (values.accept !== undefined && values.accept.trim() === "") throw new UsageError("--accept needs a command");

  loadManifest(home, project);

  let body = "";
  if (values["body-file"] !== undefined) {
    try {
      body = readFileSync(resolve(cwd, values["body-file"]), "utf8");
    } catch (e) {
      throw new UsageError(`can't read --body-file: ${(e as Error).message}`);
    }
  }

  const db = openState(home);
  try {
    const t = addTicket(db, {
      project,
      title: title.trim(),
      body,
      ...(values.accept !== undefined && { accept: values.accept.trim() }),
    });
    io.out(`added ticket ${t.id} to ${project}: ${t.title}`);
  } finally {
    db.close();
  }
  return 0;
}

function list(home: string, args: string[], io: Io): number {
  const { values } = parseArgs({ args, options: { state: { type: "string" } } });
  const state = values.state;
  if (state !== undefined && !(TICKET_STATES as readonly string[]).includes(state)) {
    throw new UsageError(`--state must be one of ${TICKET_STATES.join(", ")}`);
  }

  const db = openState(home);
  let tickets: Ticket[];
  try {
    tickets = listTickets(db, state as TicketState | undefined);
  } finally {
    db.close();
  }
  if (tickets.length === 0) {
    io.out(state === undefined ? "no tickets" : `no ${state} tickets`);
    return 0;
  }
  const table = [["ID", "STATE", "PROJECT", "TITLE"], ...tickets.map((t) => [String(t.id), t.state, t.project, t.title])];
  const widths = [0, 1, 2].map((i) => Math.max(...table.map((r) => (r[i] as string).length)));
  for (const r of table) io.out(r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd());
  return 0;
}

function show(home: string, args: string[], io: Io): number {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  const [raw, ...extra] = positionals;
  if (raw === undefined || extra.length > 0 || !/^\d+$/.test(raw)) throw new UsageError("show needs one ticket id");

  const db = openState(home);
  let t: Ticket | null;
  try {
    t = getTicket(db, Number(raw));
  } finally {
    db.close();
  }
  if (t === null) {
    io.err(`forge ticket: no ticket ${raw}`);
    return 1;
  }
  io.out(`ticket ${t.id}: ${t.title}`);
  io.out(`project: ${t.project}`);
  io.out(`state:   ${t.state}${t.reason !== null ? ` (${t.reason})` : ""}`);
  io.out(`accept:  ${t.accept ?? "(none)"}`);
  io.out(`created: ${t.created_at}`);
  io.out(`updated: ${t.updated_at}`);
  if (t.body !== "") {
    io.out("");
    io.out(t.body.trimEnd());
  }
  return 0;
}
