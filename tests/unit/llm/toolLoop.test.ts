import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordAPIError, HTTPError } from "discord.js";
import {
  BadRequestError,
  ContextLengthExceededError,
  ModelNotServedError,
  StreamProtocolError,
  ToolProtocolError,
} from "../../../src/errors";
import type { ILLMClient } from "../../../src/llm/openrouter";
import { MAX_TOOL_CALL_INDEX, OpenRouterClient } from "../../../src/llm/openrouter";
import type {
  IToolLoopParams,
  IToolLoopUpdater,
  ServerToolOutcome,
  ToolLoopRequestFields,
  ToolLoopResult,
} from "../../../src/llm/toolLoop";
import {
  MAX_DISTINCT_TOOL_CALLS_HARD_CAP,
  MAX_SHELL_ITEMS,
  MAX_SHELL_ITEMS_BYTES,
  MAX_TOOL_CALLS_PER_TURN,
  MAX_TURN_ACCUM_BYTES,
  MAX_TURNS,
  runToolLoop,
  SERVER_TOOL_CALL_BUDGET,
  TOOL_CALL_FRAGMENT_OVERHEAD_BYTES,
} from "../../../src/llm/toolLoop";
import type { IClientTool, IToolContext } from "../../../src/llm/tools/registry";
import { ToolRegistry } from "../../../src/llm/tools/registry";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ResponsesReasoningItem,
  StreamChunk,
  StreamFinalResult,
  StreamHeartbeatChunk,
  StreamReasoningItemChunk,
  StreamServerToolChunk,
  StreamToolCallChunk,
} from "../../../src/types";
import { createLogFileWriter } from "../../../src/utils/logFile";
import { logger, setLogFileWriter } from "../../../src/utils/logger";
import { onFakeClock } from "../../helpers/fakeClock";
import {
  capturedShellItem,
  failedShellItem,
  SERVER_TOOL_REASONING_ITEM,
  SHELL_CONTAINER_ID,
  shellItemWithOutput,
} from "../../helpers/shellFixtures";

type StreamYield =
  | StreamChunk
  | StreamToolCallChunk
  | StreamReasoningItemChunk
  | StreamServerToolChunk
  | StreamHeartbeatChunk
  | StreamFinalResult;
type TurnScript = (
  request: ChatCompletionRequest,
  signal: AbortSignal,
) => AsyncGenerator<StreamYield, void, void>;

const ctx: IToolContext = { guildId: "g1", channelId: "c1", userId: "u1" };
const FAST_TIMEOUTS = { idleMs: 2_000, wallMs: 5_000 };

// ---------------------------------------------------------------------------
// Stream chunk builders
// ---------------------------------------------------------------------------

function content(text: string): StreamChunk {
  return { content: text, done: false };
}

function toolCall(delta: {
  index: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
}): StreamToolCallChunk {
  return { toolCall: delta, done: false };
}

function final(overrides: Partial<StreamFinalResult> = {}): StreamFinalResult {
  return {
    done: true,
    fullText: "",
    finishReason: null,
    ...overrides,
  };
}

function heartbeat(): StreamHeartbeatChunk {
  return { heartbeat: true, done: false };
}

function webFetch(url: string, status = "completed"): StreamServerToolChunk {
  const type = "openrouter:web_fetch";
  return {
    serverTool: { phase: "finished", index: 0, type, item: { type, url, status } },
    done: false,
  };
}

function reasoningItem(item: ResponsesReasoningItem): StreamReasoningItemChunk {
  return { reasoningItem: item, done: false };
}

const usage1 = (n: number): NonNullable<ChatCompletionResponse["usage"]> => ({
  prompt_tokens: n,
  completion_tokens: n * 2,
  total_tokens: n * 3,
});

// ---------------------------------------------------------------------------
// Mock ILLMClient: pops one scripted async generator per chatStream() call.
// ---------------------------------------------------------------------------

function makeClient(scripts: TurnScript[]): {
  client: ILLMClient;
  requests: ChatCompletionRequest[];
  callCount: () => number;
} {
  const requests: ChatCompletionRequest[] = [];
  let i = 0;
  const client: ILLMClient = {
    chat: async () => {
      throw new Error("chat() is not used by the tool loop");
    },
    chatStream: (request, signal) => {
      requests.push(request);
      const script = scripts[i++];
      if (!script) {
        throw new Error(`no scripted turn for chatStream() call #${i}`);
      }
      return script(request, signal ?? new AbortController().signal);
    },
    listModelsWithPricing: async () => [],
  };
  return { client, requests, callCount: () => i };
}

/** Turn script that yields a fixed sequence of chunks, ignoring the signal. */
function scripted(...chunks: StreamYield[]): TurnScript {
  return async function* () {
    for (const chunk of chunks) {
      yield chunk;
    }
  };
}

/**
 * Resolves once `signal` aborts. Mirrors the real `chatStream()`'s
 * `reader.read()`, which rejects promptly once its underlying fetch is
 * aborted — a fake generator that instead hangs on an unconditional
 * `await new Promise(() => {})` would make `runTurn()`'s `iterator.return()`
 * wait forever, since an async generator's `.return()` can only take effect
 * once its current pending `await` settles.
 */
function hangUntilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 手動で resolve タイミングを制御できる Promise。 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// Recording updater
// ---------------------------------------------------------------------------

class RecordedUpdater implements IToolLoopUpdater {
  events: string[] = [];
  beginCount = 0;
  commitCount = 0;
  abortCount = 0;
  commits: ("tool_calls" | "final")[] = [];

  constructor(private readonly throwOn: Set<string> = new Set()) {}

  private maybeThrow(name: string): void {
    if (this.throwOn.has(name)) throw new Error(`boom:${name}`);
  }

  beginTurn(): void {
    this.beginCount++;
    this.events.push("beginTurn");
    this.maybeThrow("beginTurn");
  }
  stageContent(text: string): void {
    this.events.push(`stageContent:${text}`);
    this.maybeThrow("stageContent");
  }
  commitTurn(kind: "tool_calls" | "final"): void {
    this.commitCount++;
    this.commits.push(kind);
    this.events.push(`commitTurn:${kind}`);
    this.maybeThrow("commitTurn");
  }
  abortTurn(reason: string): void {
    this.abortCount++;
    this.events.push(`abortTurn:${reason}`);
    this.maybeThrow("abortTurn");
  }
  beginToolBlock(name: string): void {
    this.events.push(`beginToolBlock:${name}`);
    this.maybeThrow("beginToolBlock");
  }
  endToolBlock(name: string): void {
    this.events.push(`endToolBlock:${name}`);
    this.maybeThrow("endToolBlock");
  }
  beginServerToolBlock(key: string, type: string): void {
    this.events.push(`beginServerToolBlock:${key}:${type}`);
    this.maybeThrow("beginServerToolBlock");
  }
  endServerToolBlock(key: string, type: string, outcome: ServerToolOutcome): void {
    this.events.push(`endServerToolBlock:${key}:${type}:${JSON.stringify(outcome)}`);
    this.maybeThrow("endServerToolBlock");
  }
}

// ---------------------------------------------------------------------------
// Fake tool
// ---------------------------------------------------------------------------

function makeEchoTool(overrides: Partial<IClientTool> = {}): IClientTool {
  return {
    name: "echo_tool",
    description: "Echoes arguments back as JSON.",
    parameters: { type: "object", properties: {} },
    isEnabled: () => true,
    validate: (args: unknown) => ({ ok: true, value: args }),
    handler: async (args: unknown) => ({ llmResult: `echo:${JSON.stringify(args)}` }),
    ...overrides,
  };
}

function baseParams(overrides: Partial<IToolLoopParams> = {}): IToolLoopParams {
  const { client } = makeClient([
    scripted(content("hi"), final({ fullText: "hi", finishReason: "stop" })),
  ]);
  return {
    llmClient: client,
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    registry: new ToolRegistry(),
    ctx,
    updater: new RecordedUpdater(),
    requestId: "req-1",
    timeouts: FAST_TIMEOUTS,
    ...overrides,
  };
}

function expectFinal(
  result: ToolLoopResult,
): asserts result is Extract<ToolLoopResult, { status: "final" }> {
  expect(result.status).toBe("final");
}
function expectError(
  result: ToolLoopResult,
): asserts result is Extract<ToolLoopResult, { status: "error" }> {
  expect(result.status).toBe("error");
}
function expectCancelled(
  result: ToolLoopResult,
): asserts result is Extract<ToolLoopResult, { status: "cancelled" }> {
  expect(result.status).toBe("cancelled");
}

// ---------------------------------------------------------------------------
// Request fields carried onto every turn
// ---------------------------------------------------------------------------

describe("runToolLoop: requestFields", () => {
  function twoTurnClient(): ReturnType<typeof makeClient> {
    return makeClient([
      scripted(
        toolCall({ index: 0, id: "c1", name: "t", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);
  }

  test("with no requestFields, each turn's request holds exactly the fields the loop builds", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t" }));
    const { client, requests } = twoTurnClient();

    expectFinal(await runToolLoop(baseParams({ llmClient: client, registry })));

    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(Object.keys(request).sort()).toEqual(["messages", "model", "tool_choice", "tools"]);
    }
  });

  test("requestFields reach the first request and the re-request after tool dispatch alike", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t" }));
    const { client, requests } = twoTurnClient();

    expectFinal(
      await runToolLoop(
        baseParams({
          llmClient: client,
          registry,
          requestFields: { parallel_tool_calls: false },
        }),
      ),
    );

    expect(requests.map((request) => request.parallel_tool_calls)).toEqual([false, false]);
  });

  test("session_id is carried onto every request in a tool loop", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t" }));
    const { client, requests } = twoTurnClient();

    expectFinal(
      await runToolLoop(
        baseParams({
          llmClient: client,
          registry,
          requestFields: { session_id: "opaque-session-id" },
        }),
      ),
    );

    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request.session_id)).toEqual([
      "opaque-session-id",
      "opaque-session-id",
    ]);
  });

  test('requestFields also reach the forced-final request (tool_choice:"none")', async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t" }));
    const { client, requests } = makeClient([
      ...Array.from({ length: MAX_TURNS - 1 }, (_, i) =>
        scripted(
          toolCall({ index: 0, id: `c${i}`, name: "t", argumentsDelta: "{}" }),
          final({ fullText: "", finishReason: "tool_calls" }),
        ),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);

    expectFinal(
      await runToolLoop(
        baseParams({
          llmClient: client,
          registry,
          requestFields: { parallel_tool_calls: false },
        }),
      ),
    );

    expect(requests).toHaveLength(MAX_TURNS);
    expect(requests.at(-1)?.tool_choice).toBe("none");
    expect(requests.map((request) => request.parallel_tool_calls)).toEqual(
      Array.from({ length: MAX_TURNS }, () => false),
    );
  });

  test("a requestFields entry cannot supply a field the loop owns, including ones the loop omits", async () => {
    const { client, requests } = makeClient([
      scripted(content("hi"), final({ fullText: "hi", finishReason: "stop" })),
    ]);

    // Empty registry and no plugins: the loop leaves `plugins` / `tools` /
    // `tool_choice` out of the request, so a plain spread would let these through.
    expectFinal(
      await runToolLoop(
        baseParams({
          llmClient: client,
          requestFields: {
            model: "smuggled",
            messages: [],
            plugins: [{ id: "file-parser" }],
            tools: [{ type: "openrouter:web_search" }],
            tool_choice: "required",
            parallel_tool_calls: false,
          } as IToolLoopParams["requestFields"],
        }),
      ),
    );

    expect(requests[0]?.model).toBe(baseParams().model);
    expect(requests[0]?.messages).toEqual(baseParams().messages);
    expect(Object.keys(requests[0] ?? {}).sort()).toEqual([
      "messages",
      "model",
      "parallel_tool_calls",
    ]);
  });
});

// ---------------------------------------------------------------------------
// No tools registered
// ---------------------------------------------------------------------------

describe("runToolLoop: no tools", () => {
  test("single request, tools/tool_choice omitted, content staged and committed as final", async () => {
    const { client, requests, callCount } = makeClient([
      scripted(
        content("Hello"),
        content(", world"),
        final({
          fullText: "Hello, world",
          finishReason: "stop",
          model: "m1",
          provider: "p1",
          usage: usage1(1),
        }),
      ),
    ]);
    const updater = new RecordedUpdater();
    const initialMessages: ChatMessage[] = [{ role: "user", content: "hi" }];
    const result = await runToolLoop(
      baseParams({ llmClient: client, updater, messages: initialMessages }),
    );

    expect(callCount()).toBe(1);
    expect(requests[0]?.tools).toBeUndefined();
    expect(requests[0]?.tool_choice).toBeUndefined();

    expectFinal(result);
    expect(result.text).toBe("Hello, world");
    expect(result.finishReason).toBe("stop");
    expect(result.model).toBe("m1");
    expect(result.provider).toBe("p1");
    expect(result.usage).toEqual({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
    expect(result.history).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello, world" },
    ]);

    // Caller's original array is untouched.
    expect(initialMessages).toEqual([{ role: "user", content: "hi" }]);

    expect(updater.events).toEqual([
      "beginTurn",
      "stageContent:Hello",
      "stageContent:Hello, world",
      "commitTurn:final",
    ]);
    expect(updater.beginCount).toBe(1);
    expect(updater.commitCount).toBe(1);
    expect(updater.abortCount).toBe(0);
  });

  test('finish_reason:"tool_calls" with no tools offered fails the turn instead of dispatching a hallucinated call (no second request)', async () => {
    const { client, callCount } = makeClient([
      scripted(
        toolCall({ index: 0, id: "call_1", name: "made_up_tool", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
    ]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, updater }));

    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    // No follow-up request was made to resolve the hallucinated call.
    expect(callCount()).toBe(1);
    expect(updater.commitCount).toBe(0);
    expect(updater.abortCount).toBe(1);
    // Nothing beyond the initial user message was pushed to history.
    expect(result.history).toEqual([{ role: "user", content: "hi" }]);
  });

  test('tool_call fragments accumulated with no tools offered fail the turn (as the "no tools offered" guard, not the generic "stop"-with-fragments error) even when finish_reason ultimately arrives as "stop"', async () => {
    // Fragments alone (condition (a) in the design) must trip the no-tools
    // guard even when finish_reason never comes back as "tool_calls" —
    // exercised here via finish_reason:"stop", which without this guard's
    // priority would instead surface the older/generic 'received tool_call
    // fragments with finish_reason "stop"' error.
    const { client, callCount } = makeClient([
      scripted(
        toolCall({ index: 0, id: "call_1", name: "made_up_tool", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "stop" }),
      ),
    ]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, updater }));

    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect((result.error as Error).message).toContain("no tools were offered");
    expect(callCount()).toBe(1);
  });

  test(
    'finish_reason:"tool_calls" with zero tool_call fragments and no tools offered also fails the turn ' +
      "(condition (b) alone, independent of the fragment-present case above)",
    async () => {
      // Unlike the two tests above, the model here never emits a single
      // tool_call delta — only the terminal finish_reason claims "tool_calls".
      // The "no tools offered" guard's `hasToolFragments || finishReason ===
      // "tool_calls"` condition must still trip on finishReason alone; without
      // that disjunct this would instead fall through to
      // `normalizeToolCalls()`'s empty-accumulation path.
      const { client, callCount } = makeClient([
        scripted(final({ fullText: "", finishReason: "tool_calls" })),
      ]);
      const updater = new RecordedUpdater();
      const result = await runToolLoop(baseParams({ llmClient: client, updater }));

      expectError(result);
      expect(result.error).toBeInstanceOf(ToolProtocolError);
      // No follow-up request was made to resolve the (nonexistent) call.
      expect(callCount()).toBe(1);
    },
  );
});

// ---------------------------------------------------------------------------
// Server tool only
// ---------------------------------------------------------------------------

