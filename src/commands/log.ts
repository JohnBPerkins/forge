/** `forge log <ticket-id>`: the ticket's audit log, oldest first. */
import type { Io } from "../cli";
import { ConfigError, loadConfig } from "../core/config";
import { openState } from "../core/db";
import { formatEvent } from "../core/describe";
import { ticketEvents } from "../core/events";
import { forgeHome, type Env } from "../core/paths";
import { getTicket } from "../core/tickets";

export async function log(args: string[], io: Io, env: Env): Promise<number> {
  const [raw, ...extra] = args;
  const id = Number(raw);
  if (raw === undefined || extra.length > 0 || !Number.isInteger(id) || id < 1) {
    io.err("Usage: forge log <ticket-id>");
    return 1;
  }
  const home = forgeHome(env);
  try {
    loadConfig(home);
  } catch (e) {
    if (e instanceof ConfigError) {
      io.err(`forge log: ${e.message}`);
      return 1;
    }
    throw e;
  }
  const db = openState(home);
  try {
    const t = getTicket(db, id);
    if (t === null) {
      io.err(`forge log: no ticket ${id}`);
      return 1;
    }
    io.out(`Ticket ${t.id} (${t.project}): ${t.title}`);
    io.out(`State: ${t.state}${t.reason !== null ? `: ${t.reason}` : ""}`);
    io.out("");
    for (const e of ticketEvents(db, id)) for (const line of formatEvent(e)) io.out(line);
    return 0;
  } finally {
    db.close();
  }
}
