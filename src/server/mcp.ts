/**
 * The small part of MCP (Model Context Protocol) Forge serves: JSON-RPC 2.0
 * over HTTP POST, answered with plain JSON ("Streamable HTTP" without
 * streaming). Methods: initialize, ping, tools/list and tools/call;
 * notifications are accepted and ignored. No new dependency: the protocol is
 * a handful of JSON shapes.
 */

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call(args: Record<string, unknown>): Promise<ToolResult>;
}

/** The tools a caller may see and call. Listing can reach other servers, so it's async. */
export interface ToolSet {
  list(): Promise<Omit<McpTool, "call">[]>;
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

export const text = (t: string, isError = false): ToolResult => ({ content: [{ type: "text", text: t }], ...(isError && { isError }) });

type Id = string | number | null;
export type JsonRpcResponse = { jsonrpc: "2.0"; id: Id; result: unknown } | { jsonrpc: "2.0"; id: Id; error: { code: number; message: string } };

const fail = (id: Id, code: number, message: string): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });

/** One JSON-RPC message in, its response out, or null for a notification. */
export async function handleMcp(message: unknown, tools: ToolSet, server = { name: "forge", version: "0" }): Promise<JsonRpcResponse | null> {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return fail(null, -32600, "one JSON-RPC request per POST");
  const m = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  if (m.jsonrpc !== "2.0" || typeof m.method !== "string") return fail(null, -32600, "not a JSON-RPC 2.0 request");
  if (m.id === undefined) return null; // a notification, e.g. notifications/initialized
  const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : null;
  const params = (typeof m.params === "object" && m.params !== null ? m.params : {}) as Record<string, unknown>;
  switch (m.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const version = PROTOCOL_VERSIONS.includes(asked as (typeof PROTOCOL_VERSIONS)[number]) ? asked : PROTOCOL_VERSIONS[0];
      return { jsonrpc: "2.0", id, result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: server } };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: await tools.list() } };
    case "tools/call": {
      if (typeof params.name !== "string") return fail(id, -32602, "tools/call needs a tool name");
      const args = (typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {}) as Record<string, unknown>;
      return { jsonrpc: "2.0", id, result: await tools.call(params.name, args) };
    }
    default:
      return fail(id, -32601, `method not found: ${m.method}`);
  }
}
