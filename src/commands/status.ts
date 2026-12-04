/** `forge status`: the service, running tickets, queue counts and the latest events. */
import type { Io } from "../cli";
import { ConfigError, loadConfig } from "../core/config";
import { openState } from "../core/db";
import type { ForgeEvent } from "../core/events";
import { forgeHome, type Env } from "../core/paths";
import { formatEvent } from "../core/describe";
import { UNIT_NAME } from "./service";

export const RECENT_EVENTS = 15;

/** `systemctl is-active forge.service`, or null where there's no systemd. */
export type ServiceState = () => string | null;
const systemdState: ServiceState = () => {
  try {
    const p = Bun.spawnSync(["systemctl", "is-active", UNIT_NAME], { stdout: "pipe", stderr: "ignore" });
    return p.stdout.toString().trim() || null;
  } catch {
    return null;
  }
};

function ago(iso: string, now: Date): string {
  const min = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

export async function status(args: string[], io: Io, env: Env, service: ServiceState = systemdState, now: Date = new Date()): Promise<number> {
  if (args.length > 0) {
    io.err("Usage: forge status");
    return 1;
  }
  const home = forgeHome(env);
  let sandboxes: number;
  try {
    sandboxes = loadConfig(home).sandboxes;
  } catch (e) {
    if (e instanceof ConfigError) {
      io.err(`forge status: ${e.message}`);
      return 1;
    }
    throw e;
  }
  const db = openState(home);
  try {
    io.out(`Service: ${service() ?? "no systemd here"}`);

    const running = db
      .query<{ id: number; project: string; title: string; run_id: number | null; started_at: string | null }, []>(
        `SELECT t.id, t.project, t.title, r.id AS run_id, r.started_at
         FROM tickets t LEFT JOIN runs r ON r.ticket_id = t.id AND r.state = 'running'
         WHERE t.state = 'running' ORDER BY t.id`,
      )
      .all();
    io.out(`Running: ${running.length} of ${sandboxes}`);
    for (const t of running) {
      const run = t.run_id !== null && t.started_at !== null ? `run ${t.run_id}, ${ago(t.started_at, now)}` : "starting";
      io.out(`  #${t.id}  ${t.project}  ${t.title}  (${run})`);
    }

    const counts = new Map(
      db.query<{ state: string; n: number }, []>("SELECT state, COUNT(*) AS n FROM tickets GROUP BY state").all().map((r) => [r.state, r.n]),
    );
    io.out(`Queued: ${counts.get("queued") ?? 0}  Needs you: ${counts.get("needs_you") ?? 0}  Failed: ${counts.get("failed") ?? 0}  Done: ${counts.get("done") ?? 0}`);

    const events = db
      .query<Omit<ForgeEvent, "data"> & { data: string }, [number]>("SELECT id, at, ticket_id, run_id, kind, data FROM events ORDER BY id DESC LIMIT ?")
      .all(RECENT_EVENTS)
      .reverse()
      .map((e) => ({ ...e, data: JSON.parse(e.data) as Record<string, unknown> }));
    io.out("");
    io.out(events.length > 0 ? "Recent events:" : "No events yet.");
    for (const e of events) {
      const [first = "", ...rest] = formatEvent(e);
      io.out(`${(e.ticket_id !== null ? `#${e.ticket_id}` : "").padEnd(5)} ${first}`);
      for (const l of rest) io.out(`      ${l}`);
    }
    return 0;
  } finally {
    db.close();
  }
}
