/** `forge log <ticket-id>`: the ticket's audit log, oldest first. */
import { checkLine, type CheckResult } from "../checks/types";
import type { Io } from "../cli";
import { ConfigError, loadConfig } from "../core/config";
import { openState } from "../core/db";
import { ticketEvents, type ForgeEvent } from "../core/events";
import { forgeHome, type Env } from "../core/paths";
import { getTicket } from "../core/tickets";

const s = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));
const money = (v: unknown): string | null => (typeof v === "number" ? `$${v.toFixed(2)}` : null);
const indent = (text: unknown): string[] =>
  typeof text === "string" && text.trim() !== "" ? text.trimEnd().split("\n").map((l) => `      ${l}`) : [];

/** One event as a line, plus any indented detail lines. */
export function describe(e: ForgeEvent): string[] {
  const d = e.data;
  switch (e.kind) {
    case "ticket.added":
      return [`added to ${s(d.project)}: ${s(d.title)}`];
    case "ticket.state":
      return [`${s(d.from)} -> ${s(d.to)}${d.reason !== null && d.reason !== undefined ? `: ${s(d.reason)}` : ""}`];
    case "ticket.claimed":
      return ["claimed"];
    case "run.start":
      return [`started (${s(d.stage)})`];
    case "workspace":
      return [`cloned ${(d.repos as string[]).join(", ")} on ${s(d.branch)}`];
    case "sandbox.start":
    case "sandbox.stop":
      return [s(d.name)];
    case "agent.start":
      return [`${s(d.tool)}, model ${s(d.model)}`];
    case "agent.exit":
      return [`exit ${s(d.code)}${d.stopped !== null && d.stopped !== undefined ? `, stopped (${s(d.stopped)} limit)` : ""}`, ...indent(d.tail)];
    case "spend": {
      const parts = [`${s(d.calls)} model call${d.calls === 1 ? "" : "s"}`];
      const api = money(d.apiCostUsd);
      const reported = money(d.reportedCostUsd);
      if (api !== null) parts.push(`${api} API-equivalent`);
      if (reported !== null) parts.push(`${reported} reported by the agent`);
      if (typeof d.unpricedCalls === "number" && d.unpricedCalls > 0) parts.push(`${d.unpricedCalls} on unpriced models`);
      return [parts.join(", ")];
    }
    case "commits":
      return [Object.entries(d).map(([dir, n]) => `${dir}: ${s(n)}`).join(", ") || "none"];
    case "result":
      return Array.isArray(d.errors) ? [`invalid: ${(d.errors as string[]).join("; ")}`] : [`${s(d.outcome)}: ${s(d.summary)}`, ...indent(d.notes)];
    case "check":
      return [`${d.ok === true ? "pass" : "FAIL"} ${checkLine(d as unknown as CheckResult)}`, ...indent(d.detail)];
    case "push":
      return [`${s(d.repo)} ${s(d.branch)}`];
    case "pr":
      return [`${s(d.repo)} #${s(d.number)} ${s(d.url)}`];
    case "run.end":
      return [`${s(d.state)}${d.reason !== null && d.reason !== undefined ? `: ${s(d.reason)}` : ""}`];
    case "cleanup.failed":
      return [`couldn't delete ${s(d.dir)}: ${s(d.error)}`];
    default:
      return [JSON.stringify(d)];
  }
}

export function formatEvent(e: ForgeEvent): string[] {
  const at = e.at.replace("T", " ").replace(/\.\d+Z$/, "Z");
  const run = e.run_id !== null ? `run ${e.run_id}` : "";
  const [first = "", ...rest] = describe(e);
  return [`${at}  ${run.padEnd(7)}  ${e.kind.padEnd(14)}  ${first}`, ...rest];
}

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
