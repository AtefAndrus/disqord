import type { McpToolDefinition } from "../../src/llm/mcpClient";

interface JsonRpcRequest {
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

type FakeMcpTool = McpToolDefinition & { title?: string; outputSchema?: object };

export interface FakeMcpOptions {
  /** The protocol revision to speak: 2026-07-28, or 2025-11-25 with a session. */
  era?: "modern" | "legacy";
  tools?: FakeMcpTool[];
  /** The `tools/call` result, or a whole response. */
  call?: (name: string, args: unknown, id: unknown) => unknown;
  /** Always names a next page of the tool list. */
  endlessList?: boolean;
  /** Answers instead of the server, when it returns a response. `method` is as in `received`. */
  intercept?: (
    method: string,
    request: Request,
  ) => Response | undefined | Promise<Response | undefined>;
}

export interface FakeMcpServer {
  url: string;
  tools: FakeMcpTool[];
  /** The JSON-RPC methods received, and the HTTP method of a request without a body. */
  received: string[];
  calls: { name: string; arguments: unknown }[];
  headers: Headers[];
  stop(): Promise<void>;
}

export const ECHO_TOOL: McpToolDefinition = {
  name: "echo",
  description: "Returns the text",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
};

/** An MCP server on a local port, for a client that may reach private addresses. */
export function startFakeMcpServer(options: FakeMcpOptions = {}): FakeMcpServer {
  const era = options.era ?? "modern";
  const capabilities = { tools: {} };
  const serverInfo = { name: "fake", version: "1.0.0" };
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      fake.headers.push(request.headers);
      if (request.method !== "POST") {
        fake.received.push(request.method);
        const intercepted = await options.intercept?.(request.method, request);
        if (intercepted) return intercepted;
        return new Response(null, { status: request.method === "DELETE" ? 200 : 405 });
      }
      const { id, method, params } = (await request.json()) as JsonRpcRequest;
      fake.received.push(method);
      const intercepted = await options.intercept?.(method, request);
      if (intercepted) return intercepted;
      if (id === undefined) return new Response(null, { status: 202 });

      const error = (code: number, message: string, status = 200): Response =>
        Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
      const reply = (result: object, headers?: HeadersInit): Response =>
        Response.json(
          {
            jsonrpc: "2.0",
            id,
            result: { ...(era === "modern" && { resultType: "complete" }), ...result },
          },
          { headers },
        );
      switch (method) {
        case "server/discover":
          return era === "modern"
            ? reply({
                supportedVersions: ["2026-07-28"],
                capabilities,
                serverInfo,
                ttlMs: 0,
                cacheScope: "private",
              })
            : error(-32601, "Method not found", 400);
        case "initialize":
          return reply(
            { protocolVersion: "2025-11-25", capabilities, serverInfo },
            { "mcp-session-id": "session-1" },
          );
        case "tools/list":
          return reply({
            tools: fake.tools,
            ...(options.endlessList && { nextCursor: `page-${fake.received.length}` }),
            ttlMs: 3_600_000,
            cacheScope: "private",
          });
        case "tools/call": {
          const call = params as { name: string; arguments: unknown };
          fake.calls.push({ name: call.name, arguments: call.arguments });
          const result = options.call?.(call.name, call.arguments, id) ?? {
            content: [{ type: "text", text: JSON.stringify(call.arguments) }],
          };
          return result instanceof Response ? result : reply(result as object);
        }
        default:
          return error(-32601, "Method not found");
      }
    },
  });
  const fake: FakeMcpServer = {
    url: `http://127.0.0.1:${http.port}/mcp`,
    tools: options.tools ?? [ECHO_TOOL],
    received: [],
    calls: [],
    headers: [],
    stop: () => http.stop(true),
  };
  return fake;
}