describe("runToolLoop: server tool only", () => {
  test("client + server tools combine in the request, but only the client tool is ever dispatchable", async () => {
    let handlerCalls = 0;
    const registry = new ToolRegistry();
    registry.register(
      makeEchoTool({
        handler: async (args) => {
          handlerCalls++;
          return { llmResult: `echo:${JSON.stringify(args)}` };
        },
      }),
    );
    // The model never emits a tool_calls delta here (as if the server tool
    // fully handled the turn server-side); the client tool is still offered
    // but is never invoked.
    const { client, requests } = makeClient([
      scripted(
        content("no tools needed"),
        final({ fullText: "no tools needed", finishReason: "stop" }),
      ),
    ]);
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        registry,
        serverTools: [{ type: "openrouter:web_search" }],
      }),
    );

    expectFinal(result);
    expect(requests[0]?.tool_choice).toBe("auto");
    expect(requests[0]?.tools).toEqual([
      {
        type: "function",
        function: {
          name: "echo_tool",
          description: "Echoes arguments back as JSON.",
          parameters: { type: "object", properties: {} },
        },
      },
      { type: "openrouter:web_search" },
    ]);
    expect(handlerCalls).toBe(0);
  });

  test("server-tool-only registry (no client tools) still sends tools, omits nothing", async () => {
    const { client, requests } = makeClient([
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        registry: new ToolRegistry(),
        serverTools: [{ type: "openrouter:web_search" }],
      }),
    );
    expectFinal(result);
    expect(requests[0]?.tools).toEqual([{ type: "openrouter:web_search" }]);
    expect(requests[0]?.tool_choice).toBe("auto");
  });

  test("web search and fetch traces from every turn reach the final result in order; none means no field", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool());
    const { client } = makeClient([
      scripted(
        webFetch("https://a.test/p"),
        toolCall({ index: 0, id: "call_1", name: "echo_tool", argumentsDelta: "{}" }),
        final({
          finishReason: "tool_calls",
          webSearch: { calls: [{ query: "q1", sources: ["https://a.test/"] }], results: [] },
        }),
      ),
      scripted(
        webFetch("https://b.test/p", "incomplete"),
        content("done"),
        final({
          fullText: "done",
          finishReason: "stop",
          webSearch: {
            calls: [{ query: "q2", sources: [] }],
            results: [{ url: "https://a.test/", title: "A" }],
          },
        }),
      ),
    ]);
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        registry,
        serverTools: [{ type: "openrouter:web_search" }],
      }),
    );

    expectFinal(result);
    expect(result.webSearch).toEqual({
      calls: [
        { query: "q1", sources: ["https://a.test/"] },
        { query: "q2", sources: [] },
      ],
      results: [{ url: "https://a.test/", title: "A" }],
    });
    expect(result.webFetches).toEqual([
      { host: "a.test", status: "completed" },
      { host: "b.test", status: "incomplete" },
    ]);

    const { client: plain } = makeClient([
      scripted(content("hi"), final({ fullText: "hi", finishReason: "stop" })),
    ]);
    const plainResult = await runToolLoop(baseParams({ llmClient: plain }));
    expectFinal(plainResult);
    expect("webSearch" in plainResult).toBe(false);
    expect("webFetches" in plainResult).toBe(false);
  });

  test.each(["error", "cancelled"] as const)(
    "a page read before the turn ended as %s stays in the result, and its cost counts as missing",
    async (status) => {
      const controller = new AbortController();
      const { client } = makeClient([
        async function* () {
          yield webFetch("https://a.test/p");
          if (status === "cancelled") controller.abort();
          throw new StreamProtocolError("broken");
        },
      ]);
      const result = await runToolLoop(
        baseParams({ llmClient: client, signal: controller.signal }),
      );
      expect(result.status).toBe(status);
      expect(result.webFetches).toEqual([{ host: "a.test", status: "completed" }]);
      expect(result.turnCount).toBe(1);
      expect(result.costReportedTurnCount).toBe(0);
    },
  );

  test("server-tool-only request: a function call is a hallucination and ends the loop without resending the server tool", async () => {
    const { client, callCount } = makeClient([
      scripted(
        toolCall({ index: 0, id: "call_1", name: "made_up_tool", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(content("second"), final({ fullText: "second", finishReason: "stop" })),
    ]);
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        registry: new ToolRegistry(),
        serverTools: [{ type: "openrouter:web_search" }],
      }),
    );

    expectError(result);
    expect((result.error as Error).message).toContain("no tools were offered");
    expect(callCount()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Server tool runs: progress, budget, shell items
// ---------------------------------------------------------------------------

function serverToolStarted(index: number, type = "openrouter:shell"): StreamServerToolChunk {
  return { serverTool: { phase: "started", index, type }, done: false };
}

function serverToolFinished(
  index: number,
  item: Record<string, unknown> = capturedShellItem(),
): StreamServerToolChunk {
  return {
    serverTool: { phase: "finished", index, type: String(item.type), item },
    done: false,
  };
}

function serverToolSeen(type: string): StreamServerToolChunk {
  return { serverTool: { phase: "seen", type }, done: false };
}

function shellRun(index: number, item?: Record<string, unknown>): StreamServerToolChunk[] {
  return [serverToolStarted(index), serverToolFinished(index, item)];
}

function usageWithCalls(calls?: number): NonNullable<ChatCompletionResponse["usage"]> {
  return {
    ...usage1(1),
    ...(calls !== undefined && { server_tool_use_details: { tool_calls_requested: calls } }),
  };
}

const answer = (usage = usageWithCalls()): StreamYield[] => [
  content("done"),
  final({ fullText: "done", finishReason: "stop", usage }),
];

const callsEcho = (id: string, usage = usageWithCalls()): StreamYield[] => [
  toolCall({ index: 9, id, name: "echo_tool", argumentsDelta: "{}" }),
  final({ finishReason: "tool_calls", usage }),
];

function shellParams(
  client: ILLMClient,
  overrides: Partial<IToolLoopParams> = {},
): IToolLoopParams {
  const registry = new ToolRegistry();
  registry.register(makeEchoTool());
  return baseParams({
    llmClient: client,
    registry,
    serverTools: [{ type: "openrouter:shell" }],
    shellContainerId: SHELL_CONTAINER_ID,
    serverToolCallBudget: SERVER_TOOL_CALL_BUDGET,
    ...overrides,
  });
}

const sentShellItems = (request: ChatCompletionRequest | undefined): Record<string, unknown>[] =>
  (request?.messages ?? []).flatMap((message) =>
    message.role === "server_tool_item" ? [message.item] : [],
  );

describe("runToolLoop: server tool progress", () => {
  test("brackets each run with a key that stays unique across turns", async () => {
    const updater = new RecordedUpdater();
    const { client } = makeClient([
      scripted(...shellRun(0), ...callsEcho("call_1")),
      scripted(...shellRun(0), ...answer()),
    ]);
    expectFinal(await runToolLoop(shellParams(client, { updater })));
    const outcome = JSON.stringify({ kind: "shell", commands: 1, failed: 0 });
    expect(updater.events.filter((event) => event.includes("ServerToolBlock"))).toEqual([
      "beginServerToolBlock:1:0:openrouter:shell",
      `endServerToolBlock:1:0:openrouter:shell:${outcome}`,
      "beginServerToolBlock:2:0:openrouter:shell",
      `endServerToolBlock:2:0:openrouter:shell:${outcome}`,
    ]);
  });

  test.each<[string, TurnScript, string]>([
    ["completes", scripted(serverToolStarted(3), ...answer()), "commitTurn:final"],
    [
      "fails",
      async function* () {
        yield serverToolStarted(3);
        throw new Error("connection lost");
      },
      "abortTurn:",
    ],
  ])("closes a run left open as aborted when the turn %s", async (_label, script, closing) => {
    const updater = new RecordedUpdater();
    const { client } = makeClient([script]);
    const result = await runToolLoop(shellParams(client, { updater }));
    const closed = updater.events.indexOf(
      `endServerToolBlock:1:3:openrouter:shell:${JSON.stringify({ kind: "aborted" })}`,
    );
    expect(closed).toBeGreaterThan(-1);
    expect(updater.events.findIndex((event) => event.startsWith(closing))).toBeGreaterThan(closed);
    expect(result.shellRuns).toMatchObject({ aborted: true, items: [] });
  });

  test("closes an open run as aborted when the user stops the response", async () => {
    const controller = new AbortController();
    const updater = new RecordedUpdater();
    const { client } = makeClient([
      async function* (_request, signal) {
        yield serverToolStarted(0);
        controller.abort();
        await hangUntilAborted(signal);
      },
    ]);
    const result = await runToolLoop(shellParams(client, { updater, signal: controller.signal }));
    expectCancelled(result);
    expect(result.shellRuns?.aborted).toBe(true);
    expect(updater.events.some((event) => event.startsWith("endServerToolBlock"))).toBe(false);
  });

  test("a throwing updater does not lose the run or the answer", async () => {
    const updater = new RecordedUpdater(new Set(["beginServerToolBlock", "endServerToolBlock"]));
    const { client } = makeClient([scripted(...shellRun(0), ...answer())]);
    const result = await runToolLoop(shellParams(client, { updater }));
    expectFinal(result);
    expect(result.shellRuns?.items).toHaveLength(1);
  });
});

describe("runToolLoop: server tool budget", () => {
  const limits = (requests: ChatCompletionRequest[]): (number | undefined)[] =>
    requests.map((request) => request.max_tool_calls);
  const offers = (requests: ChatCompletionRequest[]): boolean[] =>
    requests.map(
      (request) => request.tools?.some((tool) => tool.type === "openrouter:shell") ?? false,
    );

  test("sends what is left and stops offering server tools once it is spent", async () => {
    const { client, requests } = makeClient([
      scripted(...callsEcho("call_1", usageWithCalls(3))),
      scripted(...callsEcho("call_2", usageWithCalls(5))),
      scripted(...answer()),
    ]);
    expectFinal(await runToolLoop(shellParams(client)));
    expect(limits(requests)).toEqual([SERVER_TOOL_CALL_BUDGET, 5, undefined]);
    expect(offers(requests)).toEqual([true, true, false]);
    expect(requests[2]?.tools).toHaveLength(1);
    expect(requests[2]).not.toHaveProperty("max_tool_calls");
  });

  test("a turn that reports usage, ran no server tool, and names no count spends nothing", async () => {
    const { client, requests } = makeClient([
      scripted(...callsEcho("call_1")),
      scripted(...answer()),
    ]);
    expectFinal(await runToolLoop(shellParams(client)));
    expect(limits(requests)).toEqual([SERVER_TOOL_CALL_BUDGET, SERVER_TOOL_CALL_BUDGET]);
  });

  test.each<[string, StreamYield[]]>([
    ["no usage", [...callsEcho("call_1").slice(0, 1), final({ finishReason: "tool_calls" })]],
    [
      "usage whose details hold no count",
      callsEcho("call_1", { ...usage1(1), server_tool_use_details: {} }),
    ],
    ["usage without details although a run was seen", [...shellRun(0), ...callsEcho("call_1")]],
    [
      "usage without details although another server tool was seen",
      [serverToolSeen("openrouter:datetime"), ...callsEcho("call_1")],
    ],
  ])("a turn with %s spends all it was allowed", async (_label, chunks) => {
    const { client, requests } = makeClient([scripted(...chunks), scripted(...answer())]);
    expectFinal(await runToolLoop(shellParams(client)));
    expect(limits(requests)).toEqual([SERVER_TOOL_CALL_BUDGET, undefined]);
    expect(offers(requests)).toEqual([true, false]);
  });

  test("a turn resent after a failure no longer offers the shell", async () => {
    const reasoning = reasoningItem({
      type: "reasoning",
      id: "rs",
      summary: [],
      encrypted_content: "x",
    });
    const { client, requests } = makeClient([
      scripted(reasoning, ...callsEcho("call_1")),
      async function* () {
        yield heartbeat();
        throw new ModelNotServedError("no endpoint");
      },
      scripted(...answer()),
    ]);
    expectFinal(await runToolLoop(shellParams(client)));
    expect(offers(requests)).toEqual([true, true, false]);
  });

  const search = (engine: string) => ({ type: "openrouter:web_search", parameters: { engine } });
  const failing = (error: Error, ...before: StreamYield[]): TurnScript =>
    async function* () {
      yield { heartbeat: true, done: false };
      yield* before;
      throw error;
    };
  const OUTPUT: [string, StreamYield[]][] = [
    ["a finished shell run", shellRun(0)],
    ["a started shell run", [serverToolStarted(0)]],
    ["a web search", [serverToolSeen("openrouter:web_search")]],
    ["a datetime call", [serverToolSeen("openrouter:datetime")]],
    ["reasoning, or a failure that does not say what ran", [{ heartbeat: true, done: false }]],
    ["a reasoning item", [reasoningItem({ type: "reasoning", id: "rs", summary: [] })]],
  ];

  const refusing = (error: Error): TurnScript =>
    // biome-ignore lint/correctness/useYield: the request is refused before the stream begins
    async function* () {
      throw error;
    };

  test("a request refused before its stream leaves the budget as it was", async () => {
    const { client } = makeClient([refusing(new BadRequestError("rejected"))]);
    const result = await runToolLoop(shellParams(client));
    expect(result.status).toBe("error");
    expect(result.serverToolCallsLeft).toBe(SERVER_TOOL_CALL_BUDGET);
  });

  test.each<[string, Error, StreamYield[]]>([
    ...OUTPUT.map(([label, before]): [string, Error, StreamYield[]] => [
      `after ${label}`,
      new BadRequestError("rejected"),
      before,
    ]),
    ["before any output", new BadRequestError("rejected"), []],
    ["after text", new BadRequestError("rejected"), [content("par")]],
    ["for another reason", new Error("connection lost"), []],
  ])("a request that fails %s spends all it was allowed", async (_label, error, before) => {
    const { client } = makeClient([failing(error, ...before)]);
    const result = await runToolLoop(shellParams(client));
    expect(result.status).toBe("error");
    expect(result.serverToolCallsLeft).toBe(0);
  });

  test.each<[string, (error: Error) => TurnScript, boolean]>([
    ["in its stream may have changed the files of an earlier run", failing, true],
    ["before its stream leaves the earlier runs as they were", refusing, false],
  ])("a turn that fails %s", async (_label, script, aborted) => {
    const { client } = makeClient([
      scripted(...shellRun(0), ...callsEcho("call_1", usageWithCalls(1))),
      script(new ContextLengthExceededError("too long")),
      scripted(...answer()),
    ]);
    const result = await runToolLoop(shellParams(client));
    expectFinal(result);
    expect(result.shellRuns).toMatchObject({ aborted });
    expect(result.shellRuns?.items).toHaveLength(1);
  });

  // The turn whose request each kind of resend repeats, after the turns that lead to it.
  const RESENDS: [string, StreamYield[][], Error][] = [
    ["a context overflow", [callsEcho("call_1")], new ContextLengthExceededError("too long")],
    [
      'a rejected tool_choice "none"',
      [1, 2, 3, 4].map((turn) => callsEcho(`call_${turn}`)),
      new BadRequestError("tool_choice none is not supported"),
    ],
    [
      "a turn no endpoint can serve",
      [
        [
          reasoningItem({ type: "reasoning", id: "rs", summary: [], encrypted_content: "x" }),
          ...callsEcho("call_1"),
        ],
      ],
      new ModelNotServedError("no endpoint"),
    ],
  ];

  test.each(
    RESENDS.flatMap(([resend, turns, error]) =>
      OUTPUT.map(([label, before]) => ({ resend, turns, error, label, before })),
    ),
  )(
    "after $label, the resend for $resend offers no shell and no search",
    async ({ turns, error, before }) => {
      const { client, requests } = makeClient([
        ...turns.map((chunks) => scripted(...chunks)),
        failing(error, ...before),
        scripted(...answer()),
      ]);
      const datetime = { type: "openrouter:datetime" };
      expectFinal(
        await runToolLoop(
          shellParams(client, {
            serverTools: [datetime, search("perplexity"), { type: "openrouter:shell" }],
          }),
        ),
      );
      expect(requests).toHaveLength(turns.length + 2);
      expect(offers(requests)).toEqual([...turns.map(() => true), true, false]);
      expect(requests.at(-1)?.tools?.slice(1)).toEqual([datetime]);
      expect(requests.at(-1)).not.toHaveProperty("max_tool_calls");
    },
  );

  test.each<[string, number | undefined]>([
    ["a context overflow", SERVER_TOOL_CALL_BUDGET],
    ['a rejected tool_choice "none"', SERVER_TOOL_CALL_BUDGET],
    ["a turn no endpoint can serve", undefined],
  ])(
    "after a refusal before the stream, the resend for %s offers the shell with a limit of %p",
    async (resend, limit) => {
      const [, turns, error] = RESENDS.find(([label]) => label === resend) ?? [];
      if (!turns || !error) throw new Error(`no resend case named ${resend}`);
      const { client, requests } = makeClient([
        ...turns.map((chunks) => scripted(...chunks)),
        refusing(error),
        scripted(...answer()),
      ]);
      expectFinal(await runToolLoop(shellParams(client)));
      expect(offers(requests).at(-1)).toBe(limit !== undefined);
      expect(limits(requests).at(-1)).toBe(limit);
    },
  );

  test("a failed response is resent without the shell, also when it reports no output", async () => {
    const real = new OpenRouterClient("test-key");
    const originalFetch = globalThis.fetch;
    const failed = {
      type: "response.failed",
      response: {
        status: "failed",
        error_type: "context_length_exceeded",
        error: { code: "invalid_prompt", message: "too long" },
        output: [],
        usage: null,
      },
    };
    globalThis.fetch = mock(
      async () => new Response(`data: ${JSON.stringify(failed)}\n\n`),
    ) as unknown as typeof fetch;
    try {
      const { client, requests } = makeClient([
        scripted(...callsEcho("call_1")),
        (request, signal) => real.chatStream(request, signal) as ReturnType<TurnScript>,
        scripted(...answer()),
      ]);
      expectFinal(await runToolLoop(shellParams(client)));
      expect(offers(requests)).toEqual([true, true, false]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("the datetime tool stays, without a limit, once the budget is spent", async () => {
    const datetime = { type: "openrouter:datetime", parameters: { timezone: "Asia/Tokyo" } };
    const { client, requests } = makeClient([
      scripted(...callsEcho("call_1", usageWithCalls(8))),
      scripted(...callsEcho("call_2", usageWithCalls(1))),
      scripted(...answer()),
    ]);
    const result = await runToolLoop(
      shellParams(client, { serverTools: [datetime, { type: "openrouter:shell" }] }),
    );
    expectFinal(result);
    expect(limits(requests)).toEqual([SERVER_TOOL_CALL_BUDGET, undefined, undefined]);
    expect(offers(requests)).toEqual([true, false, false]);
    expect(requests.map((request) => request.tools?.at(1))).toEqual([datetime, datetime, datetime]);
    expect(result.serverToolCallsLeft).toBe(0);
  });

  test("page fetches spend the budget, leave the requests with it, and are not shown as progress", async () => {
    const updater = new RecordedUpdater();
    const { client, requests } = makeClient([
      scripted(webFetch("https://a.test/"), ...callsEcho("call_1", usageWithCalls(1))),
      scripted(webFetch("https://b.test/"), ...callsEcho("call_2", usageWithCalls(7))),
      scripted(...answer()),
    ]);
    const result = await runToolLoop(
      shellParams(client, {
        updater,
        serverTools: [{ type: "openrouter:web_fetch" }, { type: "openrouter:shell" }],
      }),
    );
    expectFinal(result);
    expect(limits(requests)).toEqual([8, 7, undefined]);
    expect(requests.map((request) => request.tools?.map(({ type }) => type))).toEqual([
      ["function", "openrouter:web_fetch", "openrouter:shell"],
      ["function", "openrouter:web_fetch", "openrouter:shell"],
      ["function"],
    ]);
    expect(result.webFetches?.map(({ host }) => host)).toEqual(["a.test", "b.test"]);
    expect(updater.events.filter((event) => event.includes("ServerToolBlock"))).toEqual([]);
  });

  test("another server tool's item alone does not count a failed turn as one of unknown cost", async () => {
    const { client } = makeClient([
      failing(new BadRequestError("rejected"), serverToolSeen("openrouter:datetime")),
    ]);
    expect((await runToolLoop(shellParams(client))).turnCount).toBe(0);
  });

  test("the caller cannot set the fields that would lift the limit", async () => {
    const { client, requests } = makeClient([scripted(...answer())]);
    const requestFields = {
      max_tool_calls: 30,
      stop_server_tools_when: [],
    } as ToolLoopRequestFields;
    expectFinal(await runToolLoop(shellParams(client, { requestFields })));
    expect(limits(requests)).toEqual([SERVER_TOOL_CALL_BUDGET]);
    expect(requests[0]).not.toHaveProperty("stop_server_tools_when");
  });

  test.each<[string, string, Record<string, number>, number | undefined]>([
    ["a provider's searches, reported alone", "native", { web_search_requests: 3 }, 5],
    [
      "a provider's searches beside other calls",
      "auto",
      { tool_calls_requested: 2, web_search_requests: 3 },
      3,
    ],
    [
      "searches OpenRouter ran, which are in both counts",
      "perplexity",
      { tool_calls_requested: 3, web_search_requests: 3 },
      5,
    ],
    ["more searches than are left", "native", { web_search_requests: 9 }, undefined],
    ["no search count to go by", "native", {}, undefined],
    [
      "calls that ran without a count of those requested",
      "native",
      { tool_calls_executed: 7, web_search_requests: 1 },
      undefined,
    ],
    ["other calls when no search was seen", "native", { tool_calls_requested: 2 }, 6],
  ])("counts %s", async (_label, engine, details, left) => {
    const { client, requests } = makeClient([
      scripted(...callsEcho("call_1", { ...usage1(1), server_tool_use_details: details })),
      scripted(...answer()),
    ]);
    expectFinal(
      await runToolLoop(
        shellParams(client, { serverTools: [search(engine), { type: "openrouter:shell" }] }),
      ),
    );
    expect(limits(requests)).toEqual([SERVER_TOOL_CALL_BUDGET, left]);
  });

  test.each<[string, string, StreamYield[], Partial<StreamFinalResult>]>([
    ["native", "its item", [serverToolSeen("web_search_call")], {}],
    ["auto", "its item", [serverToolSeen("openrouter:web_search")], {}],
    ["native", "its citations", [], { webSearch: { calls: [], results: [{ url: "https://a" }] } }],
  ])(
    "a search of the %s engine known from %s spends all when only other calls are counted",
    async (engine, _label, seen, extra) => {
      const usage = usageWithCalls(2);
      const { client, requests } = makeClient([
        scripted(
          ...seen,
          ...callsEcho("call_1").slice(0, 1),
          final({ finishReason: "tool_calls", usage, ...extra }),
        ),
        scripted(...answer()),
      ]);
      expectFinal(
        await runToolLoop(
          shellParams(client, { serverTools: [search(engine), { type: "openrouter:shell" }] }),
        ),
      );
      expect(limits(requests)).toEqual([SERVER_TOOL_CALL_BUDGET, undefined]);
    },
  );

  test.each([
    ["shell run", shellRun(0)],
    ["page fetch", [webFetch("https://a.test/")]],
    ["datetime call", [serverToolSeen("openrouter:datetime")]],
  ])("a native search count says nothing about a %s that goes uncounted", async (_name, run) => {
    const usage = { ...usage1(1), server_tool_use_details: { web_search_requests: 1 } };
    const { client, requests } = makeClient([
      scripted(...run, ...callsEcho("call_1", usage)),
      scripted(...answer()),
    ]);
    expectFinal(
      await runToolLoop(
        shellParams(client, { serverTools: [search("native"), { type: "openrouter:shell" }] }),
      ),
    );
    expect(limits(requests)).toEqual([SERVER_TOOL_CALL_BUDGET, undefined]);
  });

  test("starts from what the caller gives and reports what is left", async () => {
    const { client, requests } = makeClient([
      scripted(...callsEcho("call_1", usageWithCalls(1))),
      scripted(...answer(usageWithCalls(1))),
    ]);
    const result = await runToolLoop(shellParams(client, { serverToolCallBudget: 3 }));
    expect(limits(requests)).toEqual([3, 2]);
    expect(result.serverToolCallsLeft).toBe(1);
  });

  test("without a budget every request keeps its server tools and carries no limit, also after a failure", async () => {
    const { client, requests } = makeClient([
      scripted(
        reasoningItem({ type: "reasoning", id: "rs", summary: [], encrypted_content: "x" }),
        ...callsEcho("call_1", { ...usage1(1), server_tool_use_details: {} }),
      ),
      async function* () {
        yield heartbeat();
        throw new ModelNotServedError("no endpoint");
      },
      scripted(...callsEcho("call_2")),
      async function* () {
        yield heartbeat();
        throw new ContextLengthExceededError("too long");
      },
      async function* () {
        yield heartbeat();
        throw new BadRequestError("tool_choice none is not supported");
      },
      scripted(...answer()),
    ]);
    const datetime = { type: "openrouter:datetime", parameters: { timezone: "Asia/Tokyo" } };
    expectFinal(
      await runToolLoop(
        shellParams(client, {
          serverTools: [datetime],
          shellContainerId: undefined,
          serverToolCallBudget: undefined,
        }),
      ),
    );
    expect(requests).toHaveLength(6);
    for (const request of requests) {
      expect(Object.keys(request).sort()).toEqual(["messages", "model", "tool_choice", "tools"]);
      expect(request.tools).toHaveLength(2);
      expect(request.tools?.at(-1)).toEqual(datetime);
    }
    expect(requests.map((request) => request.tool_choice)).toEqual([
      "auto",
      "auto",
      "auto",
      "auto",
      "none",
      "auto",
    ]);
  });

  test("a request without server tools carries no limit", async () => {
    const { client, requests } = makeClient([scripted(...answer())]);
    expectFinal(await runToolLoop(shellParams(client, { serverTools: [] })));
    expect(requests[0]).not.toHaveProperty("max_tool_calls");
  });
});

describe("runToolLoop: shell items", () => {
  test("resends a run between the turn's reasoning and its function calls, and keeps it out of the history", async () => {
    const { client, requests } = makeClient([
      scripted(
        ...shellRun(0),
        reasoningItem(SERVER_TOOL_REASONING_ITEM),
        ...callsEcho("call_1", usageWithCalls(1)),
      ),
      scripted(...answer()),
    ]);
    const result = await runToolLoop(shellParams(client));

    expectFinal(result);
    const { arguments: _arguments, action, ...known } = capturedShellItem();
    const item = { ...known, action: { commands: (action as { commands: string[] }).commands } };
    expect(requests[1]?.messages.slice(1)).toMatchObject([
      { role: "assistant", reasoningItems: [SERVER_TOOL_REASONING_ITEM] },
      { role: "server_tool_item", item },
      { role: "assistant", tool_calls: [{ id: "call_1" }] },
      { role: "tool", tool_call_id: "call_1" },
    ]);
    expect(sentShellItems(requests[1])).toEqual([item]);
    expect(result.history.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(result.shellRuns).toEqual({
      containerId: SHELL_CONTAINER_ID,
      items: [item as never],
      unreadableCount: 0,
      omittedCount: 0,
      aborted: false,
    });
  });

  test("keeps every earlier turn's run in later requests", async () => {
    const { client, requests } = makeClient([
      scripted(
        ...shellRun(0, capturedShellItem({ call_id: "a" })),
        ...callsEcho("1", usageWithCalls(1)),
      ),
      scripted(
        ...shellRun(0, capturedShellItem({ call_id: "b" })),
        ...callsEcho("2", usageWithCalls(1)),
      ),
      scripted(...answer()),
    ]);
    expectFinal(await runToolLoop(shellParams(client)));
    expect(requests.map((request) => sentShellItems(request).map((item) => item.call_id))).toEqual([
      [],
      ["a"],
      ["a", "b"],
    ]);
  });

  test("neither resends nor keeps an item that names another container, and still answers", async () => {
    const updater = new RecordedUpdater();
    const { client, requests } = makeClient([
      scripted(
        ...shellRun(0, capturedShellItem({ container_id: "run_1399999999999999999_00000000" })),
        ...callsEcho("call_1", usageWithCalls(1)),
      ),
      scripted(...answer()),
    ]);
    const result = await runToolLoop(shellParams(client, { updater }));
    expectFinal(result);
    expect(result.shellRuns).toMatchObject({ items: [], unreadableCount: 1 });
    expect(sentShellItems(requests[1])).toEqual([]);
    expect(updater.events).toContain(
      `endServerToolBlock:1:0:openrouter:shell:${JSON.stringify({ kind: "unreadable" })}`,
    );
  });

  test("keeps and resends a run the sandbox failed before executing", async () => {
    const updater = new RecordedUpdater();
    const { client, requests } = makeClient([
      scripted(...shellRun(0, failedShellItem()), ...callsEcho("call_1", usageWithCalls(1))),
      scripted(...answer()),
    ]);
    const result = await runToolLoop(shellParams(client, { updater }));
    expect(result.shellRuns?.items).toHaveLength(1);
    expect(sentShellItems(requests[1])).toMatchObject([{ error: "Container limit reached" }]);
    expect(updater.events).toContain(
      `endServerToolBlock:1:0:openrouter:shell:${JSON.stringify({ kind: "sandbox-failed" })}`,
    );
  });

  test("keeps at most 16 items and counts the rest", async () => {
    const { client } = makeClient([
      scripted(
        ...Array.from({ length: MAX_SHELL_ITEMS + 2 }, (_, index) => shellRun(index)).flat(),
        ...answer(),
      ),
    ]);
    const result = await runToolLoop(shellParams(client));
    expect(result.shellRuns?.items).toHaveLength(MAX_SHELL_ITEMS);
    expect(result.shellRuns?.omittedCount).toBe(2);
  });

  test("keeps at most 1 MiB of items, across turns", async () => {
    const big = shellItemWithOutput("x".repeat(MAX_SHELL_ITEMS_BYTES * 0.6));
    const { client } = makeClient([
      scripted(...shellRun(0, big), ...callsEcho("call_1", usageWithCalls(1))),
      scripted(...shellRun(0, big), ...shellRun(1), ...answer()),
    ]);
    const result = await runToolLoop(shellParams(client));
    expectFinal(result);
    expect(result.shellRuns?.items).toHaveLength(2);
    expect(result.shellRuns?.omittedCount).toBe(1);
  });

  test("resends at most 64 KB of items", async () => {
    const { client, requests } = makeClient([
      scripted(
        ...[0, 1, 2].flatMap((index) => shellRun(index, shellItemWithOutput("あ".repeat(10_000)))),
        ...callsEcho("call_1", usageWithCalls(3)),
      ),
      scripted(...answer()),
    ]);
    const result = await runToolLoop(shellParams(client));
    const sent = sentShellItems(requests[1]);
    expect(sent).toHaveLength(3);
    const bytes = sent.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0);
    expect(bytes).toBeLessThanOrEqual(64 * 1024);
    const [kept] = result.shellRuns?.items ?? [];
    expect(kept && "output" in kept && kept.output[0]?.stdout).toHaveLength(10_000);
  });

  test("a long output does not fail the turn for its size", async () => {
    const { client } = makeClient([
      scripted(
        ...shellRun(0, shellItemWithOutput("x".repeat(MAX_TURN_ACCUM_BYTES + 1))),
        ...answer(),
      ),
    ]);
    expectFinal(await runToolLoop(shellParams(client)));
  });

  test("resends only the commands and outcomes after a context overflow", async () => {
    const { client, requests } = makeClient([
      scripted(...shellRun(0), ...callsEcho("call_1", usageWithCalls(1))),
      async function* () {
        yield heartbeat();
        throw new ContextLengthExceededError("too long");
      },
      scripted(...answer()),
    ]);
    expectFinal(await runToolLoop(shellParams(client)));
    expect(sentShellItems(requests[1])).toMatchObject([{ output: [{ stdout: "40672999" }] }]);
    expect(sentShellItems(requests[2])).toMatchObject([
      { output: [{ stdout: "[8 characters omitted]", outcome: { exit_code: 0 } }] },
    ]);
  });

  test.each([
    ["an executed item", capturedShellItem({ status: "leaked command" })],
    ["a failed item", failedShellItem({ status: "leaked command" })],
  ])("logs a fixed word for an unknown status of %s, and drops the item", async (_label, item) => {
    const info = spyOn(logger, "info").mockImplementation(() => {});
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const { client } = makeClient([scripted(...shellRun(0, item), ...answer(usageWithCalls(1)))]);
      const result = await runToolLoop(shellParams(client));
      expectFinal(result);
      expect(result.shellRuns).toMatchObject({ items: [], unreadableCount: 1 });
      const logged = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
      expect(logged).toContain('"status":"unrecognized"');
      expect(logged).not.toContain("leaked");
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  test("logs counts and exit codes but neither the commands nor their output", async () => {
    const info = spyOn(logger, "info").mockImplementation(() => {});
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const { client } = makeClient([
        scripted(
          ...shellRun(0),
          ...shellRun(1, capturedShellItem({ container_id: "other" })),
          ...answer({ ...usageWithCalls(2), cost_details: { server_tool_cost: 0.003 } }),
        ),
      ]);
      expectFinal(await runToolLoop(shellParams(client)));
      const logged = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
      expect(logged).toContain('"exitCodes":[0]');
      expect(logged).toContain('"outputBytes":8');
      expect(logged).toContain('"serverToolCost":0.003');
      expect(logged).not.toContain("40672999");
      expect(logged).not.toContain("secret.txt");
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// 2-turn normal tool-call flow
// ---------------------------------------------------------------------------

describe("runToolLoop: 2-turn tool call", () => {
  test("summary_text だけの reasoning item を最終結果の表示テキストに使う", async () => {
    const item: ResponsesReasoningItem = {
      type: "reasoning",
      id: "rs-summary",
      summary: [{ type: "summary_text", text: "要約" }],
      encrypted_content: "opaque",
    };
    const { client } = makeClient([
      scripted(
        reasoningItem(item),
        content("answer"),
        final({ fullText: "answer", finishReason: "stop" }),
      ),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client }));

    expectFinal(result);
    expect(result.reasoningText).toBe("要約");
  });

  test("summary が空なら reasoning_text content を表示する", async () => {
    const { client } = makeClient([
      scripted(
        reasoningItem({
          type: "reasoning",
          id: "rs-content",
          summary: [],
          content: [{ type: "reasoning_text", text: "本文" }],
        }),
        content("answer"),
        final({ fullText: "answer", finishReason: "stop" }),
      ),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client }));

    expectFinal(result);
    expect(result.reasoningText).toBe("本文");
  });

  test("暗号化推論だけなら display text を返さず、推論 item が無い場合も省略する", async () => {
    const { client } = makeClient([
      scripted(
        reasoningItem({
          type: "reasoning",
          id: "rs-encrypted",
          summary: [],
          encrypted_content: "opaque",
        }),
        content("answer"),
        final({ fullText: "answer", finishReason: "stop", usage: usage1(2) }),
      ),
      scripted(
        content("plain"),
        final({ fullText: "plain", finishReason: "stop", usage: usage1(3) }),
      ),
    ]);

    const encryptedOnly = await runToolLoop(baseParams({ llmClient: client }));
    const withoutReasoning = await runToolLoop(baseParams({ llmClient: client }));

    expectFinal(encryptedOnly);
    expect("reasoningText" in encryptedOnly).toBe(false);
    expect(encryptedOnly.usage?.completion_tokens).toBe(4);
    expectFinal(withoutReasoning);
    expect("reasoningText" in withoutReasoning).toBe(false);
    expect(withoutReasoning.usage?.completion_tokens).toBe(6);
  });

  test("names what a tool used after the reasoning of its turn, and only beside reasoning", async () => {
    const run = async (thought: boolean): Promise<string | undefined> => {
      const reasoning = (id: string, text: string): ResponsesReasoningItem => ({
        type: "reasoning",
        id,
        summary: thought ? [{ type: "summary_text", text }] : [],
        encrypted_content: "encrypted",
      });
      const registry = new ToolRegistry();
      registry.register({
        ...makeEchoTool(),
        handler: async () => ({ llmResult: "found", used: "`docs/search`" }),
      });
      const { client } = makeClient([
        scripted(
          reasoningItem(reasoning("rs-1", "調べる")),
          toolCall({ index: 0, id: "call_1", name: "echo_tool", argumentsDelta: "{}" }),
          toolCall({ index: 1, id: "call_2", name: "echo_tool", argumentsDelta: "{}" }),
          final({ fullText: "", finishReason: "tool_calls" }),
        ),
        scripted(
          reasoningItem(reasoning("rs-2", "答える")),
          content("done"),
          final({ fullText: "done", finishReason: "stop" }),
        ),
      ]);
      const result = await runToolLoop(baseParams({ llmClient: client, registry }));
      expectFinal(result);
      return result.reasoningText;
    };
    expect(await run(true)).toBe(
      "## ターン 1\n\n調べる\n\n**使ったツール:** `docs/search`, `docs/search`\n\n## ターン 2\n\n答える",
    );
    expect(await run(false)).toBeUndefined();
  });

  test("複数ターンの reasoning に見出しを付け、tool turn の item を次の request history に保持する", async () => {
    const first: ResponsesReasoningItem = {
      type: "reasoning",
      id: "rs-1",
      summary: [{ type: "summary_text", text: "1ターン目" }],
      encrypted_content: "encrypted-1",
      signature: "signature-1",
    };
    const second: ResponsesReasoningItem = {
      type: "reasoning",
      id: "rs-2",
      summary: [{ type: "summary_text", text: "2ターン目" }],
      format: { future: true },
    };
    const registry = new ToolRegistry();
    registry.register(makeEchoTool());
    const { client, requests } = makeClient([
      scripted(
        reasoningItem(first),
        toolCall({ index: 0, id: "call_1", name: "echo_tool", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(
        reasoningItem(second),
        content("done"),
        final({ fullText: "done", finishReason: "stop" }),
      ),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client, registry }));

    expectFinal(result);
    expect(result.reasoningText).toBe("## ターン 1\n\n1ターン目\n\n## ターン 2\n\n2ターン目");
    const assistant = requests[1]?.messages.find((message) => message.role === "assistant");
    expect(assistant?.role).toBe("assistant");
    if (assistant?.role !== "assistant") throw new Error("tool turn assistant message is missing");
    expect(assistant.reasoningItems).toEqual([first]);
    expect(
      result.history.some((message) => message.role === "assistant" && message.reasoningItems),
    ).toBe(true);
  });

  test("turn1 tool_calls (split id/name/arguments) -> dispatch -> turn2 stop", async () => {
    const registry = new ToolRegistry();
    const receivedArgs: unknown[] = [];
    registry.register(
      makeEchoTool({
        name: "get_weather",
        handler: async (args) => {
          receivedArgs.push(args);
          return { llmResult: `sunny:${JSON.stringify(args)}` };
        },
      }),
    );

    const { client, requests } = makeClient([
      scripted(
        content("Let me check."),
        toolCall({ index: 0, id: "call_abc" }),
        toolCall({ index: 0, name: "get_weather" }),
        toolCall({ index: 0, argumentsDelta: '{"city":' }),
        toolCall({ index: 0, argumentsDelta: '"Tokyo"}' }),
        final({ fullText: "Let me check.", finishReason: "tool_calls", usage: usage1(1) }),
      ),
      scripted(
        content("It's sunny in Tokyo."),
        final({ fullText: "It's sunny in Tokyo.", finishReason: "stop", usage: usage1(2) }),
      ),
    ]);

    const updater = new RecordedUpdater();
    const initialMessages: ChatMessage[] = [{ role: "user", content: "weather?" }];
    const result = await runToolLoop(
      baseParams({ llmClient: client, registry, updater, messages: initialMessages }),
    );

    expectFinal(result);
    expect(result.text).toBe("It's sunny in Tokyo.");
    expect(receivedArgs).toEqual([{ city: "Tokyo" }]);

    expect(result.history).toHaveLength(4);
    expect(result.history[0]).toEqual({ role: "user", content: "weather?" });
    expect(result.history[1]).toEqual({
      role: "assistant",
      content: "Let me check.",
      tool_calls: [
        {
          id: "call_abc",
          type: "function",
          function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
        },
      ],
    });
    expect(result.history[2]).toEqual({
      role: "tool",
      tool_call_id: "call_abc",
      content: 'sunny:{"city":"Tokyo"}',
    });
    expect(result.history[3]).toEqual({ role: "assistant", content: "It's sunny in Tokyo." });

    // Aggregated usage across both turns.
    expect(result.usage).toEqual({ prompt_tokens: 3, completion_tokens: 6, total_tokens: 9 });

    // Caller's array untouched.
    expect(initialMessages).toEqual([{ role: "user", content: "weather?" }]);
    // Each request carries a snapshot, not a shared mutated reference.
    expect(requests[0]?.messages).toHaveLength(1);
    expect(requests[1]?.messages).toHaveLength(3);

    expect(updater.beginCount).toBe(2);
    expect(updater.commitCount).toBe(2);
    expect(updater.abortCount).toBe(0);
    expect(updater.commits).toEqual(["tool_calls", "final"]);
    expect(updater.events).toContain("beginToolBlock:get_weather");
    expect(updater.events).toContain("endToolBlock:get_weather");
  });

  test(
    "turn 1 の dispatch 中に tool.parameters を変異させても、frozen tools は turn 1/turn 2 で" +
      "同一内容（変異前の内容）のまま再送される",
    async () => {
      const registry = new ToolRegistry();
      const mutableParams: Record<string, unknown> = {
        type: "object",
        properties: { city: { type: "string" } },
      };
      registry.register(
        makeEchoTool({
          name: "get_weather",
          parameters: mutableParams,
          handler: async () => {
            // turn 1 の dispatch 中（frozen tools 構築後）に、登録済みツールの
            // スキーマオブジェクトを直接変異させる。frozen tools が参照のまま
            // このオブジェクトを保持していれば、turn 2 の request にこの変異が
            // 漏れてしまう。
            (mutableParams.properties as Record<string, unknown>).city = { type: "mutated" };
            return { llmResult: "sunny" };
          },
        }),
      );

      const { client, requests } = makeClient([
        scripted(
          toolCall({
            index: 0,
            id: "call_1",
            name: "get_weather",
            argumentsDelta: '{"city":"Tokyo"}',
          }),
          final({ fullText: "", finishReason: "tool_calls" }),
        ),
        scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
      ]);

      const result = await runToolLoop(baseParams({ llmClient: client, registry }));
      expectFinal(result);

      const expectedTools = [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Echoes arguments back as JSON.",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        },
      ];
      expect(requests[0]?.tools).toEqual(expectedTools);
      expect(requests[1]?.tools).toEqual(expectedTools);
      // 凍結された同一の tools 配列オブジェクトがそのまま再送されている
      // （毎ターン同一の凍結 tools を再送する、という規約）。
      expect(requests[0]?.tools).toBe(requests[1]?.tools);
    },
  );
});

// ---------------------------------------------------------------------------
// tool_choice across turns / MAX_TURNS
// ---------------------------------------------------------------------------

describe("runToolLoop: tool_choice across turns / MAX_TURNS", () => {
  test("final-turn tool_calls with no fragments is answered when text is present", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "loopy", handler: async () => ({ llmResult: "ok" }) }));

    const toolTurn = (n: number): TurnScript =>
      scripted(
        toolCall({ index: 0, id: `call_${n}`, name: "loopy", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      );

    const { client } = makeClient([
      toolTurn(1),
      toolTurn(2),
      toolTurn(3),
      toolTurn(4),
      // 断片のない tool_calls は正規化ならエラーだが、最終ターンでは実行しないので本文を返す。
      scripted(
        content("ドリアンです"),
        final({ fullText: "ドリアンです", finishReason: "tool_calls" }),
      ),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client, registry }));

    expectFinal(result);
    expect(result.text).toBe("ドリアンです");
  });

  test("final-turn tool_calls with text is answered with that text", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "loopy", handler: async () => ({ llmResult: "ok" }) }));

    const toolTurn = (n: number): TurnScript =>
      scripted(
        toolCall({ index: 0, id: `call_${n}`, name: "loopy", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      );

    const { client } = makeClient([
      toolTurn(1),
      toolTurn(2),
      toolTurn(3),
      toolTurn(4),
      // 最終ターン: tool_choice:"none" に従わず tool を呼びつつ、本文も書いたケース。
      scripted(
        content("ドリアンです"),
        toolCall({ index: 0, id: "call_5", name: "loopy", argumentsDelta: "{}" }),
        final({ fullText: "ドリアンです", finishReason: "tool_calls" }),
      ),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client, registry }));

    expectFinal(result);
    expect(result.text).toBe("ドリアンです");
    expect(result.finishReason).toBe("stop");
  });

  test('turn 1 uses "auto", final turn uses "none"; tool_calls on the final turn is a protocol error', async () => {
    const registry = new ToolRegistry();
    let handlerCalls = 0;
    registry.register(
      makeEchoTool({
        name: "loopy",
        handler: async () => {
          handlerCalls++;
          return { llmResult: "ok" };
        },
      }),
    );

    const toolTurn = (n: number): TurnScript =>
      scripted(
        toolCall({ index: 0, id: `call_${n}`, name: "loopy", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      );

    const { client, requests, callCount } = makeClient([
      toolTurn(1),
      toolTurn(2),
      toolTurn(3),
      toolTurn(4),
      toolTurn(5), // MAX_TURNS-th request: tool_choice "none", but model returns tool_calls anyway
    ]);

    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, registry, updater }));

    expect(callCount()).toBe(MAX_TURNS);
    for (let i = 0; i < MAX_TURNS - 1; i++) {
      expect(requests[i]?.tool_choice).toBe("auto");
    }
    expect(requests[MAX_TURNS - 1]?.tool_choice).toBe("none");
    expect(requests[MAX_TURNS - 1]?.tools).toBeDefined();

    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect(handlerCalls).toBe(MAX_TURNS - 1); // dispatched for turns 1..4, not turn 5

    // Turn 5's assistant tool_calls message must not be committed to history.
    expect(updater.beginCount).toBe(MAX_TURNS);
    expect(updater.commitCount + updater.abortCount).toBe(MAX_TURNS);
    expect(updater.abortCount).toBe(1);
    expect(updater.commits).toEqual(["tool_calls", "tool_calls", "tool_calls", "tool_calls"]);
  });
});

describe("runToolLoop: a turn no endpoint can serve", () => {
  const reasoning: ResponsesReasoningItem = {
    type: "reasoning",
    id: "rs-1",
    summary: [{ type: "summary_text", text: "添付を開く" }],
    encrypted_content: "opaque",
  };
  const readableReasoning: ResponsesReasoningItem = {
    type: "reasoning",
    id: "rs-2",
    summary: [],
    content: [{ type: "reasoning_text", text: "添付を開く" }],
  };
  const notServed = (...before: StreamYield[]): TurnScript =>
    async function* () {
      yield* before;
      throw new ModelNotServedError("No endpoints found that support file input");
    };
  const toolTurn = (n: number, item?: ResponsesReasoningItem): TurnScript =>
    scripted(
      ...(item ? [reasoningItem(item)] : []),
      toolCall({ index: 0, id: `call_${n}`, name: "echo_tool", argumentsDelta: "{}" }),
      final({ fullText: "", finishReason: "tool_calls" }),
    );
  const answer = scripted(
    content("KIWI"),
    final({ fullText: "KIWI", finishReason: "stop", provider: "Meta" }),
  );
  const run = async (
    scripts: TurnScript[],
  ): Promise<{
    result: ToolLoopResult;
    requests: ChatCompletionRequest[];
    updater: RecordedUpdater;
    handlerCalls: number;
  }> => {
    let handlerCalls = 0;
    const registry = new ToolRegistry();
    registry.register(
      makeEchoTool({
        handler: async () => {
          handlerCalls++;
          return { llmResult: "ok" };
        },
      }),
    );
    const { client, requests } = makeClient(scripts);
    const updater = new RecordedUpdater();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await runToolLoop(baseParams({ llmClient: client, registry, updater }));
      return { result, requests, updater, handlerCalls };
    } finally {
      warn.mockRestore();
    }
  };
  const reasoningCounts = (requests: ChatCompletionRequest[]): number[] =>
    requests.map(
      (request) =>
        request.messages.filter((message) => message.role === "assistant" && message.reasoningItems)
          .length,
    );

  test("is resent once without the reasoning items, and no tool runs again", async () => {
    const { result, requests, updater, handlerCalls } = await run([
      toolTurn(1, reasoning),
      toolTurn(2, reasoning),
      notServed(),
      answer,
    ]);

    expectFinal(result);
    expect(result.text).toBe("KIWI");
    expect(result.provider).toBe("Meta");
    expect(result.reasoningText).toContain("添付を開く");
    expect(handlerCalls).toBe(2);
    expect(reasoningCounts(requests)).toEqual([0, 1, 2, 0]);
    expect(requests[3]?.tool_choice).toBe("auto");
    const turn = (id: string): ChatMessage[] => [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id, type: "function", function: { name: "echo_tool", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: id, content: "ok" },
    ];
    expect(requests[3]?.messages).toEqual([
      { role: "user", content: "hi" },
      ...turn("call_1"),
      ...turn("call_2"),
    ]);
    expect(updater.commits).toEqual(["tool_calls", "tool_calls", "final"]);
    expect(updater.abortCount).toBe(1);
  });

  test("the resend does not use up one of MAX_TURNS", async () => {
    const { result, requests } = await run([
      toolTurn(1, reasoning),
      notServed(),
      toolTurn(2),
      toolTurn(3),
      toolTurn(4),
      answer,
    ]);

    expectFinal(result);
    expect(requests.map((request) => request.tool_choice)).toEqual([
      "auto",
      "auto",
      "auto",
      "auto",
      "auto",
      "none",
    ]);
  });

  test("the last of MAX_TURNS is resent too, still as a final turn", async () => {
    const { result, requests } = await run([
      toolTurn(1, reasoning),
      toolTurn(2),
      toolTurn(3),
      toolTurn(4),
      notServed(),
      answer,
    ]);

    expectFinal(result);
    expect(requests.slice(-2).map((request) => request.tool_choice)).toEqual(["none", "none"]);
    expect(reasoningCounts(requests).slice(-2)).toEqual([1, 0]);
  });

  test.each([
    ["the resend is refused too", [toolTurn(1, reasoning), notServed(), notServed()], 3],
    [
      "a turn after the resend is refused",
      [toolTurn(1, reasoning), notServed(), toolTurn(2, reasoning), notServed()],
      4,
    ],
    ["no reasoning item was sent", [toolTurn(1), notServed()], 2],
    ["the reasoning sent is not encrypted", [toolTurn(1, readableReasoning), notServed()], 2],
    ["the refusal comes after text", [toolTurn(1, reasoning), notServed(content("途中"))], 2],
  ])("ends with the refusal when %s", async (_name, scripts, requestCount) => {
    const { result, requests, updater } = await run(scripts);

    expectError(result);
    expect(result.error).toBeInstanceOf(ModelNotServedError);
    expect(requests).toHaveLength(requestCount);
    expect(updater.commitCount + updater.abortCount).toBe(updater.beginCount);
  });
});

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

describe("runToolLoop: normalization", () => {
  test("call with missing function.name is dropped (warned); the other call still dispatches", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const registry = new ToolRegistry();
      registry.register(makeEchoTool({ name: "valid_tool" }));

      const { client } = makeClient([
        scripted(
          toolCall({ index: 0, id: "call_valid", name: "valid_tool", argumentsDelta: "{}" }),
          toolCall({ index: 1, id: "call_noname", argumentsDelta: "{}" }), // no name ever set
          final({ fullText: "", finishReason: "tool_calls" }),
        ),
        scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
      ]);

      const result = await runToolLoop(baseParams({ llmClient: client, registry }));
      expectFinal(result);

      const toolMessages = result.history.filter((m) => m.role === "tool");
      expect(toolMessages).toHaveLength(1);
      expect(toolMessages[0]?.tool_call_id).toBe("call_valid");
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("all calls dropped for missing name -> ToolProtocolError, no dispatch, no history push", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const registry = new ToolRegistry();
      let handlerCalls = 0;
      registry.register(
        makeEchoTool({
          handler: async () => {
            handlerCalls++;
            return { llmResult: "ok" };
          },
        }),
      );

      const { client } = makeClient([
        scripted(
          toolCall({ index: 0, id: "call_1", argumentsDelta: "{}" }), // no name
          final({ fullText: "", finishReason: "tool_calls" }),
        ),
      ]);

      const updater = new RecordedUpdater();
      const result = await runToolLoop(baseParams({ llmClient: client, registry, updater }));

      expectError(result);
      expect(result.error).toBeInstanceOf(ToolProtocolError);
      expect(handlerCalls).toBe(0);
      expect(result.history).toEqual([{ role: "user", content: "hi" }]);
      expect(updater.commitCount).toBe(0);
      expect(updater.abortCount).toBe(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("missing id gets a synthetic id shared by the assistant tool_calls entry and the tool result", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "no_id_tool" }));

    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, name: "no_id_tool", argumentsDelta: "{}" }), // no id ever set
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);

    const assistantMsg = result.history[1];
    expect(assistantMsg?.role).toBe("assistant");
    const toolCalls =
      assistantMsg && "tool_calls" in assistantMsg ? assistantMsg.tool_calls : undefined;
    const generatedId = toolCalls?.[0]?.id;
    expect(generatedId).toMatch(/^synthetic-[0-9a-f-]{36}$/);

    const toolMsg = result.history[2];
    expect(toolMsg?.role).toBe("tool");
    expect(toolMsg && "tool_call_id" in toolMsg ? toolMsg.tool_call_id : undefined).toBe(
      generatedId,
    );
  });

  test("duplicate id: first call keeps it, the later one gets a new synthetic id in both assistant and result", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "dup_a" }));
    registry.register(makeEchoTool({ name: "dup_b" }));

    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "dup", name: "dup_a", argumentsDelta: "{}" }),
        toolCall({ index: 1, id: "dup", name: "dup_b", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);

    const assistantMsg = result.history[1];
    const toolCalls =
      assistantMsg && "tool_calls" in assistantMsg ? assistantMsg.tool_calls : undefined;
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls?.[0]?.id).toBe("dup");
    const replacedId = toolCalls?.[1]?.id;
    expect(replacedId).toMatch(/^synthetic-[0-9a-f-]{36}$/);
    expect(replacedId).not.toBe("dup");

    const toolMsgs = result.history.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(2);
    expect(
      toolMsgs[0] && "tool_call_id" in toolMsgs[0] ? toolMsgs[0].tool_call_id : undefined,
    ).toBe("dup");
    expect(
      toolMsgs[1] && "tool_call_id" in toolMsgs[1] ? toolMsgs[1].tool_call_id : undefined,
    ).toBe(replacedId);
  });

  test("tool calls are normalized/dispatched in ascending index order regardless of arrival order", async () => {
    const registry = new ToolRegistry();
    const order: string[] = [];
    registry.register(
      makeEchoTool({
        name: "ordered",
        handler: async (args) => {
          order.push((args as { tag: string }).tag);
          return { llmResult: "ok" };
        },
      }),
    );

    const { client } = makeClient([
      scripted(
        // index 1 arrives before index 0.
        toolCall({ index: 1, id: "call_1", name: "ordered", argumentsDelta: '{"tag":"second"}' }),
        toolCall({ index: 0, id: "call_0", name: "ordered", argumentsDelta: '{"tag":"first"}' }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);
    expect(order).toEqual(["first", "second"]);

    const assistantMsg = result.history[1];
    const toolCalls =
      assistantMsg && "tool_calls" in assistantMsg ? assistantMsg.tool_calls : undefined;
    expect(toolCalls?.map((c) => c.id)).toEqual(["call_0", "call_1"]);
  });

  test(`more than MAX_TOOL_CALLS_PER_TURN (${MAX_TOOL_CALLS_PER_TURN}) calls: overflow gets an error result without invoking the handler`, async () => {
    const registry = new ToolRegistry();
    const invoked: string[] = [];
    const total = MAX_TOOL_CALLS_PER_TURN + 2;
    for (let i = 0; i < total; i++) {
      registry.register(
        makeEchoTool({
          name: `tool_${i}`,
          handler: async () => {
            invoked.push(`tool_${i}`);
            return { llmResult: "ok" };
          },
        }),
      );
    }

    const deltas = Array.from({ length: total }, (_, i) =>
      toolCall({ index: i, id: `call_${i}`, name: `tool_${i}`, argumentsDelta: "{}" }),
    );
    const { client } = makeClient([
      scripted(...deltas, final({ fullText: "", finishReason: "tool_calls" })),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);

    expect(invoked).toHaveLength(MAX_TOOL_CALLS_PER_TURN);
    expect(invoked).toEqual(Array.from({ length: MAX_TOOL_CALLS_PER_TURN }, (_, i) => `tool_${i}`));

    const toolMsgs = result.history.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(total);
    const overflowMsgs = toolMsgs.slice(MAX_TOOL_CALLS_PER_TURN);
    for (const msg of overflowMsgs) {
      expect(
        "content" in msg && typeof msg.content === "string" && msg.content.toLowerCase(),
      ).toContain("too many tool calls");
    }
  });

  test(`accumulating more than MAX_DISTINCT_TOOL_CALLS_HARD_CAP (${MAX_DISTINCT_TOOL_CALLS_HARD_CAP}) distinct calls fails the turn`, async () => {
    const registry = new ToolRegistry();
    let handlerCalls = 0;
    registry.register(
      makeEchoTool({
        handler: async () => {
          handlerCalls++;
          return { llmResult: "ok" };
        },
      }),
    );

    const deltas = Array.from({ length: MAX_DISTINCT_TOOL_CALLS_HARD_CAP + 1 }, (_, i) =>
      toolCall({ index: i, id: `call_${i}`, name: "echo_tool", argumentsDelta: "{}" }),
    );
    const { client } = makeClient([
      scripted(...deltas, final({ fullText: "", finishReason: "tool_calls" })),
    ]);

    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, registry, updater }));

    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect(handlerCalls).toBe(0);
    expect(result.history).toEqual([{ role: "user", content: "hi" }]);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Loop-level tool_call index guard (defense in depth vs. a non-OpenRouterClient
// ILLMClient that skips wire-level index validation)
// ---------------------------------------------------------------------------

describe("runToolLoop: tool_call index guard", () => {
  const invalidIndices: [label: string, index: number][] = [
    ["負の index", -1],
    ["整数でない index", 0.5],
    ["safe integer を超える index", 2 ** 53],
    ["safe integer だが MAX_TOOL_CALL_INDEX を1超える index", MAX_TOOL_CALL_INDEX + 1],
  ];

  for (const [label, index] of invalidIndices) {
    test(`${label} (${index}) はハンドラを一切実行せずターンを失敗させる`, async () => {
      const registry = new ToolRegistry();
      let handlerCalls = 0;
      registry.register(
        makeEchoTool({
          handler: async () => {
            handlerCalls++;
            return { llmResult: "ok" };
          },
        }),
      );

      const { client, callCount } = makeClient([
        scripted(
          toolCall({ index, id: "call_1", name: "echo_tool", argumentsDelta: "{}" }),
          final({ fullText: "", finishReason: "tool_calls" }),
        ),
      ]);
      const updater = new RecordedUpdater();
      const result = await runToolLoop(baseParams({ llmClient: client, registry, updater }));

      expectError(result);
      expect(result.error).toBeInstanceOf(ToolProtocolError);
      expect(handlerCalls).toBe(0);
      // No follow-up request was attempted after the guard failed the turn.
      expect(callCount()).toBe(1);
      expect(updater.commitCount).toBe(0);
      expect(updater.abortCount).toBe(1);
    });
  }

  test(`index が MAX_TOOL_CALL_INDEX (${MAX_TOOL_CALL_INDEX}) ちょうどなら通常どおり受理・dispatch される`, async () => {
    const registry = new ToolRegistry();
    let handlerCalls = 0;
    registry.register(
      makeEchoTool({
        handler: async () => {
          handlerCalls++;
          return { llmResult: "ok" };
        },
      }),
    );

    const { client } = makeClient([
      scripted(
        toolCall({
          index: MAX_TOOL_CALL_INDEX,
          id: "call_1",
          name: "echo_tool",
          argumentsDelta: "{}",
        }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client, registry }));

    expectFinal(result);
    expect(result.text).toBe("done");
    expect(handlerCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Conflicting id/name fragments at the same index
// ---------------------------------------------------------------------------

describe("runToolLoop: conflicting id/name fragments at the same index", () => {
  test('index 0 に name:"a" の後、後続断片で異なる name:"b" が来るとターンが失敗する', async () => {
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "call_1", name: "a" }),
        toolCall({ index: 0, name: "b" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
    ]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, updater }));
    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
  });

  test('index 0 に id:"call_1" の後、後続断片で異なる id:"call_2" が来るとターンが失敗する', async () => {
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "call_1", name: "a" }),
        toolCall({ index: 0, id: "call_2" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
    ]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, updater }));
    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
  });

  test("同値の id/name の再送はターンを失敗させない（従来どおり無視される）", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "a" }));
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "call_1", name: "a" }),
        toolCall({ index: 0, id: "call_1", name: "a", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);
    expect(result.text).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Stream-termination matrix
// ---------------------------------------------------------------------------

describe("runToolLoop: stream termination matrix", () => {
  test.each(["stop", "length", "content_filter"])(
    'finish_reason "%s" with tool_call fragments of an offered tool -> ToolProtocolError, nothing pushed to history',
    async (finishReason) => {
      const registry = new ToolRegistry();
      registry.register(makeEchoTool());
      const { client } = makeClient([
        scripted(
          content("preamble"),
          toolCall({ index: 0, id: "x", name: "echo_tool", argumentsDelta: "{}" }),
          final({ fullText: "preamble", finishReason }),
        ),
      ]);
      const updater = new RecordedUpdater();
      const result = await runToolLoop(baseParams({ llmClient: client, registry, updater }));
      expectError(result);
      expect(result.error).toBeInstanceOf(ToolProtocolError);
      expect(result.history).toEqual([{ role: "user", content: "hi" }]);
      expect(updater.abortCount).toBe(1);
      expect(updater.commitCount).toBe(0);
    },
  );

  test('finish_reason "length" with no fragments -> final result with finishReason "length"', async () => {
    const { client } = makeClient([
      scripted(content("cut off"), final({ fullText: "cut off", finishReason: "length" })),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client }));
    expectFinal(result);
    expect(result.finishReason).toBe("length");
    expect(result.text).toBe("cut off");
  });

  test('finish_reason "content_filter" with no fragments -> final result', async () => {
    const { client } = makeClient([
      scripted(
        content("moderated"),
        final({ fullText: "moderated", finishReason: "content_filter" }),
      ),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client }));
    expectFinal(result);
    expect(result.finishReason).toBe("content_filter");
  });

  test("stream ends without ever observing a terminal finish_reason (disconnect) -> error", async () => {
    const { client } = makeClient([
      scripted(content("partial"), final({ fullText: "partial", finishReason: undefined })),
    ]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, updater }));
    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect(result.history).toEqual([{ role: "user", content: "hi" }]);
    expect(updater.abortCount).toBe(1);
  });

  test("empty response (no content, no tool calls) with finish_reason stop -> error", async () => {
    const { client } = makeClient([scripted(final({ fullText: "", finishReason: "stop" }))]);
    const result = await runToolLoop(baseParams({ llmClient: client }));
    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
  });

  test("unknown finish_reason -> error, never treated as an implicit completion", async () => {
    const { client } = makeClient([
      scripted(content("hmm"), final({ fullText: "hmm", finishReason: "some_unknown_value" })),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client }));
    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
  });

  test("reasoning item も turn の byte 上限に数える", async () => {
    const big = "x".repeat(MAX_TURN_ACCUM_BYTES / 2);
    const item = (id: string): ResponsesReasoningItem => ({
      type: "reasoning",
      id,
      summary: [{ type: "summary_text", text: big }],
    });
    const { client } = makeClient([
      scripted(
        reasoningItem(item("rs_1")),
        reasoningItem(item("rs_2")),
        content("ok"),
        final({ fullText: "ok", finishReason: "stop" }),
      ),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client }));
    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect((result.error as Error).message).toContain("byte budget");
  });

  test("turn accumulation exceeding MAX_TURN_ACCUM_BYTES fails the turn", async () => {
    const huge = "x".repeat(MAX_TURN_ACCUM_BYTES + 1);
    const { client } = makeClient([
      scripted(content(huge), final({ fullText: huge, finishReason: "stop" })),
    ]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, updater }));
    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
  });

  test("byte ガードは蓄積・staging の前に評価される: 個々には上限未満でも合計で上限を跨ぐ2フレーム目は " +
    "stageContent に渡らない", async () => {
    // 1フレーム目だけでは上限未満、2フレーム目を足すと上限を超える。
    const firstLen = MAX_TURN_ACCUM_BYTES - 10;
    const first = "x".repeat(firstLen);
    const second = "y".repeat(20);
    const { client } = makeClient([
      scripted(
        content(first),
        content(second),
        final({ fullText: first + second, finishReason: "stop" }),
      ),
    ]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, updater }));
    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);

    const stagedTexts = updater.events
      .filter((e) => e.startsWith("stageContent:"))
      .map((e) => e.slice("stageContent:".length));
    // 1フレーム目までは staged されている。
    expect(stagedTexts).toContain(first);
    // 2フレーム目（"y" を含む、上限超過を引き起こした断片）を含むテキストは一度も staged されない。
    expect(stagedTexts.some((s) => s.includes("y"))).toBe(false);
  }, 10_000);

  test("empty argumentsDelta fragments still charge a fixed per-fragment overhead, so fragment count alone can trip MAX_TURN_ACCUM_BYTES", async () => {
    const overflowCount = Math.floor(MAX_TURN_ACCUM_BYTES / TOOL_CALL_FRAGMENT_OVERHEAD_BYTES) + 2;
    const manyEmptyFragments: TurnScript = async function* () {
      for (let i = 0; i < overflowCount; i++) {
        yield toolCall({ index: 0, argumentsDelta: "" });
      }
      yield final({ fullText: "", finishReason: "tool_calls" });
    };
    const { client } = makeClient([manyEmptyFragments]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(baseParams({ llmClient: client, updater }));
    expectError(result);
    expect(result.error).toBeInstanceOf(ToolProtocolError);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
  }, 10_000);

  test("empty argumentsDelta fragments are not pushed into the joined arguments (no observable effect on dispatch)", async () => {
    const registry = new ToolRegistry();
    const receivedArgs: unknown[] = [];
    registry.register(
      makeEchoTool({
        name: "t",
        handler: async (args) => {
          receivedArgs.push(args);
          return { llmResult: "ok" };
        },
      }),
    );
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "c1", name: "t" }),
        toolCall({ index: 0, argumentsDelta: "" }),
        toolCall({ index: 0, argumentsDelta: "{}" }),
        toolCall({ index: 0, argumentsDelta: "" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);
    expect(receivedArgs).toEqual([{}]);
  });
});

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

