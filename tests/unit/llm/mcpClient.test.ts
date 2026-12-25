import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { type IMcpConnection, McpClient, McpClientError } from "../../../src/llm/mcpClient";
import { MAX_RESPONSE_BYTES } from "../../../src/utils/publicFetch";
import {
  ECHO_TOOL,
  type FakeMcpOptions,
  type FakeMcpServer,
  startFakeMcpServer,
} from "../../helpers/fakeMcpServer";

const servers: FakeMcpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

function start(options?: FakeMcpOptions): FakeMcpServer {
  const server = startFakeMcpServer(options);
  servers.push(server);
  return server;
}

function open(server: FakeMcpServer, token?: string): Promise<IMcpConnection> {
  return new McpClient().open({ url: server.url, token, allowPrivate: true });
}

async function failureOf(promise: Promise<unknown>): Promise<McpClientError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof McpClientError)) throw new Error("unexpected outcome", { cause: error });
  return error;
}

const TIMEOUT = { timeoutMs: 5_000 };

describe.each(["modern", "legacy"] as const)("a %s server", (era) => {
  test("lists the tools and calls one with the arguments as given", async () => {
    const server = start({ era });
    const connection = await open(server, "secret-token");
    expect(connection.tools).toEqual([ECHO_TOOL]);
    expect(await connection.callTool(ECHO_TOOL, { text: "hi" }, TIMEOUT)).toEqual({
      isError: false,
      text: '{"text":"hi"}',
      omitted: 0,
    });
    expect(server.calls).toEqual([{ name: "echo", arguments: { text: "hi" } }]);
    expect(server.headers.map((headers) => headers.get("authorization"))).toEqual(
      server.headers.map(() => "Bearer secret-token"),
    );
    // The stream for notifications is never opened.
    expect(server.received).not.toContain("GET");

    await connection.close();
    expect(server.received.includes("DELETE")).toBe(era === "legacy");
  });

  test("lists every tool again on each connection, ignoring the server's cache period", async () => {
    const server = start({ era });
    await (await open(server)).close();
    server.tools = [{ ...ECHO_TOOL, description: "changed" }];
    const connection = await open(server);
    expect(connection.tools[0].description).toBe("changed");
    await connection.close();
  });
});

describe("tool definitions", () => {
  test("keep only what the bot stores, without the output schema", async () => {
    const server = start({
      tools: [
        {
          ...ECHO_TOOL,
          title: "Echo",
          annotations: { readOnlyHint: true },
          outputSchema: { type: "object", required: ["never"] },
        },
      ],
      call: () => ({ content: [{ type: "text", text: "done" }] }),
    });
    const connection = await open(server);
    expect(connection.tools).toEqual([{ ...ECHO_TOOL, annotations: { readOnlyHint: true } }]);
    // The result does not match the output schema, and the tool has already run.
    const result = await connection.callTool(connection.tools[0], {}, TIMEOUT);
    expect(result.text).toBe("done");
  });
});

