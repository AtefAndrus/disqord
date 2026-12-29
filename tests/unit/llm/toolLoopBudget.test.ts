import { describe, expect, mock, spyOn, test } from "bun:test";
import {
  BadRequestError,
  ContextLengthExceededError,
  ModelNotServedError,
  ToolProtocolError,
} from "../../../src/errors";
import { estimateToolResultTokens, MESSAGE_OVERHEAD_TOKENS } from "../../../src/llm/contextBudget";
import type { ILLMClient } from "../../../src/llm/openrouter";
import type { IToolLoopParams, IToolLoopUpdater } from "../../../src/llm/toolLoop";
import { FINISHING_RESERVE_TOKENS, MAX_TURNS, runToolLoop } from "../../../src/llm/toolLoop";
import type { IClientTool, IToolContext } from "../../../src/llm/tools/registry";
import { ToolRegistry } from "../../../src/llm/tools/registry";
import type {
  ChatCompletionRequest,
  ChatMessage,
  ServerTool,
  StreamChunk,
  StreamFinalResult,
  StreamReasoningItemChunk,
  StreamServerToolChunk,
  StreamToolCallChunk,
  ToolChatMessage,
} from "../../../src/types";
import { logger } from "../../../src/utils/logger";
import { SHELL_CONTAINER_ID, shellItemWithOutput } from "../../helpers/shellFixtures";

type StreamYield =
  | StreamChunk
  | StreamToolCallChunk
  | StreamReasoningItemChunk
  | StreamServerToolChunk
  | StreamFinalResult;
type TurnScript = () => AsyncGenerator<StreamYield, void, void>;

const ctx: IToolContext = { guildId: "g1", channelId: "c1", userId: "u1" };

function scripted(...chunks: StreamYield[]): TurnScript {
  return async function* () {
    for (const chunk of chunks) yield chunk;
  };
}

function failing(error: Error): TurnScript {
  return async function* () {
    yield* [];
    throw error;
  };
}

function callTurn(...names: string[]): TurnScript {
  return scripted(
    ...names.map(
      (name, index): StreamToolCallChunk => ({
        toolCall: { index, id: `call-${index}-${name}`, name, argumentsDelta: "{}" },
        done: false,
      }),
    ),
    { done: true, fullText: "", finishReason: "tool_calls" },
  );
}

function answer(text: string): TurnScript {
  return scripted(
    { content: text, done: false },
    { done: true, fullText: text, finishReason: "stop" },
  );
}

/** A turn sent with tool_choice "none" whose model still calls a tool after writing text. */
function disobey(text: string, name: string): TurnScript {
  return scripted(
    { content: text, done: false },
    { toolCall: { index: 0, id: "ignored", name, argumentsDelta: "{}" }, done: false },
    { done: true, fullText: text, finishReason: "tool_calls" },
  );
}

function makeClient(scripts: TurnScript[]): {
  client: ILLMClient;
  requests: ChatCompletionRequest[];
} {
  const requests: ChatCompletionRequest[] = [];
  let index = 0;
  const client: ILLMClient = {
    chat: async () => {
      throw new Error("unused");
    },
    chatStream: (request) => {
      requests.push(structuredClone(request));
      const script = scripts[index++];
      if (!script) throw new Error(`no scripted turn #${index}`);
      return script();
    },
    listModelsWithPricing: async () => [],
  };
  return { client, requests };
}

function updater(): IToolLoopUpdater & { aborts: string[]; turns: string[] } {
  const aborts: string[] = [];
  const turns: string[] = [];
  return {
    aborts,
    turns,
    beginTurn: () => {
      turns.push("begin");
    },
    stageContent: () => {},
    commitTurn: (kind) => {
      turns.push(kind);
    },
    abortTurn: (reason) => {
      aborts.push(reason);
      turns.push("abort");
    },
    beginToolBlock: () => {},
    endToolBlock: () => {},
    beginServerToolBlock: () => {},
    endServerToolBlock: () => {},
  };
}