describe("runToolLoop: cancellation", () => {
  test("already aborted before the first request: no request is made, updater is never called", async () => {
    const { client, callCount } = makeClient([
      scripted(
        content("should not run"),
        final({ fullText: "should not run", finishReason: "stop" }),
      ),
    ]);
    const controller = new AbortController();
    controller.abort();
    const updater = new RecordedUpdater();
    const initialMessages: ChatMessage[] = [{ role: "user", content: "hi" }];
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        signal: controller.signal,
        messages: initialMessages,
      }),
    );

    expectCancelled(result);
    expect(callCount()).toBe(0);
    expect(updater.events).toEqual([]);
    expect(result.history).toEqual(initialMessages);
  });

  test("aborted mid-streaming: transport aborts, turn is aborted (not committed), status cancelled", async () => {
    const controller = new AbortController();
    const hangingTurn: TurnScript = async function* (_request, signal) {
      yield content("partial");
      await hangUntilAborted(signal); // hang until the signal aborts the fetch
    };
    const { client, callCount } = makeClient([hangingTurn]);

    setTimeout(() => controller.abort(), 15);

    const updater = new RecordedUpdater();
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        signal: controller.signal,
        timeouts: FAST_TIMEOUTS,
      }),
    );

    expectCancelled(result);
    expect(result.history).toEqual([{ role: "user", content: "hi" }]);
    expect(updater.beginCount).toBe(1);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
    expect(callCount()).toBe(1);
  });

  test("cancel priority over a simultaneous stream rejection", async () => {
    const controller = new AbortController();
    const rejectingTurn: TurnScript = async function* () {
      yield content("partial");
      controller.abort();
      throw new Error("transport boom (should be classified as cancel, not error)");
    };
    const { client } = makeClient([rejectingTurn]);

    const result = await runToolLoop(
      baseParams({ llmClient: client, signal: controller.signal, timeouts: FAST_TIMEOUTS }),
    );

    expectCancelled(result);
  });

  test(
    "cancel during dispatch: the in-flight call is cancelled, the not-yet-started call is filled in " +
      "as cancelled without ever being invoked, and no further model request is made",
    async () => {
      const controller = new AbortController();
      let bCalled = false;
      const registry = new ToolRegistry();
      registry.register(
        makeEchoTool({
          name: "call_a",
          timeoutMs: 60_000,
          handler: (_args, _ctx, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        }),
      );
      registry.register(
        makeEchoTool({
          name: "call_b",
          handler: async () => {
            bCalled = true;
            return { llmResult: "should not run" };
          },
        }),
      );

      const { client, callCount } = makeClient([
        scripted(
          toolCall({ index: 0, id: "id_a", name: "call_a", argumentsDelta: "{}" }),
          toolCall({ index: 1, id: "id_b", name: "call_b", argumentsDelta: "{}" }),
          final({ fullText: "", finishReason: "tool_calls" }),
        ),
      ]);

      setTimeout(() => controller.abort(), 15);

      const updater = new RecordedUpdater();
      const toolLines: string[][] = [];
      const log = spyOn(logger, "info").mockImplementation((message, meta) => {
        if (message !== "Tool call") return;
        const { name, status } = meta as { name: string; status: string };
        toolLines.push([name, status]);
      });
      let result: Awaited<ReturnType<typeof runToolLoop>>;
      try {
        result = await runToolLoop(
          baseParams({
            llmClient: client,
            registry,
            updater,
            signal: controller.signal,
            timeouts: FAST_TIMEOUTS,
          }),
        );
      } finally {
        log.mockRestore();
      }

      expectCancelled(result);
      expect(bCalled).toBe(false);
      // The call the loop filled in without dispatching is logged as well.
      expect(toolLines).toEqual([
        ["call_a", "cancelled"],
        ["call_b", "cancelled"],
      ]);
      expect(callCount()).toBe(1); // no turn-2 model request

      const toolMsgs = result.history.filter((m) => m.role === "tool");
      expect(toolMsgs).toHaveLength(2);
      expect(
        toolMsgs[0] && "tool_call_id" in toolMsgs[0] ? toolMsgs[0].tool_call_id : undefined,
      ).toBe("id_a");
      expect(
        toolMsgs[1] && "tool_call_id" in toolMsgs[1] ? toolMsgs[1].tool_call_id : undefined,
      ).toBe("id_b");

      // assistant tool_calls message was already committed before dispatch began.
      expect(updater.commits).toEqual(["tool_calls"]);
    },
  );

  test(
    "already aborted + a registered tool's isEnabled() throws: buildTools() is never allowed " +
      "to surface as a rejection, status is cancelled (abort wins over the throw)",
    async () => {
      const registry = new ToolRegistry();
      registry.register(
        makeEchoTool({
          isEnabled: () => {
            throw new Error("boom:isEnabled");
          },
        }),
      );
      const { client, callCount } = makeClient([
        scripted(content("should not run"), final({ fullText: "x", finishReason: "stop" })),
      ]);
      const controller = new AbortController();
      controller.abort();
      const updater = new RecordedUpdater();
      const initialMessages: ChatMessage[] = [{ role: "user", content: "hi" }];

      const result = await runToolLoop(
        baseParams({
          llmClient: client,
          registry,
          updater,
          signal: controller.signal,
          messages: initialMessages,
        }),
      );

      expectCancelled(result);
      expect(callCount()).toBe(0);
      expect(updater.events).toEqual([]);
      expect(result.history).toEqual(initialMessages);
    },
  );

  test(
    "not aborted, a registered tool's isEnabled() throws during buildTools(): reported as " +
      "status:error (no rejection, no updater call — no turn was ever opened)",
    async () => {
      const registry = new ToolRegistry();
      const thrown = new Error("boom:isEnabled");
      registry.register(
        makeEchoTool({
          isEnabled: () => {
            throw thrown;
          },
        }),
      );
      const { client, callCount } = makeClient([
        scripted(content("should not run"), final({ fullText: "x", finishReason: "stop" })),
      ]);
      const updater = new RecordedUpdater();
      const initialMessages: ChatMessage[] = [{ role: "user", content: "hi" }];

      const result = await runToolLoop(
        baseParams({ llmClient: client, registry, updater, messages: initialMessages }),
      );

      expectError(result);
      expect(result.error).toBe(thrown);
      expect(callCount()).toBe(0);
      expect(updater.events).toEqual([]);
      expect(result.history).toEqual(initialMessages);
    },
  );

  test(
    "frozen tools のクローンに失敗する（parameters に非 clonable な値を含む）場合も " +
      "buildTools() throw と同じ status:error 経路になる（no rejection, no updater call）",
    async () => {
      const registry = new ToolRegistry();
      registry.register(
        makeEchoTool({
          parameters: {
            type: "object",
            // Functions are not structured-cloneable.
            notClonable: () => undefined,
          } as unknown as Record<string, unknown>,
        }),
      );
      const { client, callCount } = makeClient([
        scripted(content("should not run"), final({ fullText: "x", finishReason: "stop" })),
      ]);
      const updater = new RecordedUpdater();
      const initialMessages: ChatMessage[] = [{ role: "user", content: "hi" }];

      const result = await runToolLoop(
        baseParams({ llmClient: client, registry, updater, messages: initialMessages }),
      );

      expectError(result);
      expect(callCount()).toBe(0);
      expect(updater.events).toEqual([]);
      expect(result.history).toEqual(initialMessages);
    },
  );
});

