import { afterEach, describe, expect, test } from "bun:test";
import { openState, type Db } from "../../src/core/db";
import { recordEvent } from "../../src/core/events";
import { addTicket } from "../../src/core/tickets";
import { adminHandler, OWNER_HEADER, startAdminServer, type AdminServer } from "../../src/server/admin";
import { tempDir } from "../helpers";

const OWNER = "owner@example.com";
const as = (login?: string): Record<string, string> => (login === undefined ? {} : { [OWNER_HEADER]: login });

function state(): Db {
  return openState(tempDir());
}

describe("admin API: who may call it", () => {
  const handle = adminHandler({ db: state(), owners: [OWNER] });

  test("a request with no Tailscale identity is refused", async () => {
    const r = handle(new Request("http://127.0.0.1/api/me"));
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toContain("no Tailscale identity");
  });

  test("a Tailscale login that isn't an owner is refused", async () => {
    const r = handle(new Request("http://127.0.0.1/api/me", { headers: as("someone@example.com") }));
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toContain("isn't one of Forge's owners");
  });

  test("with no owners configured, everyone is refused", () => {
    const none = adminHandler({ db: state(), owners: [] });
    expect(none(new Request("http://127.0.0.1/api/me", { headers: as(OWNER) })).status).toBe(403);
  });

  test("an owner is served", async () => {
    const r = handle(new Request("http://127.0.0.1/api/me", { headers: as(OWNER) }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ login: OWNER });
  });

  test("unknown routes are 404 and writes are refused", () => {
    expect(handle(new Request("http://127.0.0.1/api/nope", { headers: as(OWNER) })).status).toBe(404);
    expect(handle(new Request("http://127.0.0.1/api/tickets", { method: "POST", headers: as(OWNER) })).status).toBe(405);
  });

  test("an unknown caller learns nothing about routes", () => {
    expect(handle(new Request("http://127.0.0.1/api/nope")).status).toBe(403);
  });
});

describe("admin API over HTTP", () => {
  let server: AdminServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  test("listens on 127.0.0.1 only", () => {
    server = startAdminServer({ db: state(), owners: [OWNER] }, 0);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  test("lists tickets", async () => {
    const db = state();
    addTicket(db, { project: "site", title: "Fix the footer" });
    server = startAdminServer({ db, owners: [OWNER] }, 0);
    const r = await fetch(`${server.url}/api/tickets`, { headers: as(OWNER) });
    const body = (await r.json()) as { tickets: { title: string; state: string }[] };
    expect(body.tickets.map((t) => [t.title, t.state])).toEqual([["Fix the footer", "queued"]]);
  });

  test("streams new events, resuming after Last-Event-ID", async () => {
    const db = state();
    server = startAdminServer({ db, owners: [OWNER], pollMs: 20 }, 0);
    const ticket = addTicket(db, { project: "site", title: "t" }); // writes ticket.added
    const ctl = new AbortController();
    const r = await fetch(`${server.url}/api/events`, { headers: { ...as(OWNER), "Last-Event-ID": "0" }, signal: ctl.signal });
    expect(r.headers.get("Content-Type")).toBe("text/event-stream");
    recordEvent(db, { kind: "test.later", ticketId: ticket.id });

    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let text = "";
    const until = Date.now() + 5_000;
    while (!text.includes("test.later") && Date.now() < until) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value);
    }
    ctl.abort();
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    const kinds = [...text.matchAll(/^data: (.*)$/gm)].map((m) => (JSON.parse(m[1] as string) as { kind: string }).kind);
    expect(kinds).toEqual(["ticket.added", "test.later"]);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });
});