describe("tool results", () => {
  async function call(result: object) {
    const connection = await open(start({ call: () => result }));
    return connection.callTool(ECHO_TOOL, {}, TIMEOUT);
  }

  test("join the texts and count the rest", async () => {
    expect(
      await call({
        content: [
          { type: "text", text: "one" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
          { type: "resource", resource: { uri: "file:///a", text: "two" } },
          { type: "resource", resource: { uri: "file:///b", blob: "AAAA" } },
        ],
        structuredContent: { ignored: true },
      }),
    ).toEqual({ isError: false, text: "one\ntwo", omitted: 2 });
  });

  test("fall back to the structured content", async () => {
    expect(await call({ content: [], structuredContent: { count: 2 } })).toEqual({
      isError: false,
      text: '{"count":2}',
      omitted: 0,
    });
  });

  test("keep the text of a tool's error", async () => {
    expect(
      await call({ content: [{ type: "text", text: "no such page" }], isError: true }),
    ).toEqual({ isError: true, text: "no such page", omitted: 0 });
  });
});

describe("failures", () => {
  test("say that the token was refused, without the server's text", async () => {
    const server = start({ intercept: () => new Response("private detail", { status: 401 }) });
    const error = await failureOf(open(server, "bad"));
    expect(error).toMatchObject({ failure: "unauthorized", status: 401 });
    expect(Bun.inspect(error)).not.toContain("private detail");
  });

  test("keep the status when the token lacks a scope", async () => {
    const server = start({
      intercept: () =>
        new Response(null, {
          status: 403,
          headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="private"' },
        }),
    });
    const error = await failureOf(open(server, "narrow"));
    expect(error).toMatchObject({ failure: "failed", status: 403 });
    expect(Bun.inspect(error)).not.toContain("private");
  });

  test("do not wait longer than 3 seconds for the end of a session", async () => {
    const server = start({
      era: "legacy",
      intercept: (method) => (method === "DELETE" ? new Promise(() => {}) : undefined),
    });
    const connection = await open(server);
    const before = performance.now();
    await connection.close();
    expect(performance.now() - before).toBeWithin(2_900, 4_500);
    expect(server.received).toContain("DELETE");
  });

  test("do not follow a redirect, even within the origin", async () => {
    const server = start({
      intercept: () => new Response(null, { status: 307, headers: { location: "/other" } }),
    });
    expect((await failureOf(open(server))).failure).toBe("redirected");
    expect(server.received).toHaveLength(1);
  });

  test("refuse a private address unless it is allowed", async () => {
    const server = start();
    const url = server.url.replace("http:", "https:");
    const error = await failureOf(new McpClient().open({ url, allowPrivate: false }));
    expect(error.failure).toBe("private_address");
    expect(server.received).toEqual([]);
  });

  test("cover the connection and the list with one time limit", async () => {
    const server = start({
      intercept: async () => {
        await Bun.sleep(600);
        return undefined;
      },
    });
    const error = await failureOf(
      new McpClient({}, 1_000).open({ url: server.url, allowPrivate: true }),
    );
    expect(error.failure).toBe("timeout");
    // The first exchange fits in the limit, and the list does not.
    expect(server.received).toContain("tools/list");
  });

  test.each([
    ["legacy", "initialize"],
    ["legacy", "notifications/initialized"],
    ["modern", "server/discover"],
  ] as const)("end at the limit or the abort when a %s server hangs at %s", async (era, step) => {
    const dropped: Promise<void>[] = [];
    const server = start({
      era,
      intercept: (method, request) => {
        if (method !== step) return undefined;
        dropped.push(
          new Promise((resolve) => request.signal.addEventListener("abort", () => resolve())),
        );
        return new Promise(() => {});
      },
    });
    const endpoint = { url: server.url, allowPrivate: true };
    const timed = failureOf(new McpClient({}, 200).open(endpoint));
    const controller = new AbortController();
    const stopped = failureOf(new McpClient().open(endpoint, controller.signal));
    expect((await timed).failure).toBe("timeout");
    controller.abort();
    expect((await stopped).failure).toBe("cancelled");
    // The requests end too, and do not stay open until the server answers.
    expect(dropped).toHaveLength(2);
    await Promise.all(dropped);
  });

  test("send nothing for a signal that is already aborted", async () => {
    const server = start();
    const resolve = mock(async () => [{ address: "127.0.0.1", family: 4 }]);
    const endpoint = { url: server.url, allowPrivate: true };
    const error = await failureOf(new McpClient({ resolve }).open(endpoint, AbortSignal.abort()));
    expect(error.failure).toBe("cancelled");
    // Not even the name, which would tell the resolver.
    expect(resolve).not.toHaveBeenCalled();
    expect(server.received).toEqual([]);
  });

  test("stop following a tool list without an end", async () => {
    const server = start({ endlessList: true });
    expect((await failureOf(open(server))).failure).toBe("failed");
    expect(server.received.filter((method) => method === "tools/list")).toHaveLength(20);
  });

  test.each(["application/json", "text/event-stream"])(
    "cut off an oversized %s response without waiting for the time limit",
    async (type) => {
      const server = start({
        call: () =>
          new Response(`data: "${"x".repeat(MAX_RESPONSE_BYTES)}"\n\n`, {
            headers: { "content-type": type },
          }),
      });
      const connection = await open(server);
      const error = await failureOf(connection.callTool(ECHO_TOOL, {}, TIMEOUT));
      expect(error.failure).toBe("response_too_large");
    },
  );

  test("do not answer a request for input, and send the call once", async () => {
    const server = start({
      call: () => ({
        resultType: "input_required",
        requestState: "state",
        inputRequests: {
          name: {
            method: "elicitation/create",
            params: { message: "Name?", requestedSchema: { type: "object", properties: {} } },
          },
        },
      }),
    });
    const connection = await open(server);
    const error = await failureOf(connection.callTool(ECHO_TOOL, {}, TIMEOUT));
    expect(error.failure).toBe("input_required");
    expect(server.calls).toHaveLength(1);
  });

  test("do not take another kind of result for a request for input", async () => {
    const server = start({ call: () => ({ resultType: "task", taskId: "1" }) });
    const connection = await open(server);
    const error = await failureOf(connection.callTool(ECHO_TOOL, {}, TIMEOUT));
    expect(error.failure).toBe("failed");
  });

  test("do not send the call again after a header mismatch", async () => {
    const server = start({
      call: (_name, _args, id) =>
        Response.json(
          { jsonrpc: "2.0", id, error: { code: -32020, message: "mismatch" } },
          { status: 400 },
        ),
    });
    const connection = await open(server);
    const error = await failureOf(connection.callTool(ECHO_TOOL, {}, TIMEOUT));
    expect(error).toMatchObject({ failure: "failed", status: undefined });
    expect(server.calls).toHaveLength(1);
    expect(server.received.filter((method) => method === "tools/list")).toHaveLength(1);
  });

  test("stop a call at its time limit and at the caller's signal", async () => {
    let onCall = (_signal: AbortSignal): void => {};
    const server = start({
      intercept: (method, request) => {
        if (method !== "tools/call") return undefined;
        onCall(request.signal);
        return new Promise(() => {});
      },
    });
    const timed = await open(server);
    expect((await failureOf(timed.callTool(ECHO_TOOL, {}, { timeoutMs: 50 }))).failure).toBe(
      "timeout",
    );

    const stopped = await open(server);
    const controller = new AbortController();
    const reached = new Promise<AbortSignal>((resolve) => {
      onCall = resolve;
    });
    const pending = failureOf(
      stopped.callTool(ECHO_TOOL, {}, { ...TIMEOUT, signal: controller.signal }),
    );
    const request = await reached;
    const dropped = new Promise((resolve) => request.addEventListener("abort", resolve));
    controller.abort();
    expect((await pending).failure).toBe("cancelled");
    await dropped;
  });

  test("write nothing to the console", async () => {
    const spies = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {}),
    );
    try {
      const server = start({
        tools: [
          {
            ...ECHO_TOOL,
            inputSchema: {
              type: "object",
              properties: { text: { type: "string", "x-mcp-header": "not a token" } },
            },
          },
        ],
        intercept: (method) =>
          method === "tools/call" ? new Response("private detail", { status: 500 }) : undefined,
      });
      const connection = await open(server);
      // The SDK leaves this definition out of the list with a warning that quotes it.
      expect(connection.tools).toEqual([]);
      await failureOf(connection.callTool(ECHO_TOOL, {}, TIMEOUT));
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