// ---------------------------------------------------------------------------
// Updater robustness
// ---------------------------------------------------------------------------

describe("runToolLoop: updater robustness", () => {
  test("logs synchronous and asynchronous Discord updater failures without tokens", async () => {
    const body = { body: undefined, files: undefined };
    const updater: IToolLoopUpdater = new RecordedUpdater();
    updater.beginTurn = () => {
      throw new DiscordAPIError(
        { message: "Callback rejected", code: 10062 },
        10062,
        404,
        "POST",
        "https://discord.com/api/v10/interactions/123/callback-secret/callback",
        body,
      );
    };
    updater.stageContent = async () => {
      throw new HTTPError(
        503,
        "Webhook unavailable",
        "PATCH",
        "https://discord.com/api/v10/webhooks/456/webhook-secret/messages/@original",
        body,
      );
    };
    const dir = mkdtempSync(join(tmpdir(), "disqord-updater-"));
    const writer = createLogFileWriter({ dir });
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    setLogFileWriter(writer);
    try {
      const result = await runToolLoop(baseParams({ updater }));
      expectFinal(result);
      writer.flush();
      const logged = readFileSync(join(dir, "disqord.log"), "utf8");
      const consoleCalls = stderr.mock.calls
        .flatMap((args) => args.map((value) => Bun.inspect(value)))
        .join("\n");
      for (const output of [logged, consoleCalls]) {
        expect(output).toContain("Callback rejected");
        expect(output).toContain("Webhook unavailable");
        expect(output).not.toContain("callback-secret");
        expect(output).not.toContain("webhook-secret");
      }
    } finally {
      setLogFileWriter(null);
      stderr.mockRestore();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a throwing updater does not break protocol progression or the returned history", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t" }));
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "c1", name: "t", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls" }),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);
    const updater = new RecordedUpdater(
      new Set(["beginTurn", "stageContent", "commitTurn", "beginToolBlock", "endToolBlock"]),
    );
    const result = await runToolLoop(baseParams({ llmClient: client, registry, updater }));

    expectFinal(result);
    expect(result.text).toBe("done");
    expect(result.history).toHaveLength(4);
    expect(updater.beginCount).toBe(2);
    expect(updater.commitCount).toBe(2);
    expect(updater.abortCount).toBe(0);
  });

  test("a throwing abortTurn still lets the loop return the error result", async () => {
    const { client } = makeClient([scripted(final({ fullText: "", finishReason: "incomplete" }))]);
    const updater = new RecordedUpdater(new Set(["abortTurn"]));
    const result = await runToolLoop(baseParams({ llmClient: client, updater }));
    expectError(result);
    expect(updater.abortCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Updater call bounded wait (never-resolving updater must not hang the loop)
// ---------------------------------------------------------------------------

/** An updater every one of whose methods returns a promise that never settles. */
class HangingUpdater implements IToolLoopUpdater {
  calls: string[] = [];
  beginTurn(): Promise<void> {
    this.calls.push("beginTurn");
    return new Promise(() => {});
  }
  stageContent(text: string): Promise<void> {
    this.calls.push(`stageContent:${text}`);
    return new Promise(() => {});
  }
  commitTurn(kind: "tool_calls" | "final"): Promise<void> {
    this.calls.push(`commitTurn:${kind}`);
    return new Promise(() => {});
  }
  abortTurn(reason: string): Promise<void> {
    this.calls.push(`abortTurn:${reason}`);
    return new Promise(() => {});
  }
  beginToolBlock(name: string): Promise<void> {
    this.calls.push(`beginToolBlock:${name}`);
    return new Promise(() => {});
  }
  endToolBlock(name: string): Promise<void> {
    this.calls.push(`endToolBlock:${name}`);
    return new Promise(() => {});
  }
  beginServerToolBlock(key: string): Promise<void> {
    this.calls.push(`beginServerToolBlock:${key}`);
    return new Promise(() => {});
  }
  endServerToolBlock(key: string): Promise<void> {
    this.calls.push(`endServerToolBlock:${key}`);
    return new Promise(() => {});
  }
}

describe("runToolLoop: updater call bounded wait", () => {
  test("a never-resolving updater does not block request cancellation from settling the loop", async () => {
    const controller = new AbortController();
    const hangingTurn: TurnScript = async function* (_request, signal) {
      yield content("partial");
      await hangUntilAborted(signal);
    };
    const { client } = makeClient([hangingTurn]);
    const updater = new HangingUpdater();
    setTimeout(() => controller.abort(), 15);

    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        signal: controller.signal,
        // Deliberately much larger than the test's own patience: if the
        // fix regresses (updater calls awaited unconditionally), this test
        // times out instead of the assertions failing cleanly.
        timeouts: { ...FAST_TIMEOUTS, updaterCallMs: 60_000 },
      }),
    );

    expectCancelled(result);
    expect(updater.calls).toContain("beginTurn");
  }, 3_000);

  test("a never-resolving updater does not block the stream's own wall-clock timeout from settling the loop", async () => {
    // biome-ignore lint/correctness/useYield: intentionally never yields — the wall timer aborts it first
    const neverSends: TurnScript = async function* (_request, signal) {
      await hangUntilAborted(signal);
    };
    const { client } = makeClient([neverSends]);
    const updater = new HangingUpdater();

    // No cancel signal at all: without the bounded-wait fix, the loop's
    // `await updater.beginTurn()` before runTurn() even starts would hang
    // forever, so the wall timer inside runTurn() would never get a chance
    // to fire. updaterCallMs is set well below wallMs so beginTurn's bounded
    // wait resolves first, letting the turn actually start and hit wallMs.
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        timeouts: { idleMs: 5_000, wallMs: 60, updaterCallMs: 20 },
      }),
    );

    expectError(result);
    expect(updater.calls).toContain("beginTurn");
  }, 3_000);

  test("a never-resolving stageContent does not block onContent from returning, letting the stream keep draining", async () => {
    const { client } = makeClient([
      scripted(content("a"), content("b"), final({ fullText: "ab", finishReason: "stop" })),
    ]);
    const updater = new HangingUpdater();

    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        timeouts: { ...FAST_TIMEOUTS, updaterCallMs: 20 },
      }),
    );

    expectFinal(result);
    expect(result.text).toBe("ab");
    expect(updater.calls.filter((c) => c.startsWith("stageContent"))).toHaveLength(2);
  }, 3_000);
});