function tool(name: string, handler: IClientTool["handler"]): IClientTool {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: "object", properties: {} },
    isEnabled: () => true,
    validate: (args) => ({ ok: true, value: args }),
    handler,
  };
}

function params(
  client: ILLMClient,
  tools: IClientTool[],
  overrides: Partial<IToolLoopParams> = {},
): IToolLoopParams {
  const registry = new ToolRegistry();
  for (const entry of tools) registry.register(entry);
  return {
    llmClient: client,
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    registry,
    ctx,
    updater: updater(),
    requestId: "req-1",
    timeouts: { idleMs: 2_000, wallMs: 5_000 },
    ...overrides,
  };
}

/** Text whose tool message is estimated at exactly `tokens`. */
function textOfTokens(tokens: number): string {
  return "x".repeat(Math.max(0, tokens - MESSAGE_OVERHEAD_TOKENS) * 4);
}

const toolMessages = (history: readonly { role: string }[]): ToolChatMessage[] =>
  history.filter((message): message is ToolChatMessage => message.role === "tool");

describe("runToolLoop context budget", () => {
  test.each([32_768, 200_000, null])(
    "offering page fetches leaves the tool result budget as it is at context length %p",
    async (contextLength) => {
      const budgetWith = async (type: string): Promise<number> => {
        let budget = Number.NaN;
        const probe = tool("probe", async (_args, toolCtx) => {
          budget = toolCtx.resultBudgetTokens ?? Number.NaN;
          return { llmResult: "ok" };
        });
        const { client } = makeClient([callTurn("probe"), answer("done")]);
        const parameters = { max_uses: 3, max_content_tokens: 6_000 };
        const serverTools: ServerTool[] = [{ type, parameters }];
        await runToolLoop(params(client, [probe], { contextLength, serverTools }));
        return budget;
      };

      const budget = await budgetWith("openrouter:web_fetch");

      expect(budget).toBe(await budgetWith("openrouter:web_other"));
      expect(budget).toBeGreaterThan(0);
    },
  );

  test("does not offer client tools when the context leaves no room for the finishing reserve", async () => {
    const { client, requests } = makeClient([answer("done")]);
    const handler = mock(async () => ({ llmResult: "unused" }));

    const result = await runToolLoop(
      params(client, [tool("probe", handler)], {
        contextLength: 8_000,
        requestFields: { max_output_tokens: 2_000 },
      }),
    );

    expect(result.status).toBe("final");
    expect(requests[0]?.tools).toBeUndefined();
    expect(requests[0]?.tool_choice).toBeUndefined();
  });

  test("hands each call the budget left above the reserve, accepts a terminal result once it is gone, and then answers without tools", async () => {
    const budgets: number[] = [];
    const probe = tool("probe", async (_args, toolCtx) => {
      const budget = toolCtx.resultBudgetTokens ?? Number.NaN;
      budgets.push(budget);
      return budget > 0
        ? { llmResult: textOfTokens(budget) }
        : { llmResult: '{"messages":[],"has_more":true}', terminal: true };
    });
    const { client, requests } = makeClient([
      callTurn("probe"),
      callTurn("probe"),
      disobey("final text", "probe"),
    ]);

    const result = await runToolLoop(
      params(client, [probe], {
        contextLength: 30_000,
        requestFields: { max_output_tokens: 1_000 },
      }),
    );

    expect(result.status).toBe("final");
    if (result.status === "final") expect(result.text).toBe("final text");
    expect(budgets).toHaveLength(2);
    expect(budgets[0]).toBeGreaterThan(1_000);
    expect(budgets[1]).toBe(0);
    const results = toolMessages(result.history);
    expect(estimateToolResultTokens(results[0]?.content ?? "")).toBe(budgets[0] as number);
    expect(results[1]?.content).toBe('{"messages":[],"has_more":true}');
    expect(requests.map((request) => request.tool_choice)).toEqual(["auto", "auto", "none"]);
  });

  test("a shell run to resend leaves less for the tool results", async () => {
    const budgetAfter = async (stdout: string): Promise<number> => {
      const budgets: number[] = [];
      const probe = tool("probe", async (_args, toolCtx) => {
        budgets.push(toolCtx.resultBudgetTokens ?? Number.NaN);
        return { llmResult: "ok" };
      });
      const type = "openrouter:shell";
      const { client } = makeClient([
        scripted(
          { serverTool: { phase: "started", index: 1, type }, done: false },
          {
            serverTool: { phase: "finished", index: 1, type, item: shellItemWithOutput(stdout) },
            done: false,
          },
          {
            toolCall: { index: 2, id: "call-1", name: "probe", argumentsDelta: "{}" },
            done: false,
          },
          { done: true, fullText: "", finishReason: "tool_calls" },
        ),
        answer("done"),
      ]);
      await runToolLoop(
        params(client, [probe], {
          contextLength: 60_000,
          requestFields: { max_output_tokens: 1_000 },
          serverTools: [{ type }],
          shellContainerId: SHELL_CONTAINER_ID,
        }),
      );
      return budgets[0] ?? Number.NaN;
    };
    const short = await budgetAfter("x");
    const long = await budgetAfter("x".repeat(20_000));
    expect(short - long).toBeGreaterThan(4_000);
  });

  test("shell output that the next request shortens is not charged", async () => {
    const budgets: number[] = [];
    const probe = tool("probe", async (_args, toolCtx) => {
      budgets.push(toolCtx.resultBudgetTokens ?? Number.NaN);
      return { llmResult: "ok" };
    });
    const type = "openrouter:shell";
    const item = shellItemWithOutput("x".repeat(59_000));
    const turn = (id: string): TurnScript =>
      scripted(
        { serverTool: { phase: "started", index: 1, type }, done: false },
        { serverTool: { phase: "finished", index: 1, type, item }, done: false },
        { toolCall: { index: 2, id, name: "probe", argumentsDelta: "{}" }, done: false },
        { done: true, fullText: "", finishReason: "tool_calls" },
      );
    const { client, requests } = makeClient([turn("call-1"), turn("call-2"), answer("done")]);
    await runToolLoop(
      params(client, [probe], {
        contextLength: 80_000,
        requestFields: { max_output_tokens: 1_000 },
        serverTools: [{ type }],
        shellContainerId: SHELL_CONTAINER_ID,
      }),
    );
    const sent = requests[2]?.messages.filter(({ role }) => role === "server_tool_item");
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent).length).toBeLessThan(64 * 1024);
    const [first, second] = budgets as [number, number];
    expect(second).toBeGreaterThan(0);
    expect(first - second).toBeLessThan(2_000);
    expect(toolMessages(requests[2]?.messages ?? []).map(({ content }) => content)).toEqual([
      "ok",
      "ok",
    ]);
  });

  test("result_too_large stops the other calls of the turn and the next turn has no tools", async () => {
    const later = mock(async () => ({ llmResult: "later" }));
    const big = tool("big", async (_args, toolCtx) => ({
      llmResult: textOfTokens((toolCtx.resultBudgetTokens ?? 0) + 50),
    }));
    const { client, requests } = makeClient([
      callTurn("big", "later"),
      disobey("answer anyway", "later"),
    ]);

    const toolLines: string[][] = [];
    const log = spyOn(logger, "info").mockImplementation((message, meta) => {
      if (message !== "Tool call") return;
      const { name, status } = meta as { name: string; status: string };
      toolLines.push([name, status]);
    });
    let result: Awaited<ReturnType<typeof runToolLoop>>;
    try {
      result = await runToolLoop(
        params(client, [big, tool("later", later)], {
          contextLength: 30_000,
          requestFields: { max_output_tokens: 1_000 },
        }),
      );
    } finally {
      log.mockRestore();
    }

    expect(result.status).toBe("final");
    // The stopped call never reaches the dispatcher but is still logged.
    expect(toolLines).toEqual([
      ["big", "error"],
      ["later", "error"],
    ]);
    const [first, second] = toolMessages(result.history);
    expect(JSON.parse(first?.content as string)).toMatchObject({ error: "result_too_large" });
    expect(second?.content).toBe('{"error":"client_tools_stopped","reason":"result_too_large"}');
    expect(later).not.toHaveBeenCalled();
    expect(requests[1]?.tool_choice).toBe("none");
  });

  test("passes a result longer than 16 KiB to the next request whole", async () => {
    const json = JSON.stringify({ messages: [{ text: "y".repeat(20_000) }] });
    const { client, requests } = makeClient([callTurn("big"), answer("ok")]);

    const result = await runToolLoop(
      params(client, [tool("big", async () => ({ llmResult: json }))], {
        contextLength: 200_000,
      }),
    );

    expect(result.status).toBe("final");
    const sent = requests[1]?.messages.find((message) => message.role === "tool");
    expect(sent?.content).toBe(json);
  });

  test("reserves the finishing reserve out of every tool's budget", async () => {
    const budgets: number[] = [];
    const { client } = makeClient([callTurn("probe"), answer("ok")]);
    await runToolLoop(
      params(
        client,
        [
          tool("probe", async (_args, toolCtx) => {
            budgets.push(toolCtx.resultBudgetTokens ?? Number.NaN);
            return { llmResult: "small" };
          }),
        ],
        { contextLength: 100_000, requestFields: { max_output_tokens: 4_000 } },
      ),
    );
    const upperBound = Math.floor((100_000 - 4_000) * 0.75) - FINISHING_RESERVE_TOKENS;
    expect(budgets[0]).toBeLessThan(upperBound);
    expect(budgets[0]).toBeGreaterThan(upperBound - 200);
  });
});

