/**
 * A client for an external MCP server listed in a manifest's `mcp`. Forge,
 * not the agent, makes these calls, adding the server's token from
 * `secrets/`, so the token never enters a sandbox. Speaks Streamable HTTP:
 * initialize once, keep the server's Mcp-Session-Id, and read answers sent
 * either as JSON or as server-sent events.
 */
import type { ToolResult } from "./mcp";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class UpstreamError extends Error {
  override name = "UpstreamError";
}

export class UpstreamMcp {
  private session: string | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly token: () => string | null,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  private async post(body: object): Promise<Response> {
    const token = this.token();
    const res = await this.fetchFn(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
        ...(token !== null && { Authorization: `Bearer ${token}` }),
        ...(this.session !== null && { "Mcp-Session-Id": this.session }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok && res.status !== 202) throw new UpstreamError(`${this.url} answered HTTP ${res.status}`);
    return res;
  }

  /** Send a request and return its result, from a JSON body or the matching server-sent event. */
  private async request(method: string, params: object): Promise<unknown> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    const body = await res.text();
    const messages = (res.headers.get("content-type") ?? "").includes("text/event-stream")
      ? body
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => JSON.parse(l.slice(5)) as unknown)
      : [JSON.parse(body) as unknown];
    const reply = messages.find((m) => (m as { id?: unknown }).id === id) as { result?: unknown; error?: { message?: string } } | undefined;
    if (reply === undefined) throw new UpstreamError(`${this.url} sent no answer to ${method}`);
    if (reply.error !== undefined) throw new UpstreamError(`${this.url}: ${reply.error.message ?? "error"}`);
    return reply.result;
  }

  private start(): Promise<void> {
    this.ready ??= (async () => {
      const res = await this.post({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "forge", version: "0" } } });
      this.session = res.headers.get("mcp-session-id");
      await res.text();
      await (await this.post({ jsonrpc: "2.0", method: "notifications/initialized" })).text();
    })().catch((e: unknown) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  async tools(): Promise<{ name: string; description?: string; inputSchema?: Record<string, unknown> }[]> {
    await this.start();
    const r = (await this.request("tools/list", {})) as { tools?: unknown };
    return Array.isArray(r.tools) ? (r.tools as { name: string }[]) : [];
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    await this.start();
    return (await this.request("tools/call", { name, arguments: args })) as ToolResult;
  }
}