// ---------------------------------------------------------------------------
// Idle timeout
// ---------------------------------------------------------------------------

describe("runToolLoop: idle timeout", () => {
  test("no chunk arrives within the idle window -> status error", async () => {
    // biome-ignore lint/correctness/useYield: intentionally never yields — it hangs until the idle timer aborts it
    const neverSends: TurnScript = async function* (_request, signal) {
      await hangUntilAborted(signal); // never yields; the idle timer aborts it first
    };
    const { client } = makeClient([neverSends]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(
      baseParams({ llmClient: client, updater, timeouts: { idleMs: 30, wallMs: 5_000 } }),
    );
    expectError(result);
    expect(updater.abortCount).toBe(1);
  }, 2_000);
});

// ---------------------------------------------------------------------------
// Heartbeat chunks (SSE comment-line keep-alives, e.g. OpenRouter's
// `: OPENROUTER PROCESSING`): must reset the idle timer and must never be
// mistaken for content/tool_call data.
// ---------------------------------------------------------------------------

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("runToolLoop: heartbeat", () => {
  test("heartbeat のみが続くストリームは、合計時間が idleMs を超えても timeout しない（heartbeat 間隔 < idleMs < 総時間）", async () => {
    const heartbeatOnly: TurnScript = async function* () {
      // 各 heartbeat の間隔 (15ms) は idleMs (50ms) より短いが、6 回分の合計時間
      // (90ms) は idleMs を超える。heartbeat が idle タイマーをリセットしていな
      // ければ、この合計時間だけで idle timeout が発火してしまう。
      for (let i = 0; i < 6; i++) {
        await delay(15);
        yield heartbeat();
      }
      yield content("hi");
      yield final({ fullText: "hi", finishReason: "stop" });
    };
    const { client } = makeClient([heartbeatOnly]);
    const updater = new RecordedUpdater();
    const result = await onFakeClock(() =>
      runToolLoop(
        baseParams({ llmClient: client, updater, timeouts: { idleMs: 50, wallMs: 5_000 } }),
      ),
    );
    expectFinal(result);
    expect(result.text).toBe("hi");
  }, 2_000);

  test("heartbeat チャンクは content / tool_call の蓄積に一切影響しない", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool());
    const { client } = makeClient([
      scripted(
        heartbeat(),
        content("Hel"),
        heartbeat(),
        content("lo"),
        heartbeat(),
        toolCall({ index: 0, id: "call-1", name: "echo_tool", argumentsDelta: "{}" }),
        heartbeat(),
        final({ fullText: "Hello", finishReason: "tool_calls" }),
      ),
      scripted(content("done"), final({ fullText: "done", finishReason: "stop" })),
    ]);
    const updater = new RecordedUpdater();
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        registry,
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expectFinal(result);
    expect(result.text).toBe("done");
    // heartbeat が staged content に混入していないこと（1ターン目の累積は "Hel" →
    // "Hello" のみ。"done" は tool dispatch 後の2ターン目の内容）。
    expect(updater.events.filter((e) => e.startsWith("stageContent"))).toEqual([
      "stageContent:Hel",
      "stageContent:Hello",
      "stageContent:done",
    ]);
    // tool_call の結果も heartbeat に影響されず正常にディスパッチされている。
    const toolMessages = result.history.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]).toMatchObject({ tool_call_id: "call-1" });
  });
});

