/**
 * The admin API: what the app (and only the app) calls. It listens on
 * 127.0.0.1; on validator `tailscale serve` publishes it to the tailnet and
 * adds the caller's Tailscale login, which must be one of config's `owners`.
 * Sandboxes can't reach it: their egress is deny-all plus their manifest's
 * hosts, and manifests can't name this machine (see manifest.ts).
 */
import type { Server } from "bun";
import app from "../app/index.html";
import type { Db } from "../core/db";
import { eventsAfter, latestEventId } from "../core/events";
import { listTickets } from "../core/tickets";

/** The header `tailscale serve` sets to the caller's login. */
export const OWNER_HEADER = "Tailscale-User-Login";

export interface AdminDeps {
  db: Db;
  owners: readonly string[];
  /** How often the event stream looks for new events. */
  pollMs?: number;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const refuse = (status: number, error: string) => json({ error }, status);

/** The request's owner login, or null if it has none or it isn't an owner. */
export function ownerOf(req: Request, owners: readonly string[]): string | null {
  const login = req.headers.get(OWNER_HEADER);
  return login !== null && owners.includes(login) ? login : null;
}

export function adminHandler(deps: AdminDeps): (req: Request, server?: Server<undefined>) => Response {
  return (req, server) => {
    const login = ownerOf(req, deps.owners);
    if (login === null) {
      const who = req.headers.get(OWNER_HEADER);
      const why = who !== null ? `${who} isn't one of Forge's owners (config.yaml "owners")` : "no Tailscale identity: open Forge through tailscale serve";
      return refuse(403, why);
    }
    const url = new URL(req.url);
    if (req.method !== "GET") return refuse(405, `${req.method} isn't allowed here`);
    switch (url.pathname) {
      case "/api/me":
        return json({ login });
      case "/api/tickets":
        return json({ tickets: listTickets(deps.db) });
      case "/api/events":
        server?.timeout(req, 0);
        return eventStream(deps, req, url);
      default:
        return refuse(404, `no route ${url.pathname}`);
    }
  };
}

/**
 * Server-sent events: each new audit event as `id`, `event: forge` and JSON
 * `data`. Starts after `Last-Event-ID` or `?after=`, else at the newest event.
 */
function eventStream(deps: AdminDeps, req: Request, url: URL): Response {
  const from = req.headers.get("Last-Event-ID") ?? url.searchParams.get("after");
  let last = from !== null && /^\d+$/.test(from) ? Number(from) : latestEventId(deps.db);
  const pollMs = deps.pollMs ?? 500;
  const enc = new TextEncoder();
  let timer: Timer | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(": connected\n\n"));
      let quiet = 0;
      const tick = () => {
        const events = eventsAfter(deps.db, last);
        for (const e of events) {
          controller.enqueue(enc.encode(`id: ${e.id}\nevent: forge\ndata: ${JSON.stringify(e)}\n\n`));
          last = e.id;
        }
        // A comment now and then keeps proxies from closing a quiet stream.
        quiet = events.length > 0 ? 0 : quiet + pollMs;
        if (quiet >= 15_000) {
          controller.enqueue(enc.encode(": still here\n\n"));
          quiet = 0;
        }
      };
      timer = setInterval(tick, pollMs);
      req.signal.addEventListener("abort", () => {
        clearInterval(timer);
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
}

export interface AdminServer {
  url: string;
  stop: () => Promise<void>;
}

/**
 * Listen on 127.0.0.1 only. Port 0 picks a free one. `/` serves the app,
 * which `bun build --compile` embeds in the binary with its scripts and
 * styles. The app holds no data, so it's served to anyone who can connect;
 * everything under /api needs an owner.
 */
export function startAdminServer(deps: AdminDeps, port: number): AdminServer {
  const handle = adminHandler(deps);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    routes: { "/": app },
    fetch: (req, srv) => handle(req, srv),
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