describe("runToolLoop context overflow recovery", () => {
  const probe = (): IClientTool => tool("probe", async () => ({ llmResult: "large result" }));

  test("replaces the last tool results and answers once without tools", async () => {
    const loopUpdater = updater();
    const { client, requests } = makeClient([
      callTurn("probe"),
      failing(new ContextLengthExceededError("too long")),
      answer("recovered"),
    ]);

    const result = await runToolLoop(params(client, [probe()], { updater: loopUpdater }));

    expect(result.status).toBe("final");
    if (result.status === "final") expect(result.text).toBe("recovered");
    expect(requests).toHaveLength(3);
    expect(result.turnCount).toBe(2);
    expect(requests[2]?.tool_choice).toBe("none");
    const sent = requests[2]?.messages.filter((message) => message.role === "tool");
    expect(sent?.map((message) => message.content)).toEqual([
      '{"error":"result_dropped","reason":"context_overflow"}',
    ]);
    expect(loopUpdater.aborts).toEqual(["context length exceeded"]);
  });

  test("recovers at most once", async () => {
    const { client, requests } = makeClient([
      callTurn("probe"),
      failing(new ContextLengthExceededError("too long")),
      failing(new ContextLengthExceededError("still too long")),
    ]);

    const result = await runToolLoop(params(client, [probe()]));

    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.error).toBeInstanceOf(ContextLengthExceededError);
    expect(requests).toHaveLength(3);
  });

  test("does not recover when the first request is rejected", async () => {
    const { client, requests } = makeClient([failing(new ContextLengthExceededError("too long"))]);

    const result = await runToolLoop(params(client, [probe()]));

    expect(result.status).toBe("error");
    expect(requests).toHaveLength(1);
  });

  test("does not recover from a 400 that carries no error_type", async () => {
    const { client, requests } = makeClient([
      callTurn("probe"),
      failing(new BadRequestError("bad request")),
    ]);

    const result = await runToolLoop(params(client, [probe()]));

    expect(result.status).toBe("error");
    expect(requests).toHaveLength(2);
  });
});