// ---------------------------------------------------------------------------
// Generator finalization: runTurn() must finalize the chatStream iterator on
// every exit path, so its own `finally` — which releases/cancels the
// underlying response body reader — actually runs.
// ---------------------------------------------------------------------------

/**
 * Wraps a `TurnScript` so a shared flag records whether the generator ever
 * ran its own `finally` block to completion — i.e. whether it was actually
 * finalized (via normal completion or an explicit `iterator.return()`), not
 * merely abandoned mid-suspension.
 */
function withFinalizeTracking(flag: { finalized: boolean }, script: TurnScript): TurnScript {
  return async function* (request, signal) {
    try {
      yield* script(request, signal);
    } finally {
      flag.finalized = true;
    }
  };
}

describe("runToolLoop: generator finalization", () => {
  test("completed (normal final result) finalizes the chatStream generator", async () => {
    const flag = { finalized: false };
    const { client } = makeClient([
      withFinalizeTracking(
        flag,
        scripted(content("hi"), final({ fullText: "hi", finishReason: "stop" })),
      ),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client }));
    expectFinal(result);
    expect(flag.finalized).toBe(true);
  });

  test("cancelled (request aborted mid-stream) finalizes the chatStream generator", async () => {
    const flag = { finalized: false };
    const controller = new AbortController();
    const hangingTurn: TurnScript = async function* (_request, signal) {
      yield content("partial");
      await hangUntilAborted(signal);
    };
    const { client } = makeClient([withFinalizeTracking(flag, hangingTurn)]);
    setTimeout(() => controller.abort(), 15);

    const result = await runToolLoop(
      baseParams({ llmClient: client, signal: controller.signal, timeouts: FAST_TIMEOUTS }),
    );
    expectCancelled(result);
    expect(flag.finalized).toBe(true);
  });

  test("timeout (idle) finalizes the chatStream generator", async () => {
    const flag = { finalized: false };
    // biome-ignore lint/correctness/useYield: intentionally never yields — it hangs until aborted
    const neverSends: TurnScript = async function* (_request, signal) {
      await hangUntilAborted(signal);
    };
    const { client } = makeClient([withFinalizeTracking(flag, neverSends)]);

    const result = await runToolLoop(
      baseParams({ llmClient: client, timeouts: { idleMs: 30, wallMs: 5_000 } }),
    );
    expectError(result);
    expect(flag.finalized).toBe(true);
  });

  test("transport-error (stream rejects) finalizes the chatStream generator", async () => {
    const flag = { finalized: false };
    const throwingTurn: TurnScript = async function* () {
      yield content("partial");
      throw new Error("transport boom");
    };
    const { client } = makeClient([withFinalizeTracking(flag, throwingTurn)]);

    const result = await runToolLoop(baseParams({ llmClient: client }));
    expectError(result);
    expect(flag.finalized).toBe(true);
  });

  test("guard-violation (hard cap exceeded) finalizes the chatStream generator", async () => {
    const flag = { finalized: false };
    const deltas = Array.from({ length: MAX_DISTINCT_TOOL_CALLS_HARD_CAP + 1 }, (_, i) =>
      toolCall({ index: i, id: `call_${i}`, name: "echo_tool", argumentsDelta: "{}" }),
    );
    const { client } = makeClient([
      withFinalizeTracking(
        flag,
        scripted(...deltas, final({ fullText: "", finishReason: "tool_calls" })),
      ),
    ]);

    const result = await runToolLoop(baseParams({ llmClient: client }));
    expectError(result);
    expect(flag.finalized).toBe(true);
  });

  test("iterator.return() が settle しなくても ITERATOR_CLEANUP_TIMEOUT_MS で打ち切られ、ターン全体は settle する", async () => {
    const controller = new AbortController();
    // chatStream() の finally が壊れている/極端に遅いケース（reader.cancel() の
    // fire-and-forget 化が退行した場合など）を模す: 生成器自身の finally が
    // 永久に解決しない promise を await する。
    const hangingCleanupTurn: TurnScript = async function* (_request, signal) {
      try {
        yield content("partial");
        await hangUntilAborted(signal);
      } finally {
        await new Promise<never>(() => {});
      }
    };
    const { client } = makeClient([hangingCleanupTurn]);

    const { result, elapsedMs } = await onFakeClock(async () => {
      const start = Date.now();
      setTimeout(() => controller.abort(), 15);
      const result = await runToolLoop(
        baseParams({ llmClient: client, signal: controller.signal, timeouts: FAST_TIMEOUTS }),
      );
      return { result, elapsedMs: Date.now() - start };
    });

    expectCancelled(result);
    // iterator.return() の解決を無期限に待たず、待たずに即座に返りもしない。
    expect(elapsedMs).toBe(15 + 5_000);
  });
});

