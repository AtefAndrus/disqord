import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { estimateToolResultTokens, FIXED_RESULT_TOKENS } from "../../../src/llm/contextBudget";
import {
  type McpCallResult,
  McpClientError,
  type McpToolDefinition,
} from "../../../src/llm/mcpClient";
import type { ILLMClient } from "../../../src/llm/openrouter";
import { runToolLoop } from "../../../src/llm/toolLoop";
import {
  type IClientTool,
  type IToolHandlerResult,
  ToolRegistry,
} from "../../../src/llm/tools/registry";
import { MCP_CALL_TOOL, MCP_DESCRIBE_TOOL, type McpGrant } from "../../../src/services/mcpService";
import {
  describeUsedMcpTools,
  McpToolSession,
  type McpWriteProposer,
} from "../../../src/services/mcpToolSession";
import type { StreamChunk, StreamFinalResult, StreamToolCallChunk } from "../../../src/types";
import { logger } from "../../../src/utils/logger";

const CTX = { guildId: "1", channelId: "2", userId: "3" };
type Streamed = StreamChunk | StreamToolCallChunk | StreamFinalResult;

const META = { requestId: "4", toolCallId: "call", invocationId: "i" };

function grant(name: string, extra: Partial<McpGrant> = {}): McpGrant {
  const tool: McpToolDefinition = { name, description: name, inputSchema: { type: "object" } };
  return {
    serverId: "s1",
    serverName: "docs",
    serverHost: "docs.example",
    guildId: "1",
    userId: "3",
    roleIds: [],
    signInId: null,
    access: "read",
    tool,
    definition: JSON.stringify(tool),
    ...extra,
  };
}

function text(value: string, extra: Partial<McpCallResult> = {}): McpCallResult {
  return { isError: false, text: value, omitted: 0, ...extra };
}