describe("runToolLoop final turn rejected by a provider that takes only tool_choice auto", () => {
  const rejected = (): TurnScript =>
    failing(new BadRequestError("Model call failed: invalid request (400)"));
  const toolTurns = (): TurnScript[] => Array.from({ length: MAX_TURNS - 1 }, () => callTurn("a"));

  test("resends the final turn with auto and an instruction to answer", async () => {
    const loopUpdater = updater();
    const { client, requests } = makeClient([...toolTurns(), rejected(), answer("done")]);

    const result = await runToolLoop(
      params(client, [tool("a", async () => ({ llmResult: "r" }))], { updater: loopUpdater }),
    );

    expect(result.status).toBe("final");
    if (result.status === "final") expect(result.text).toBe("done");
    expect(result.turnCount).toBe(MAX_TURNS);
    expect(requests.map((request) => request.tool_choice)).toEqual([
      ...Array.from({ length: MAX_TURNS - 1 }, () => "auto" as const),
      "none",
      "auto",
    ]);
    const [final, resent] = requests.slice(-2);
    expect(resent?.tools).toEqual(final?.tools);
    expect(resent?.messages.slice(0, -1)).toEqual(final?.messages as ChatMessage[]);
    const instruction = resent?.messages.at(-1);
    expect(instruction?.role).toBe("system");
    expect(instruction?.content).toContain(
      "これ以上ツールを呼ばず、ここまでに得た情報だけで今すぐ利用者に答えること",
    );
    expect(result.history).not.toContainEqual(instruction);
    expect(loopUpdater.aborts).toEqual(["final turn rejected"]);
    expect(loopUpdater.turns.slice(-4)).toEqual(["begin", "abort", "begin", "final"]);
    expect(loopUpdater.turns).toHaveLength(2 * (MAX_TURNS + 1));
  });

  test("extra turns move the final turn", async () => {
    const { client, requests } = makeClient([
      ...toolTurns(),
      callTurn("a"),
      callTurn("a"),
      answer("done"),
    ]);
    const tools = [tool("a", async () => ({ llmResult: "r" }))];
    const result = await runToolLoop(params(client, tools, { extraTurns: 2 }));
    expect(result.status).toBe("final");
    expect(requests.map((request) => request.tool_choice)).toEqual([
      ...Array.from({ length: MAX_TURNS + 1 }, () => "auto" as const),
      "none",
    ]);
  });

  test("does not resend when the 400 comes after text", async () => {
    const { client, requests } = makeClient([
      ...toolTurns(),
      async function* () {
        yield { content: "partial", done: false };
        throw new BadRequestError("stream failed");
      },
    ]);

    const result = await runToolLoop(params(client, [tool("a", async () => ({ llmResult: "r" }))]));

    expect(result.status).toBe("error");
    expect(requests).toHaveLength(MAX_TURNS);
    expect(result.turnCount).toBe(MAX_TURNS);
  });

  test.each([
    ["resent", "tool_calls"],
    ["resent", "length"],
    ["resent", "content_filter"],
    ["original", "length"],
    ["original", "content_filter"],
  ] as const)(
    "answers with the text of a final turn that also calls a tool (%s, %s)",
    async (sent, finishReason) => {
      const handler = mock(async () => ({ llmResult: "r" }));
      const { client } = makeClient([
        ...toolTurns(),
        ...(sent === "resent" ? [rejected()] : []),
        scripted(
          { content: "text", done: false },
          { toolCall: { index: 0, id: "ignored", name: "a", argumentsDelta: "{" }, done: false },
          { done: true, fullText: "text", finishReason },
        ),
      ]);

      const result = await runToolLoop(params(client, [tool("a", handler)]));

      expect(result.status).toBe("final");
      if (result.status === "final") {
        expect(result.text).toBe("text");
        expect(result.finishReason).toBe(finishReason === "tool_calls" ? "stop" : finishReason);
      }
      expect(handler).toHaveBeenCalledTimes(MAX_TURNS - 1);
    },
  );

  test("resends at most once", async () => {
    const { client, requests } = makeClient([...toolTurns(), rejected(), rejected()]);

    const result = await runToolLoop(params(client, [tool("a", async () => ({ llmResult: "r" }))]));

    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.error).toBeInstanceOf(BadRequestError);
    expect(requests).toHaveLength(MAX_TURNS + 1);
  });

  test("does not run a tool the model calls on the resent turn", async () => {
    const handler = mock(async () => ({ llmResult: "r" }));
    const { client, requests } = makeClient([...toolTurns(), rejected(), callTurn("a")]);

    const result = await runToolLoop(params(client, [tool("a", handler)]));

    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect(handler).toHaveBeenCalledTimes(MAX_TURNS - 1);
    expect(requests).toHaveLength(MAX_TURNS + 1);
  });

  test("combines with the context overflow recovery in either order", async () => {
    const overflow = (): TurnScript => failing(new ContextLengthExceededError("too long"));
    for (const failures of [
      [overflow(), rejected()],
      [rejected(), overflow()],
    ]) {
      const { client, requests } = makeClient([...toolTurns(), ...failures, answer("done")]);

      const result = await runToolLoop(
        params(client, [tool("a", async () => ({ llmResult: "r" }))]),
      );

      expect(result.status).toBe("final");
      expect(requests).toHaveLength(MAX_TURNS + 2);
      expect(requests.at(-1)?.tool_choice).toBe("auto");
      const lastResult = requests.at(-1)?.messages.findLast((message) => message.role === "tool");
      expect(lastResult?.content).toBe('{"error":"result_dropped","reason":"context_overflow"}');
    }
  });
});