// ---------------------------------------------------------------------------
// A cancel landing during runTurn()'s post-terminal-yield cleanup (the
// `boundedIteratorReturn` await in its `finally`) must still end the turn as
// cancelled, even though the turn was already internally `kind:"completed"`
// by the time that cleanup started.
// ---------------------------------------------------------------------------

describe("runToolLoop: cancel during post-terminal cleanup", () => {
  test("terminal yield 後、runTurn() の cleanup 完了前に cancel されると status:cancelled になり、commitTurn は呼ばれない", async () => {
    const controller = new AbortController();
    const cleanupGate = deferred<void>();

    // finishReason:"stop" を yield した直後（runTurn() が既に kind:"completed" を internally
    // 確定させた後）、生成器自身の finally が cleanupGate の resolve まで解決しない状況を作る。
    // これにより runTurn() の boundedIteratorReturn がその finally の完了待ちで足止めされる。
    const terminalThenHangingCleanup: TurnScript = async function* () {
      try {
        yield content("hi");
        yield final({ fullText: "hi", finishReason: "stop", usage: usage1(1) });
      } finally {
        await cleanupGate.promise;
      }
    };
    const { client } = makeClient([terminalThenHangingCleanup]);
    const updater = new RecordedUpdater();

    const resultPromise = runToolLoop(
      baseParams({ llmClient: client, updater, signal: controller.signal }),
    );

    // cleanup が完了するより先に abort する（= terminal 決定後・cleanup 中の cancel を模す）。
    setTimeout(() => controller.abort(), 10);
    setTimeout(() => cleanupGate.resolve(), 30);

    const result = await resultPromise;

    expectCancelled(result);
    // "final" は一度も commit されない（stop ボタンが成功を返した以上、確定応答を返してはならない）。
    expect(updater.commits).not.toContain("final");
    expect(updater.abortCount).toBeGreaterThan(0);
    // terminal chunk（usage 付き）は cleanup 中の cancel より前に既に受領済みなので、
    // このターンの usage は cancelled の結果にも含まれなければならない（turn 1 なので
    // 集計 = このターン単独の usage と一致する）。
    expect(result.usage).toEqual(usage1(1));
  });
});

// ---------------------------------------------------------------------------
// Cancel arriving while an updater call's own bounded wait is still pending
// (as opposed to a cancel that arrives before the wait even starts, which
// the existing "no updater call is made" / pre-turn checks already cover).
// ---------------------------------------------------------------------------

describe("runToolLoop: cancel while beginTurn()'s bounded wait is pending", () => {
  test("beginTurn の待機中に abort されると chatStream は呼ばれず、abortTurn 経由で cancelled になる", async () => {
    const controller = new AbortController();
    const beginGate = deferred<void>();

    class DeferredBeginUpdater implements IToolLoopUpdater {
      beginCount = 0;
      abortCount = 0;
      beginTurn(): Promise<void> {
        this.beginCount++;
        return beginGate.promise; // never resolves within this test
      }
      stageContent(): void {}
      commitTurn(): void {}
      abortTurn(): void {
        this.abortCount++;
      }
      beginToolBlock(): void {}
      endToolBlock(): void {}
      beginServerToolBlock(): void {}
      endServerToolBlock(): void {}
    }
    const updater = new DeferredBeginUpdater();

    const { client, callCount } = makeClient([
      scripted(
        content("should not run"),
        final({ fullText: "should not run", finishReason: "stop" }),
      ),
    ]);

    const resultPromise = runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        signal: controller.signal,
        timeouts: FAST_TIMEOUTS,
      }),
    );

    setTimeout(() => controller.abort(), 10);

    const result = await resultPromise;

    expectCancelled(result);
    // beginTurn() was already called (so its turn must be closed via abortTurn), but
    // chatStream() itself is never reached: the turn is decided cancelled before that.
    expect(callCount()).toBe(0);
    expect(updater.beginCount).toBe(1);
    expect(updater.abortCount).toBe(1);
  });
});

describe('runToolLoop: cancel while commitTurn("final")\'s bounded wait is pending', () => {
  test('commitTurn("final") の待機中に abort されると、abortTurn を呼ばずに cancelled を返す', async () => {
    const controller = new AbortController();
    const commitGate = deferred<void>();

    class DeferredCommitUpdater implements IToolLoopUpdater {
      commitCount = 0;
      abortCount = 0;
      beginTurn(): void {}
      stageContent(): void {}
      commitTurn(kind: "tool_calls" | "final"): void | Promise<void> {
        this.commitCount++;
        if (kind === "final") {
          return commitGate.promise; // never resolves within this test
        }
      }
      abortTurn(): void {
        this.abortCount++;
      }
      beginToolBlock(): void {}
      endToolBlock(): void {}
      beginServerToolBlock(): void {}
      endServerToolBlock(): void {}
    }
    const updater = new DeferredCommitUpdater();

    const { client, callCount } = makeClient([
      scripted(content("hi"), final({ fullText: "hi", finishReason: "stop" })),
    ]);

    const resultPromise = runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        signal: controller.signal,
        timeouts: FAST_TIMEOUTS,
      }),
    );

    setTimeout(() => controller.abort(), 10);

    const result = await resultPromise;

    expectCancelled(result);
    // commitTurn("final") is the turn's terminal decision (already made exactly once);
    // abortTurn() must not additionally be called for the same turn.
    expect(updater.commitCount).toBe(1);
    expect(updater.abortCount).toBe(0);
    // No second model request was made after the (only) turn's stream completed.
    expect(callCount()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Cancel arriving while an error/timeout/guard-violation/protocol-error
// branch's decideAbort() (i.e. abortTurn()'s bounded wait) is still pending.
// abortTurn() itself is always invoked exactly once (invokeUpdater()'s bound
// only cuts the `await`, never the call), so a cancel observed here must not
// additionally decide "error" on top of a stop that already succeeded.
// ---------------------------------------------------------------------------

describe("runToolLoop: cancel while an error-branch's abortTurn() is pending", () => {
  /** An updater whose abortTurn() hangs on `gate` and records how many times it was invoked. */
  class DeferredAbortUpdater implements IToolLoopUpdater {
    abortCount = 0;
    commitCount = 0;
    constructor(private readonly gate: { promise: Promise<void> }) {}
    beginTurn(): void {}
    stageContent(): void {}
    commitTurn(): void {
      this.commitCount++;
    }
    abortTurn(): Promise<void> {
      this.abortCount++;
      return this.gate.promise; // never resolves within this test
    }
    beginToolBlock(): void {}
    endToolBlock(): void {}
    beginServerToolBlock(): void {}
    endServerToolBlock(): void {}
  }

  test("timeout 分岐: abortTurn 待機中に abort されると status:error ではなく cancelled になる", async () => {
    const controller = new AbortController();
    const gate = deferred<void>();
    const updater = new DeferredAbortUpdater(gate);

    // biome-ignore lint/correctness/useYield: intentionally never yields — the idle timer fires first
    const neverSends: TurnScript = async function* (_request, signal) {
      await hangUntilAborted(signal);
    };
    const { client } = makeClient([neverSends]);

    const result = await onFakeClock(() => {
      // After the idle timeout (20ms), so `turnResult.kind` is already decided as
      // "timeout" (not "cancelled") by the time abort() fires — this test targets
      // the timeout branch's own decideAbort() recheck.
      setTimeout(() => controller.abort(), 150);
      return runToolLoop(
        baseParams({
          llmClient: client,
          updater,
          signal: controller.signal,
          timeouts: { idleMs: 20, wallMs: 5_000 },
        }),
      );
    });

    expectCancelled(result);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
  }, 3_000);

  test("guard-violation 分岐: abortTurn 待機中に abort されると cancelled になる", async () => {
    const controller = new AbortController();
    const gate = deferred<void>();
    const updater = new DeferredAbortUpdater(gate);

    const deltas = Array.from({ length: MAX_DISTINCT_TOOL_CALLS_HARD_CAP + 1 }, (_, i) =>
      toolCall({ index: i, id: `call_${i}`, name: "echo_tool", argumentsDelta: "{}" }),
    );
    const { client } = makeClient([
      scripted(...deltas, final({ fullText: "", finishReason: "tool_calls" })),
    ]);

    const resultPromise = runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        signal: controller.signal,
        timeouts: FAST_TIMEOUTS,
      }),
    );

    setTimeout(() => controller.abort(), 10);

    const result = await resultPromise;

    expectCancelled(result);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
  });

  test("protocol-error 分岐（unknown finish_reason）: abortTurn 待機中に abort されると cancelled になる", async () => {
    const controller = new AbortController();
    const gate = deferred<void>();
    const updater = new DeferredAbortUpdater(gate);

    const { client } = makeClient([
      scripted(content("hmm"), final({ fullText: "hmm", finishReason: "some_unknown_value" })),
    ]);

    const resultPromise = runToolLoop(
      baseParams({
        llmClient: client,
        updater,
        signal: controller.signal,
        timeouts: FAST_TIMEOUTS,
      }),
    );

    setTimeout(() => controller.abort(), 10);

    const result = await resultPromise;

    expectCancelled(result);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// chatStream() throwing synchronously (e.g. an eager-validating client
// implementation, or a misbehaving mock) must not reject runToolLoop() —
// it must still be classified into a terminal ToolLoopResult, with the
// already-begun turn's commit/abort decision made exactly once.
// ---------------------------------------------------------------------------

describe("runToolLoop: chatStream() synchronous throw", () => {
  test("chatStream が同期 throw しても reject せず status:error を返し、abortTurn が1回呼ばれる", async () => {
    const updater = new RecordedUpdater();
    const throwingClient: ILLMClient = {
      chat: async () => {
        throw new Error("chat() is not used by the tool loop");
      },
      chatStream: () => {
        throw new Error("boom: synchronous chatStream() failure");
      },
      listModelsWithPricing: async () => [],
    };

    const result = await runToolLoop(baseParams({ llmClient: throwingClient, updater }));

    expectError(result);
    expect(updater.beginCount).toBe(1);
    expect(updater.abortCount).toBe(1);
    expect(updater.commitCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Usage aggregation
// ---------------------------------------------------------------------------

describe("runToolLoop: model/provider aggregation across turns", () => {
  test("turn1's model/provider survive to the result even though turn2 (the final turn) omits both", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t" }));
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "c1", name: "t", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls", model: "m1", provider: "p1" }),
      ),
      scripted(
        // Turn 2 is the final turn and never reports model/provider (e.g. a
        // usage-only trailer or a provider that only sends it on some turns).
        content("done"),
        final({ fullText: "done", finishReason: "stop", model: undefined, provider: undefined }),
      ),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);
    expect(result.model).toBe("m1");
    expect(result.provider).toBe("p1");
  });

  test("a later turn's model/provider overrides an earlier turn's when both are present", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t" }));
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "c1", name: "t", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls", model: "m1", provider: "p1" }),
      ),
      scripted(
        content("done"),
        final({ fullText: "done", finishReason: "stop", model: "m2", provider: "p2" }),
      ),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);
    expect(result.model).toBe("m2");
    expect(result.provider).toBe("p2");
  });
});

describe("runToolLoop: usage aggregation", () => {
  test.each<[string, string, TurnScript]>([
    [
      "times out",
      "timed out",
      async function* (_request, signal) {
        yield { heartbeat: true, done: false, usage: usage1(5) };
        await hangUntilAborted(signal);
      },
    ],
    [
      "breaks a guard",
      "invalid tool_call index",
      scripted({ heartbeat: true, done: false, usage: usage1(5) }, toolCall({ index: -1 })),
    ],
    [
      "ends without a final result",
      "without a final result",
      scripted({ heartbeat: true, done: false, usage: usage1(5) }),
    ],
  ])("a turn that %s keeps the usage already reported", async (_name, reason, script) => {
    const { client } = makeClient([script]);
    const result = await onFakeClock(() => runToolLoop(baseParams({ llmClient: client })));
    expectError(result);
    expect(String(result.error)).toContain(reason);
    expect(result.usage).toEqual(usage1(5));
  });

  test("sums numeric fields and optional sub-fields across turns", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t" }));
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "c1", name: "t", argumentsDelta: "{}" }),
        final({
          fullText: "",
          finishReason: "tool_calls",
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            cost: 0.01,
            prompt_tokens_details: { cached_tokens: 2 },
          },
        }),
      ),
      scripted(
        content("done"),
        final({
          fullText: "done",
          finishReason: "stop",
          usage: {
            prompt_tokens: 20,
            completion_tokens: 8,
            total_tokens: 28,
            cost: 0.02,
            completion_tokens_details: { reasoning_tokens: 3 },
          },
        }),
      ),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);
    expect(result).toMatchObject({ turnCount: 2, costReportedTurnCount: 2 });
    expect(result.usage).toEqual({
      prompt_tokens: 30,
      completion_tokens: 13,
      total_tokens: 43,
      cost: 0.03,
      prompt_tokens_details: { cached_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 3 },
    });
  });

  test("sums cache_write_tokens / cost_details / server_tool_use_details, and never invents a field no turn reported", async () => {
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t" }));
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "c1", name: "t", argumentsDelta: "{}" }),
        final({
          fullText: "",
          finishReason: "tool_calls",
          usage: {
            ...usage1(1),
            prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 6 },
            cost_details: {
              upstream_inference_cost: 0.5,
              upstream_inference_prompt_cost: 0.25,
              server_tool_cost: 0.02,
            },
            server_tool_use_details: { tool_calls_requested: 2, tool_calls_executed: 1 },
            is_byok: true,
          },
        }),
      ),
      scripted(
        content("done"),
        final({
          fullText: "done",
          finishReason: "stop",
          usage: {
            ...usage1(2),
            cost: 0,
            prompt_tokens_details: { cache_write_tokens: 1 },
            cost_details: { upstream_inference_cost: 0.25, server_tool_cost: 0.03 },
            server_tool_use_details: { tool_calls_requested: 1, web_search_requests: 0 },
          },
        }),
      ),
    ]);
    const result = await runToolLoop(baseParams({ llmClient: client, registry }));
    expectFinal(result);
    expect(result).toMatchObject({ turnCount: 2, costReportedTurnCount: 1 });
    expect(result.usage).toEqual({
      ...usage1(3),
      cost: 0,
      prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 7 },
      cost_details: {
        upstream_inference_cost: 0.75,
        upstream_inference_prompt_cost: 0.25,
        server_tool_cost: 0.05,
      },
      // `web_search_requests: 0` was reported, so it is kept as 0;
      // `upstream_inference_completions_cost` was never reported, so it stays absent.
      server_tool_use_details: {
        tool_calls_requested: 3,
        tool_calls_executed: 1,
        web_search_requests: 0,
      },
    });
  });

  test("keeps server_tool_use_details absent when no turn ran a server tool, and present (even empty) when one did", async () => {
    const { client: noServerTool } = makeClient([
      scripted(content("a"), final({ fullText: "a", finishReason: "stop", usage: usage1(1) })),
    ]);
    const without = await runToolLoop(baseParams({ llmClient: noServerTool }));
    expectFinal(without);
    expect(without.usage).toEqual(usage1(1));

    const { client: ranServerTool } = makeClient([
      scripted(
        content("a"),
        final({
          fullText: "a",
          finishReason: "stop",
          usage: { ...usage1(1), server_tool_use_details: {} },
        }),
      ),
    ]);
    const withTool = await runToolLoop(baseParams({ llmClient: ranServerTool }));
    expectFinal(withTool);
    expect(withTool.usage).toEqual({ ...usage1(1), server_tool_use_details: {} });
  });

  test("returns partial usage on cancellation", async () => {
    const controller = new AbortController();
    const registry = new ToolRegistry();
    registry.register(
      makeEchoTool({
        name: "t",
        handler: () => new Promise(() => {}),
      }),
    );
    const { client } = makeClient([
      scripted(
        toolCall({ index: 0, id: "c1", name: "t", argumentsDelta: "{}" }),
        final({ fullText: "", finishReason: "tool_calls", usage: usage1(5) }),
      ),
    ]);
    setTimeout(() => controller.abort(), 15);
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        registry,
        signal: controller.signal,
        timeouts: FAST_TIMEOUTS,
      }),
    );
    expectCancelled(result);
    expect(result.usage).toEqual({ prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 });
  });

  test("巨大な cost 値を2ターン集計しても非有限値にならない（オーバーフローは警告のうえ加算前の値を維持）", async () => {
    // cost は token 系フィールドと異なり Number.isSafeInteger を要求しない
    // （金額は端数を持ちうる）ので、ここでは Number.MAX_VALUE のような真の
    // オーバーフロー（合計が Infinity になる）ケースを引き続き cost 単独で検証する。
    // token 系フィールドは1ターン分の値としても Number.MAX_VALUE 自体が safe
    // integer ではなくなる（＝そもそも単一チャンクとしてあり得ない値になる）ため、
    // ここでは現実的な safe integer を使い、通常どおり加算されることだけを確認する
    // （token 側の unsafe-integer オーバーフローは別テストで検証する）。
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const registry = new ToolRegistry();
      registry.register(makeEchoTool({ name: "t" }));
      const huge = Number.MAX_VALUE;
      const { client } = makeClient([
        scripted(
          toolCall({ index: 0, id: "c1", name: "t", argumentsDelta: "{}" }),
          final({
            fullText: "",
            finishReason: "tool_calls",
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, cost: huge },
          }),
        ),
        scripted(
          content("done"),
          final({
            fullText: "done",
            finishReason: "stop",
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, cost: huge },
          }),
        ),
      ]);
      const result = await runToolLoop(baseParams({ llmClient: client, registry }));
      expectFinal(result);
      expect(result.usage).toBeDefined();
      expect(Number.isFinite(result.usage?.cost)).toBe(true);
      // 加算結果 (huge + huge) が非有限になる場合、加算前の値（1ターン目の huge）を維持する。
      expect(result.usage?.cost).toBe(huge);
      // token 系フィールドは cost のオーバーフローとは独立して通常どおり加算される。
      expect(result.usage?.prompt_tokens).toBe(20);
      expect(result.usage?.total_tokens).toBe(22);
      expect(result.usage?.completion_tokens).toBe(2);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("MAX_SAFE_INTEGER と 2 の2ターン集計は非有限ではないが unsafe integer になる: 加算前の値を維持し警告する", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const registry = new ToolRegistry();
      registry.register(makeEchoTool({ name: "t" }));
      const { client } = makeClient([
        scripted(
          toolCall({ index: 0, id: "c1", name: "t", argumentsDelta: "{}" }),
          final({
            fullText: "",
            finishReason: "tool_calls",
            usage: {
              prompt_tokens: Number.MAX_SAFE_INTEGER,
              completion_tokens: 1,
              total_tokens: Number.MAX_SAFE_INTEGER,
            },
          }),
        ),
        scripted(
          content("done"),
          final({
            fullText: "done",
            finishReason: "stop",
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 2 },
          }),
        ),
      ]);
      const result = await runToolLoop(baseParams({ llmClient: client, registry }));
      expectFinal(result);
      expect(result.usage).toBeDefined();
      // 合計 (MAX_SAFE_INTEGER + 2) は Number.isFinite では true になるが、
      // Number.isSafeInteger では false になる — その unsafe な合計を許してしまう
      // と正確な整数表現でなくなるので、加算前の値（1ターン目の MAX_SAFE_INTEGER）を維持する。
      expect(Number.isFinite(result.usage?.prompt_tokens)).toBe(true);
      expect(Number.isSafeInteger(result.usage?.prompt_tokens)).toBe(true);
      expect(result.usage?.prompt_tokens).toBe(Number.MAX_SAFE_INTEGER);
      expect(result.usage?.total_tokens).toBe(Number.MAX_SAFE_INTEGER);
      // completion_tokens は unsafe にならないので通常どおり加算される。
      expect(result.usage?.completion_tokens).toBe(2);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Integration: real OpenRouterClient (raw SSE over a mocked fetch) driven by
