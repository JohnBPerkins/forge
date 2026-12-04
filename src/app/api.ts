/** The app's side of the admin API. */
import type { Ticket } from "../core/tickets";

export type { Ticket };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path, { headers: { Accept: "application/json" } });
  const body = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new ApiError(r.status, body.error ?? `${path} answered ${r.status}`);
  return body;
}

export const me = () => get<{ login: string }>("/api/me");
export const tickets = async () => (await get<{ tickets: Ticket[] }>("/api/tickets")).tickets;

/** Calls `onEvent` for each new audit event. The browser reconnects by itself, resuming after the last one. */
export function watchEvents(onEvent: () => void): () => void {
  const source = new EventSource("/api/events");
  source.addEventListener("forge", onEvent);
  return () => source.close();
}