describe("runToolLoop resends after a page was read", () => {
  const page = (status: string): StreamServerToolChunk => {
    const type = "openrouter:web_fetch";
    const item = { type, url: "https://a.test/p", status };
    return { serverTool: { phase: "finished", index: 0, type, item }, done: false };
  };
  const failingAfter = (status: string, error: Error): TurnScript =>
    async function* () {
      yield page(status);
      throw error;
    };
  const encrypted: StreamReasoningItemChunk = {
    reasoningItem: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "x" },
    done: false,
  };
  const reasoningCallTurn = scripted(
    encrypted,
    { toolCall: { index: 0, id: "call-0", name: "probe", argumentsDelta: "{}" }, done: false },
    { done: true, fullText: "", finishReason: "tool_calls" },
  );
  test.each([
    ["context overflow", new ContextLengthExceededError("too long"), 1],
    ["rejected final turn", new BadRequestError("rejected"), MAX_TURNS - 1],
    ["unserved reasoning", new ModelNotServedError("no endpoint"), 1],
  ] as const)(
    "%s: the fetch tool is left out only when a page was read",
    async (_name, error, toolTurns) => {
      for (const status of ["completed", "incomplete"]) {
        const { client, requests } = makeClient([
          ...Array.from({ length: toolTurns }, () => reasoningCallTurn),
          failingAfter(status, error),
          answer("done"),
        ]);
        const probe = tool("probe", async () => ({ llmResult: "ok" }));
        const result = await runToolLoop(
          params(client, [probe], {
            serverTools: [{ type: "openrouter:web_search" }, { type: "openrouter:web_fetch" }],
          }),
        );
        expect(result.status).toBe("final");
        expect(requests).toHaveLength(toolTurns + 2);
        const offersFetch = requests.map(
          (request) => request.tools?.some(({ type }) => type === "openrouter:web_fetch") ?? false,
        );
        expect(offersFetch.slice(-2)).toEqual([true, status !== "completed"]);
        expect(requests.at(-1)?.tools?.some(({ type }) => type === "openrouter:web_search")).toBe(
          true,
        );
        expect(result.webFetches).toEqual([{ host: "a.test", status }]);
        expect(result.turnCount).toBe(toolTurns + 2);
      }
    },
  );
});