// runToolLoop. Unlike every test above — which drives runToolLoop against a
// hand-scripted ILLMClient that already speaks the loop's internal chunk
// types — these exercise the actual wire-parsing generator in
// `openrouter.ts` too, which is the only way to catch a defect at the
// boundary between the two (e.g. a chatStream() frame that silently yields
// nothing, or a parser throw racing a cancel).
// ---------------------------------------------------------------------------

/** Builds a raw SSE `data:` event line (including the trailing blank-line terminator). */
function sseLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** Responses `response.output_text.delta` event line. */
function textDeltaLine(delta: string): string {
  return sseLine({ type: "response.output_text.delta", output_index: 0, delta });
}

/** Responses `response.completed` event line; `n` is `usage1(n)` spelled in the wire's field names. */
function completedLine(n?: number): string {
  return sseLine({
    type: "response.completed",
    response: {
      status: "completed",
      ...(n !== undefined && {
        usage: { input_tokens: n, output_tokens: n * 2, total_tokens: n * 3 },
      }),
    },
  });
}

/**
 * Mocks `globalThis.fetch` to resolve with a single streaming response built
 * from `steps`, each chunk enqueued only after its paired `delayMs` (default
 * 0) elapses. Gaps between chunks are the only way to exercise the tool loop's
 * idle-timeout race against a genuine `chatStream()` generator (as opposed to a
 * hand-scripted one that yields synchronously). The first gap starts here, so a
 * test on the fake clock calls this inside `onFakeClock`.
 */
function mockDelayedSseFetch(steps: { data: string; delayMs?: number }[]): void {
  const encoder = new TextEncoder();
  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const step of steps) {
        if (step.delayMs) await delay(step.delayMs);
        controller.enqueue(encoder.encode(step.data));
      }
      controller.close();
    },
  });
  globalThis.fetch = mock(() =>
    Promise.resolve(new Response(readable, { status: 200 })),
  ) as unknown as typeof fetch;
}

describe("runToolLoop + real OpenRouterClient: heartbeat-less frames must not idle-timeout", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("reasoning-only 風フレームが idleMs より短い間隔で連続しても、合計時間が idleMs を超えて timeout しない", async () => {
    // 各フレームの間隔 (12ms) は idleMs (30ms) より短いが、5 回分の合計時間
    // (60ms) は idleMs を超える。reasoning の delta が heartbeat として
    // yield されていなければ、この合計時間だけで idle timeout が発火する。
    const result = await onFakeClock(() => {
      mockDelayedSseFetch([
        ...Array.from({ length: 5 }, () => ({
          data: sseLine({
            type: "response.reasoning_summary_text.delta",
            output_index: 0,
            delta: "thinking...",
          }),
          delayMs: 12,
        })),
        { data: textDeltaLine("hi") },
        { data: completedLine() },
        { data: "data: [DONE]\n\n" },
      ]);

      const client = new OpenRouterClient("test-api-key");
      return runToolLoop(
        baseParams({ llmClient: client, timeouts: { idleMs: 30, wallMs: 5_000 } }),
      );
    });
    expectFinal(result);
    expect(result.text).toBe("hi");
  }, 2_000);

  test("response.completed の到着が遅れても、直前イベントからの単一ギャップが idleMs 未満なら timeout しない", async () => {
    // text delta の直後に十分な間隔をおいてから response.completed が届く。
    // response.completed 自体が何も yield しなければ、「text delta → [DONE]」の
    // 合計ギャップだけで idle timeout が発火する（response.completed 到着時点で
    // タイマーがリセットされないため）。
    const result = await onFakeClock(() => {
      mockDelayedSseFetch([
        { data: textDeltaLine("hi") },
        { data: completedLine(1), delayMs: 15 },
        { data: "data: [DONE]\n\n", delayMs: 15 },
      ]);

      const client = new OpenRouterClient("test-api-key");
      return runToolLoop(
        baseParams({ llmClient: client, timeouts: { idleMs: 20, wallMs: 5_000 } }),
      );
    });
    expectFinal(result);
    expect(result.text).toBe("hi");
    expect(result.usage).toEqual({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
  }, 2_000);

  test("text delta 後の lifecycle イベント（output_text.done 等）も idle timer をリセットする", async () => {
    // lifecycle イベントが自身では何も yield しなければ、その前後の遅延を
    // 合算した時間だけで idle timeout が発火してしまう。
    const result = await onFakeClock(() => {
      mockDelayedSseFetch([
        { data: textDeltaLine("hi") },
        { data: sseLine({ type: "response.output_text.done", output_index: 0 }), delayMs: 15 },
        { data: completedLine(), delayMs: 15 },
        { data: "data: [DONE]\n\n" },
      ]);

      const client = new OpenRouterClient("test-api-key");
      return runToolLoop(
        baseParams({ llmClient: client, timeouts: { idleMs: 20, wallMs: 5_000 } }),
      );
    });
    expectFinal(result);
    expect(result.text).toBe("hi");
  }, 2_000);
});

describe("runToolLoop + real OpenRouterClient: malformed frame vs. cancel", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("malformed フレームに到達し、cancel されない場合は status:error（StreamProtocolError 由来）", async () => {
    mockDelayedSseFetch([
      { data: textDeltaLine("partial") },
      { data: "data: {not valid json\n\n", delayMs: 10 },
    ]);

    const client = new OpenRouterClient("test-api-key");
    const result = await runToolLoop(
      baseParams({ llmClient: client, timeouts: { idleMs: 2_000, wallMs: 5_000 } }),
    );
    expectError(result);
    expect(result.error).toBeInstanceOf(StreamProtocolError);
  }, 2_000);

  test("malformed フレームに到達する前に request signal が abort されると status:cancelled（cancel 優先）", async () => {
    // malformed フレームの到着 (30ms 後) より先に abort する (10ms 後)。cancel が
    // parser エラーより優先されることを実クライアント越しに確認する。
    mockDelayedSseFetch([
      { data: textDeltaLine("partial") },
      { data: "data: {not valid json\n\n", delayMs: 30 },
    ]);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);

    const client = new OpenRouterClient("test-api-key");
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        signal: controller.signal,
        timeouts: { idleMs: 2_000, wallMs: 5_000 },
      }),
    );
    expectCancelled(result);
  }, 2_000);

  test("malformed バイトの enqueue と abort() が同一コールバック内で「enqueue → abort」の順に実行されても cancelled が優先される", async () => {
    // 30ms/10ms のように離れたタイミングではなく、同一コールバック内で両方を
    // 実行することで、parser のエラー化と cancel が同じマイクロタスクのまとまりで
    // 同時に settle するケース（コード上のコメントが言う "same microtask batch"）を
    // 直接再現する。
    const encoder = new TextEncoder();
    const controller = new AbortController();
    const readable = new ReadableStream<Uint8Array>({
      start(rc) {
        rc.enqueue(encoder.encode(textDeltaLine("partial")));
        setTimeout(() => {
          rc.enqueue(encoder.encode("data: {not valid json\n\n"));
          controller.abort();
        }, 10);
      },
    });
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response(readable, { status: 200 })),
    ) as unknown as typeof fetch;

    const client = new OpenRouterClient("test-api-key");
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        signal: controller.signal,
        timeouts: { idleMs: 2_000, wallMs: 5_000 },
      }),
    );
    expectCancelled(result);
  }, 2_000);

  test("malformed バイトの enqueue と abort() が同一コールバック内で「abort → enqueue」の順に実行されても cancelled が優先される", async () => {
    const encoder = new TextEncoder();
    const controller = new AbortController();
    const readable = new ReadableStream<Uint8Array>({
      start(rc) {
        rc.enqueue(encoder.encode(textDeltaLine("partial")));
        setTimeout(() => {
          controller.abort();
          rc.enqueue(encoder.encode("data: {not valid json\n\n"));
        }, 10);
      },
    });
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response(readable, { status: 200 })),
    ) as unknown as typeof fetch;

    const client = new OpenRouterClient("test-api-key");
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        signal: controller.signal,
        timeouts: { idleMs: 2_000, wallMs: 5_000 },
      }),
    );
    expectCancelled(result);
  }, 2_000);
});

describe("runToolLoop + real OpenRouterClient: usage survives a post-heartbeat, pre-[DONE] early exit", () => {
  // The Responses API sends the turn's usage on `response.completed`, right
  // before `[DONE]` (`openrouter.ts` yields it as a heartbeat carrying
  // `usage`). These tests exercise the real wire-parsing generator
  // end to end to confirm that usage is not silently dropped when the turn
  // never reaches its terminal `StreamFinalResult` — a cancel or a malformed
  // frame arriving after that event but before `[DONE]` — and that a
  // normal completion still reports the usage exactly once (no double count
  // from also folding the heartbeat's `usage` into the `completed` path).
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("response.completed 受領後・[DONE] 前に abort されると、status:cancelled の usage にその usage が反映される", async () => {
    mockDelayedSseFetch([
      { data: textDeltaLine("hi") },
      { data: completedLine(5), delayMs: 10 },
      { data: "data: [DONE]\n\n", delayMs: 30 },
    ]);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);

    const client = new OpenRouterClient("test-api-key");
    const result = await runToolLoop(
      baseParams({
        llmClient: client,
        signal: controller.signal,
        timeouts: { idleMs: 2_000, wallMs: 5_000 },
      }),
    );
    expectCancelled(result);
    expect(result.usage).toEqual(usage1(5));
  }, 2_000);

  test("response.completed 受領後・[DONE] 前に malformed フレームが到達すると、status:error の usage にその usage が反映される", async () => {
    mockDelayedSseFetch([
      { data: textDeltaLine("hi") },
      { data: completedLine(5) },
      { data: "data: {not valid json\n\n" },
    ]);

    const client = new OpenRouterClient("test-api-key");
    const result = await runToolLoop(
      baseParams({ llmClient: client, timeouts: { idleMs: 2_000, wallMs: 5_000 } }),
    );
    expectError(result);
    expect(result.error).toBeInstanceOf(StreamProtocolError);
    expect(result.usage).toEqual(usage1(5));
  }, 2_000);

  test("正常完了時は response.completed の heartbeat usage と最終チャンクの usage が二重加算されない", async () => {
    mockDelayedSseFetch([
      { data: textDeltaLine("hi") },
      { data: completedLine(5) },
      { data: "data: [DONE]\n\n" },
    ]);

    const client = new OpenRouterClient("test-api-key");
    const result = await runToolLoop(
      baseParams({ llmClient: client, timeouts: { idleMs: 2_000, wallMs: 5_000 } }),
    );
    expectFinal(result);
    // Doubled would be { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }.
    expect(result.usage).toEqual(usage1(5));
  }, 2_000);
});

describe("runToolLoop + real OpenRouterClient: an unfinished function call is never dispatched", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("完成した call の横に done に至らない call が残ると、どの handler も実行されず status:error になる", async () => {
    const functionCallLine = (
      phase: "added" | "done",
      outputIndex: number,
      args?: string,
    ): string =>
      sseLine({
        type: `response.output_item.${phase}`,
        output_index: outputIndex,
        item: {
          type: "function_call",
          call_id: `call_${outputIndex}`,
          name: "t",
          ...(args !== undefined && { arguments: args }),
        },
      });
    const argumentsLine = (outputIndex: number, delta: string): string =>
      sseLine({ type: "response.function_call_arguments.delta", output_index: outputIndex, delta });

    mockDelayedSseFetch([
      { data: functionCallLine("added", 0) },
      { data: argumentsLine(0, "{}") },
      { data: functionCallLine("done", 0, "{}") },
      // Parseable on its own, but never confirmed by `output_item.done`.
      { data: functionCallLine("added", 1) },
      { data: argumentsLine(1, "{}") },
      { data: completedLine() },
      { data: "data: [DONE]\n\n" },
    ]);

    const handler = mock(async () => ({ llmResult: "ran" }));
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t", handler }));

    const client = new OpenRouterClient("test-api-key");
    const result = await runToolLoop(
      baseParams({ llmClient: client, registry, timeouts: { idleMs: 2_000, wallMs: 5_000 } }),
    );

    expectError(result);
    expect(result.error).toBeInstanceOf(StreamProtocolError);
    expect(handler).not.toHaveBeenCalled();
  }, 2_000);
});

describe("runToolLoop + real OpenRouterClient: response.incomplete never dispatches", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('incomplete_details.reason が "tool_calls" でも、未完成の call の handler は実行されない', async () => {
    mockDelayedSseFetch([
      {
        data: sseLine({
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", call_id: "call_0", name: "t" },
        }),
      },
      {
        data: sseLine({
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: "{}",
        }),
      },
      {
        data: sseLine({
          type: "response.incomplete",
          response: { status: "incomplete", incomplete_details: { reason: "tool_calls" } },
        }),
      },
      { data: "data: [DONE]\n\n" },
    ]);

    const handler = mock(async () => ({ llmResult: "ran" }));
    const registry = new ToolRegistry();
    registry.register(makeEchoTool({ name: "t", handler }));

    const result = await runToolLoop(
      baseParams({
        llmClient: new OpenRouterClient("test-api-key"),
        registry,
        timeouts: { idleMs: 2_000, wallMs: 5_000 },
      }),
    );

    expectError(result);
    expect(handler).not.toHaveBeenCalled();
  }, 2_000);
});