describe("McpToolSession", () => {
  let grants: McpGrant[];
  const callTool = mock(async (..._args: unknown[]): Promise<McpCallResult> => text("found"));
  const close = mock(async () => {});
  const service = {
    grantsFor: mock(async (_guildId: string, _userId: string) => grants),
    check: mock(async (_grant: McpGrant): Promise<"user_not_allowed" | null> => null),
    checkStored: mock((_grant: McpGrant): "server_removed" | null => null),
    connect: mock(async (_grant: McpGrant, _signal?: AbortSignal) => ({
      tools: [],
      callTool,
      close,
    })),
    compareWithCurrent: mock((): "tool_changed" | null => null),
  };
  const propose = mock(
    async (..._args: Parameters<McpWriteProposer>): Promise<string> => "awaiting_approval",
  );
  let session: McpToolSession;

  async function call(
    tool: IClientTool | undefined,
    { args = {}, budget, turn, signal = new AbortController().signal }: CallOptions = {},
  ): Promise<IToolHandlerResult> {
    if (!tool) throw new Error("no tool");
    return tool.handler(args, { ...CTX, resultBudgetTokens: budget, turn }, signal, META);
  }
  interface CallOptions {
    args?: Record<string, unknown>;
    budget?: number;
    turn?: number;
    signal?: AbortSignal;
  }

  beforeEach(() => {
    grants = [grant("search")];
    for (const each of [callTool, close, ...Object.values(service)]) each.mockClear();
    callTool.mockImplementation(async () => text("found"));
    propose.mockClear();
    session = new McpToolSession(service, "1", "3", "4", propose);
  });

  test("offers the tools of the user, without connecting", async () => {
    grants = [grant("search"), grant("post", { access: "write" })];
    const tools = await session.load();
    expect(service.grantsFor).toHaveBeenCalledWith("1", "3");
    expect(tools.map(({ name }) => name)).toEqual(["mcp_docs_search", "mcp_docs_post"]);
    expect(tools[0]?.isEnabled({ ...CTX, toolsAllowed: false })).toBe(false);
    expect(tools[0]?.isEnabled(CTX)).toBe(true);
    expect(tools[0]?.validate([])).toMatchObject({ ok: false });
    expect(service.connect).not.toHaveBeenCalled();
  });

  test("offers nothing when the tools cannot be read", async () => {
    const log = spyOn(logger, "error").mockImplementation(() => {});
    try {
      service.grantsFor.mockImplementationOnce(async () => {
        throw new Error("private detail");
      });
      expect(await session.load()).toEqual([]);
      expect(log.mock.calls.map(([, detail]) => detail)).toEqual([
        { messageId: "4", error: "Error" },
      ]);
    } finally {
      log.mockRestore();
    }
  });

  test("judges each of two overlapping calls by the roles of its own check", async () => {
    const lookups = [["r1"], ["r2"]];
    service.check.mockImplementation(async (checked) => {
      checked.roleIds = lookups.shift() ?? [];
      return null;
    });
    const connected = Promise.withResolvers<void>();
    service.connect.mockImplementation(async () => {
      await connected.promise;
      return { tools: [], callTool, close };
    });
    try {
      const [tool] = await session.load();
      const calls = [call(tool), call(tool)];
      await Promise.all(service.check.mock.results.map(({ value }) => value));
      connected.resolve();
      await Promise.all(calls);
      expect(service.checkStored.mock.calls.map(([checked]) => checked.roleIds)).toEqual([
        ["r1"],
        ["r2"],
      ]);

      grants = [grant("post", { access: "write" })];
      lookups.push(["r1"], ["r2"]);
      const [write] = await session.load();
      await Promise.all([call(write), call(write)]);
      expect(propose.mock.calls.map(([proposed]) => proposed.roleIds)).toEqual([["r1"], ["r2"]]);
    } finally {
      service.check.mockImplementation(async () => null);
      service.connect.mockImplementation(async () => ({ tools: [], callTool, close }));
    }
  });

  test("checks, connects, compares, checks again, and calls, in this order", async () => {
    const order: string[] = [];
    const step = <T>(name: string, value: T): T => {
      order.push(name);
      return value;
    };
    service.check.mockImplementationOnce(async () => step("check", null));
    service.connect.mockImplementationOnce(async () =>
      step("connect", { tools: [], callTool, close }),
    );
    service.compareWithCurrent.mockImplementationOnce(() => step("compare", null));
    service.checkStored.mockImplementationOnce(() => step("checkStored", null));
    callTool.mockImplementationOnce(async () => step("call", text("found")));
    const [tool] = await session.load();
    const { signal } = new AbortController();
    expect(await call(tool, { args: { q: "a" }, signal })).toEqual({ llmResult: "found" });
    expect(order).toEqual(["check", "connect", "compare", "checkStored", "call"]);
    expect(service.connect.mock.calls[0]?.[1]).toBe(signal);
    expect(callTool.mock.calls[0]).toEqual([
      grants[0]?.tool,
      { q: "a" },
      { signal, timeoutMs: 30_000 },
    ]);
    expect(session.usedTools).toEqual([{ name: "docs/search", args: { q: "a" }, result: "found" }]);
  });

  test.each([
    ["check", "user_not_allowed"],
    ["compareWithCurrent", "tool_changed"],
    ["checkStored", "server_removed"],
  ] as const)("does not call a tool that %s refuses", async (method, error) => {
    (service[method] as ReturnType<typeof mock>).mockReturnValueOnce(error);
    const [tool] = await session.load();
    expect(await call(tool)).toEqual({ llmResult: JSON.stringify({ error }), terminal: true });
    expect(callTool).not.toHaveBeenCalled();
    expect(session.usedTools).toEqual([]);
  });

  test("does not call a tool once the reply is stopped", async () => {
    const [tool] = await session.load();
    expect((await call(tool, { signal: AbortSignal.abort() })).llmResult).toContain("cancelled");
    expect(callTool).not.toHaveBeenCalled();
    expect(session.usedTools).toEqual([]);
  });

  test("uses one connection for a server, checks the user each time, and closes it", async () => {
    grants = [grant("search"), grant("read"), grant("search", { serverId: "s2", serverName: "b" })];
    const [search, read, other] = await session.load();
    await call(search);
    await call(read);
    expect(service.connect).toHaveBeenCalledTimes(1);
    expect(service.check).toHaveBeenCalledTimes(2);
    await call(other);
    expect(service.connect).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
    session.close();
    expect(close).toHaveBeenCalledTimes(2);
  });

  test("answers a failure with a fixed text, and connects again for the next call", async () => {
    const log = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const [tool] = await session.load();
      callTool.mockImplementationOnce(async () => {
        throw new McpClientError("unauthorized", 401);
      });
      expect(await call(tool)).toEqual({ llmResult: '{"error":"unauthorized"}', terminal: true });
      // The server was asked, whatever became of it.
      expect(session.usedTools).toMatchObject([
        { name: "docs/search", result: "結果を受け取れませんでした（unauthorized）。" },
      ]);
      expect(close).toHaveBeenCalledTimes(1);
      service.connect.mockImplementationOnce(async () => {
        throw new Error("private detail");
      });
      expect(await call(tool)).toEqual({ llmResult: '{"error":"failed"}', terminal: true });
      expect((await call(tool)).llmResult).toBe("found");
      expect(service.connect).toHaveBeenCalledTimes(3);
      expect(log.mock.calls[0]?.[1]).toEqual({
        messageId: "4",
        serverId: "s1",
        failure: "unauthorized",
        status: 401,
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain("private detail");
    } finally {
      log.mockRestore();
    }
  });

  test("gives the model a tool's own error and says what was left out", async () => {
    const [tool] = await session.load();
    callTool.mockImplementationOnce(async () => text("no such page", { isError: true }));
    const failed = await call(tool);
    expect(failed.llmResult).toContain("エラー");
    expect(failed.llmResult).toContain("no such page");
    expect(failed.terminal).toBeUndefined();
    callTool.mockImplementationOnce(async () => text("", { omitted: 2 }));
    expect((await call(tool)).llmResult).toContain("2 件");
  });

  test("refuses the eleventh call of a reply, also when others were refused", async () => {
    const [tool] = await session.load();
    service.check.mockImplementationOnce(async () => "user_not_allowed");
    for (let index = 0; index < 10; index++) await call(tool);
    expect(callTool).toHaveBeenCalledTimes(9);
    expect(await call(tool)).toEqual({ llmResult: '{"error":"limit_reached"}', terminal: true });
    expect(callTool).toHaveBeenCalledTimes(9);
  });

  test.each([
    ["ASCII", "word ".repeat(40_000)],
    ["Japanese", "検索の結果".repeat(20_000)],
    ["a dense end", `${"a".repeat(200_000)}${"😀".repeat(20_000)}`],
    ["a dense middle", `${"a".repeat(100_000)}${"😀".repeat(20_000)}${"a".repeat(100_000)}`],
  ])("clips a long result of %s to the limits of the result and of the reply", async (_, long) => {
    const [tool] = await session.load();
    callTool.mockImplementation(async () => text(long));
    const small = estimateToolResultTokens((await call(tool, { budget: 1_000 })).llmResult);
    expect(small).toBeLessThanOrEqual(1_000);
    const sizes: number[] = [];
    let last: IToolHandlerResult;
    do {
      last = await call(tool);
      if (!last.terminal) sizes.push(estimateToolResultTokens(last.llmResult));
    } while (!last.terminal);
    expect(last.llmResult).toBe('{"error":"limit_reached"}');
    expect(sizes[0]).toBeLessThanOrEqual(8_000);
    expect(sizes[0]).toBeGreaterThan(4_000);
    const total = small + sizes.reduce((sum, size) => sum + size, 0);
    expect(total).toBeLessThanOrEqual(24_000);
    expect(total).toBeGreaterThan(24_000 - FIXED_RESULT_TOKENS);
  });

  test("gives the model no half of a character", async () => {
    const [tool] = await session.load();
    callTool.mockImplementationOnce(async () => text("cut 😀".slice(0, -1)));
    expect((await call(tool)).llmResult).toBe("cut \ufffd");
  });

  test("says only that it failed when the permission cannot be checked", async () => {
    const [tool] = await session.load();
    service.check.mockImplementationOnce(async () => {
      throw new Error("SQLITE_BUSY: SECRET");
    });
    expect(await call(tool)).toEqual({ llmResult: '{"error":"failed"}', terminal: true });
    expect(callTool).not.toHaveBeenCalled();
  });

  test("reads nothing that would not fit in the context", async () => {
    const [tool] = await session.load();
    const result = await call(tool, { budget: FIXED_RESULT_TOKENS - 1 });
    expect(result).toEqual({ llmResult: '{"error":"result_budget_exhausted"}', terminal: true });
    expect(callTool).not.toHaveBeenCalled();
  });

  test("shows a name that cannot pass for another one or for a link", async () => {
    grants = [grant("a`b\u200b\n[c](https://x.example)")];
    const [tool] = await session.load();
    await call(tool);
    await call(tool);
    expect(session.usedTools).toHaveLength(2);
    expect(describeUsedMcpTools(session.usedTools)).toBe(
      "使った MCP ツール: `docs/a\\u0060b\\u200b\\u000a[c](https://x.example)`",
    );
    expect(describeUsedMcpTools([])).toBeUndefined();
    const calls = (names: string[]) => names.map((name) => ({ name, args: {}, result: "" }));
    const ordinary = Array.from({ length: 10 }, (_, index) => `${index}${"a".repeat(99)}`);
    expect(describeUsedMcpTools(calls(ordinary))).toContain(`${ordinary[9]}\``);
    // Six characters for each backtick, which would leave no room for the answer.
    const long = describeUsedMcpTools(calls(ordinary.map((name) => name.replaceAll("a", "`"))));
    expect(long?.length).toBeLessThanOrEqual(1_300);
    expect(long).toMatch(/^使った MCP ツール: `0(\\u0060){99}`, `1(\\u0060){99}` ほか 8 件$/);
  });

  describe("a tool that writes", () => {
    const AWAITING = {
      llmResult: '{"ok":true,"status":"awaiting_approval"}',
      terminal: true,
    };
    const error = (code: string): IToolHandlerResult => ({
      llmResult: JSON.stringify({ error: code }),
      terminal: true,
    });
    const load = async (): Promise<IClientTool | undefined> => {
      grants = [grant("post", { access: "write" })];
      return (await session.load())[0];
    };

    test("asks the user, and neither runs nor counts as used", async () => {
      const tool = await load();
      const { signal } = new AbortController();
      expect(await call(tool, { args: { title: "a" }, signal })).toEqual(AWAITING);
      expect(propose.mock.calls).toEqual([[grants[0] as McpGrant, { title: "a" }, signal]]);
      expect(service.connect).not.toHaveBeenCalled();
      expect(session.usedTools).toEqual([]);
    });

    test("does not ask when the permission is gone, and passes on why there is no card", async () => {
      const tool = await load();
      service.check.mockImplementationOnce(async () => "user_not_allowed");
      expect(await call(tool)).toEqual(error("user_not_allowed"));
      expect(propose).not.toHaveBeenCalled();
      propose.mockImplementationOnce(async () => "discord_failed");
      expect(await call(tool)).toEqual(error("discord_failed"));
    });

    test("asks at most three times in a reply, also in calls made at once", async () => {
      const tool = await load();
      // Without a card, it does not count.
      propose.mockImplementationOnce(async () => "arguments_too_long");
      expect(await call(tool)).toEqual(error("arguments_too_long"));
      const results = await Promise.all([call(tool), call(tool), call(tool), call(tool)]);
      expect(results).toEqual([AWAITING, AWAITING, AWAITING, error("limit_reached")]);
      expect(propose).toHaveBeenCalledTimes(4);
    });

    test("shares the ten calls of a reply with the tools that read", async () => {
      grants = [grant("search"), grant("post", { access: "write" })];
      const [read, write] = await session.load();
      for (let count = 0; count < 9; count += 1) await call(read);
      expect(await call(write)).toEqual(AWAITING);
      expect(await call(write)).toEqual(error("limit_reached"));
      expect(await call(read)).toEqual(error("limit_reached"));
    });
  });

  describe("definitions that do not fit into every request", () => {
    // About 2,500 tokens each: three fit, and four do not.
    const big = (name: string, extra: Partial<McpGrant> = {}): McpGrant => {
      const tool: McpToolDefinition = {
        name,
        description: `Uses ${name}. ${"Word ".repeat(2_000)}`,
        inputSchema: { type: "object", properties: { [`arg_${name}`]: { type: "string" } } },
      };
      return grant(name, { tool, ...extra });
    };
    /** Each call is in a response of its own unless a test says otherwise. */
    let turn = 0;
    const load = async (): Promise<{ describeTools: IClientTool; callTools: IClientTool }> => {
      grants = [big("a"), big("b"), big("c"), big("post", { access: "write" })];
      const [describeTools, callTools, ...rest] = await session.load();
      if (!describeTools || !callTools || rest.length > 0) throw new Error("not indexed");
      return { describeTools, callTools };
    };
    const use = async (
      tool: IClientTool,
      args: unknown,
      options: Omit<CallOptions, "args"> = {},
    ): Promise<IToolHandlerResult> => {
      const checked = tool.validate(args);
      if (!checked.ok) throw new Error(checked.error);
      turn += 1;
      return call(tool, { turn, ...options, args: checked.value as Record<string, unknown> });
    };

    test("are replaced by an index and two tools", async () => {
      grants = [big("a"), big("b"), big("c")];
      expect((await session.load()).map(({ name }) => name)).toEqual([
        "mcp_docs_a",
        "mcp_docs_b",
        "mcp_docs_c",
      ]);
      const { describeTools, callTools } = await load();
      expect([describeTools.name, callTools.name]).toEqual([MCP_DESCRIBE_TOOL, MCP_CALL_TOOL]);
      expect(describeTools.description).toContain(
        "- mcp_docs_a: Uses a.\n- mcp_docs_b: Uses b.\n- mcp_docs_c: Uses c.\n- mcp_docs_post [asks the user]: Uses post.",
      );
      expect(describeTools.description).not.toContain("Word");
      for (const tool of [describeTools, callTools]) {
        expect(tool.isEnabled({ ...CTX, toolsAllowed: false })).toBe(false);
        expect(tool.isEnabled(CTX)).toBe(true);
      }
    });

    test("are read before a call, which then goes to the tool", async () => {
      const { describeTools, callTools } = await load();
      const { llmResult } = await use(describeTools, { names: ["mcp_docs_a", "mcp_docs_x"] });
      expect(llmResult).toContain('"arg_a"');
      expect(llmResult).toContain('{"name":"mcp_docs_x","error":"unknown_tool"}');
      expect(await use(callTools, { name: "mcp_docs_a", arguments: { q: "1" } })).toEqual({
        llmResult: "found",
      });
      expect(callTool.mock.calls[0]?.slice(0, 2)).toEqual([grants[0]?.tool, { q: "1" }]);
      expect(session.usedTools).toMatchObject([{ name: "docs/a", args: { q: "1" } }]);
    });

    test("come in place of a call that did not read them, for reading and writing tools", async () => {
      const { callTools } = await load();
      for (const name of ["a", "post"]) {
        const input = { name: `mcp_docs_${name}`, arguments: {} };
        const { llmResult, terminal } = await use(callTools, input);
        expect(llmResult).toContain("not_run_read_the_definition_first");
        expect(llmResult).toContain(`"arg_${name}"`);
        expect(terminal).toBeUndefined();
        expect(callTool).not.toHaveBeenCalled();
        expect(propose).not.toHaveBeenCalled();
      }
      await use(callTools, { name: "mcp_docs_post", arguments: { title: "a" } });
      expect(propose.mock.calls[0]?.slice(0, 2)).toEqual([grants[3], { title: "a" }]);
      expect(callTool).not.toHaveBeenCalled();
    });

    test("that do not fit are named, and stay unread", async () => {
      const { describeTools, callTools } = await load();
      const names = ["mcp_docs_a", "mcp_docs_b"];
      const { llmResult } = await use(describeTools, { names }, { budget: 3_500 });
      expect(llmResult).toContain('"arg_a"');
      expect(llmResult).not.toContain('"arg_b"');
      expect(JSON.parse(String(llmResult)).omitted).toEqual(["mcp_docs_b"]);
      expect(estimateToolResultTokens(llmResult)).toBeLessThanOrEqual(3_500);
      const early = await use(callTools, { name: "mcp_docs_b", arguments: {} });
      expect(early.llmResult).toContain("not_run");
    });

    test("do not count for calls of the same response, which were written before them", async () => {
      const calls = (...given: [string, object][]): AsyncGenerator<Streamed> =>
        (async function* () {
          for (const [index, [name, args]] of given.entries())
            yield {
              toolCall: { index, id: `c${index}`, name, argumentsDelta: JSON.stringify(args) },
              done: false as const,
            };
          yield { done: true as const, fullText: "", finishReason: "tool_calls" as const };
        })();
      const run = async (first: [string, object]): Promise<void> => {
        grants = [big("a"), big("b"), big("c"), big("post")];
        session = new McpToolSession(service, "1", "3", "4", propose);
        const registry = new ToolRegistry().with(await session.load());
        const post = (guess: string): [string, object] => [
          MCP_CALL_TOOL,
          { name: "mcp_docs_post", arguments: { guess } },
        ];
        const turns = [
          () => calls(first, post("early")),
          () => calls(post("informed")),
          async function* (): AsyncGenerator<Streamed> {
            yield { content: "done", done: false };
            yield { done: true, fullText: "done", finishReason: "stop" };
          },
        ];
        const nothing = (): void => {};
        const result = await runToolLoop({
          llmClient: {
            chatStream: () => (turns.shift() as () => AsyncGenerator<Streamed>)(),
          } as unknown as ILLMClient,
          model: "m",
          messages: [{ role: "user", content: "q" }],
          registry,
          ctx: CTX,
          requestId: "4",
          updater: {
            beginTurn: nothing,
            stageContent: nothing,
            commitTurn: nothing,
            abortTurn: nothing,
            beginToolBlock: nothing,
            endToolBlock: nothing,
            beginServerToolBlock: nothing,
            endServerToolBlock: nothing,
          },
        });
        expect(result.status).toBe("final");
      };
      for (const first of [
        [MCP_DESCRIBE_TOOL, { names: ["mcp_docs_post"] }],
        [MCP_CALL_TOOL, { name: "mcp_docs_post", arguments: { guess: "earlier" } }],
      ] as [string, object][]) {
        callTool.mockClear();
        await run(first);
        expect(callTool.mock.calls.map(([, args]) => args)).toEqual([{ guess: "informed" }]);
      }
    });

    test("count as read only when the whole answer fits", async () => {
      const { describeTools } = await load();
      const names = ["mcp_docs_a"];
      const full = estimateToolResultTokens((await use(describeTools, { names })).llmResult);
      session = new McpToolSession(service, "1", "3", "4", propose);
      const fresh = await load();
      const short = await use(fresh.describeTools, { names }, { budget: full - 1 });
      expect(short.llmResult).toBe('{"tools":[],"omitted":["mcp_docs_a"]}');
      const early = await use(fresh.callTools, { name: "mcp_docs_a", arguments: {} });
      expect(early.llmResult).toContain('"arg_a"');
      expect(callTool).not.toHaveBeenCalled();
    });

    test("do not free a call from the checks and limits of a direct one", async () => {
      const { describeTools, callTools } = await load();
      await use(describeTools, { names: ["mcp_docs_a"] });
      const run = (): Promise<IToolHandlerResult> =>
        use(callTools, { name: "mcp_docs_a", arguments: {} });
      for (const [method, error] of [
        ["check", "user_not_allowed"],
        ["compareWithCurrent", "tool_changed"],
        ["checkStored", "server_removed"],
      ] as const) {
        (service[method] as ReturnType<typeof mock>).mockReturnValueOnce(error);
        expect(await run()).toEqual({ llmResult: JSON.stringify({ error }), terminal: true });
      }
      expect(callTool).not.toHaveBeenCalled();
      for (let index = 3; index < 10; index++) await run();
      expect(callTool).toHaveBeenCalledTimes(7);
      expect((await run()).llmResult).toBe('{"error":"limit_reached"}');
      expect(callTool).toHaveBeenCalledTimes(7);
    });

    test("never come in an answer over the budget, whatever else was asked for", async () => {
      const { describeTools } = await load();
      const names = ["mcp_docs_a", "x", "mcp_docs_b", "y"];
      for (let budget = 2_500; budget < 2_700; budget += 1) {
        const { llmResult } = await use(describeTools, { names }, { budget });
        if (String(llmResult).includes('"arg_a"'))
          expect(estimateToolResultTokens(llmResult)).toBeLessThanOrEqual(budget);
        else expect(budget).toBeLessThan(2_650);
      }
    });

    test("are given one at a time when they are larger than usual", async () => {
      const huge = (name: string): McpGrant => {
        const tool = {
          name,
          description: "あ".repeat(15_000),
          inputSchema: { type: "object" as const },
        };
        return grant(name, { tool });
      };
      grants = [huge("a"), huge("b")];
      const [describeTools] = await session.load();
      if (!describeTools) throw new Error("no tool");
      const { llmResult } = await use(describeTools, { names: ["mcp_docs_a", "mcp_docs_b"] });
      expect(estimateToolResultTokens(llmResult)).toBeGreaterThan(8_000);
      const answer = JSON.parse(String(llmResult));
      expect(answer.tools.map(({ name }: { name: string }) => name)).toEqual(["mcp_docs_a"]);
      expect(answer.omitted).toEqual(["mcp_docs_b"]);
    });

    test("take only names and an object of arguments, also as JSON text", async () => {
      const { describeTools, callTools } = await load();
      for (const names of [undefined, [], [1], Array(6).fill("mcp_docs_a")])
        expect(describeTools.validate({ names })).toMatchObject({ ok: false });
      for (const args of ["[]", "{", [], 1, null])
        expect(callTools.validate({ name: "a", arguments: args })).toMatchObject({ ok: false });
      expect(callTools.validate({ arguments: {} })).toMatchObject({ ok: false });
      // Dropping what is beside `arguments` would run the tool with its defaults.
      for (const misplaced of [{}, { q: "1" }, { arguments: {}, q: "1" }])
        expect(callTools.validate({ name: "a", ...misplaced })).toMatchObject({ ok: false });
      expect(callTools.validate({ name: "a", arguments: {} })).toMatchObject({ ok: true });
      expect(callTools.validate({ name: "a", arguments: '{"q":1}' })).toEqual({
        ok: true,
        value: { name: "a", arguments: { q: 1 } },
      });
      expect((await use(callTools, { name: "mcp_docs_x", arguments: {} })).llmResult).toBe(
        '{"error":"unknown_tool"}',
      );
    });
  });
});
