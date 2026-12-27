import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  CALL_ID_TOKEN_ALLOWANCE,
  estimateToolResultTokens,
  FIXED_RESULT_TOKENS,
  MAX_TOOL_ERROR_RESULT_BYTES,
} from "../../../src/llm/contextBudget";
import type {
  IClientTool,
  IToolContext,
  IToolHandlerResult,
} from "../../../src/llm/tools/registry";
import { ToolRegistry } from "../../../src/llm/tools/registry";
import type { INormalizedToolCall } from "../../../src/llm/tools/toolHandler";
import {
  clipToolResultBytes,
  MAX_TOOL_RESULT_PART_BYTES,
  MIN_TOOL_TIMEOUT_MS,
  ToolDispatcher,
} from "../../../src/llm/tools/toolHandler";
import { logger } from "../../../src/utils/logger";
import { onFakeClock } from "../../helpers/fakeClock";

const ctx: IToolContext = { guildId: "g1", channelId: "c1", userId: "u1" };
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function makeTool(overrides: Partial<IClientTool> = {}): IClientTool {
  return {
    name: "echo",
    description: "Echoes the input back.",
    parameters: { type: "object", properties: {} },
    isEnabled: () => true,
    validate: (args: unknown) => ({ ok: true, value: args }),
    handler: async (args: unknown) => ({ llmResult: JSON.stringify(args) }),
    ...overrides,
  };
}

function makeCall(overrides: Partial<INormalizedToolCall> = {}): INormalizedToolCall {
  return {
    index: 0,
    id: "call-1",
    name: "echo",
    rawArguments: "{}",
    ...overrides,
  };
}

function setup(tools: IClientTool[]): { registry: ToolRegistry; dispatcher: ToolDispatcher } {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  return { registry, dispatcher: new ToolDispatcher(registry) };
}

describe("ToolDispatcher.dispatch", () => {
  test("executes normally: status ok, llmResult, render, and meta are passed through", async () => {
    const receivedMeta: { requestId: string; toolCallId: string; invocationId: string }[] = [];
    const { dispatcher } = setup([
      makeTool({
        handler: async (args, _ctx, _signal, meta) => {
          receivedMeta.push(meta);
          return { llmResult: `got:${JSON.stringify(args)}`, render: { kind: "widget" } };
        },
      }),
    ]);

    const outcome = await dispatcher.dispatch(makeCall({ rawArguments: '{"x":1}' }), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });

    expect(outcome.status).toBe("ok");
    expect(outcome.toolMessage).toEqual({
      role: "tool",
      tool_call_id: "call-1",
      content: 'got:{"x":1}',
    });
    expect(outcome.render).toEqual({ kind: "widget" });

    expect(receivedMeta).toHaveLength(1);
    expect(receivedMeta[0]?.requestId).toBe("req-1");
    expect(receivedMeta[0]?.toolCallId).toBe("call-1");
    expect(receivedMeta[0]?.invocationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  test("invocationId is unique across separate dispatches of the same call id", async () => {
    const seen: string[] = [];
    const { dispatcher } = setup([
      makeTool({
        handler: async (_args, _ctx, _signal, meta) => {
          seen.push(meta.invocationId);
          return { llmResult: "ok" };
        },
      }),
    ]);
    const options = { ctx, frozenToolNames: new Set(["echo"]), requestId: "req-1" };
    await dispatcher.dispatch(makeCall(), options);
    await dispatcher.dispatch(makeCall(), options);
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
  });

  test("precomputedError short-circuits to an error result without invoking the handler", async () => {
    let called = false;
    const { dispatcher } = setup([
      makeTool({
        handler: async () => {
          called = true;
          return { llmResult: "should not run" };
        },
      }),
    ]);

    const outcome = await dispatcher.dispatch(
      makeCall({ precomputedError: "too many tool calls" }),
      { ctx, frozenToolNames: new Set(["echo"]), requestId: "req-1" },
    );

    expect(called).toBe(false);
    expect(outcome.status).toBe("error");
    expect(outcome.toolMessage.tool_call_id).toBe("call-1");
    expect(outcome.toolMessage.content).toBe("too many tool calls");
  });

  test("rejects a tool that is not in the frozen snapshot (not offered this request)", async () => {
    let called = false;
    const { dispatcher } = setup([
      makeTool({
        handler: async () => {
          called = true;
          return { llmResult: "should not run" };
        },
      }),
    ]);

    const outcome = await dispatcher.dispatch(makeCall(), {
      ctx,
      frozenToolNames: new Set(), // "echo" not offered
      requestId: "req-1",
    });

    expect(called).toBe(false);
    expect(outcome.status).toBe("error");
    expect(outcome.toolMessage.tool_call_id).toBe("call-1");
  });

  test("rejects an unknown tool name", async () => {
    const { dispatcher } = setup([]);
    const outcome = await dispatcher.dispatch(makeCall({ name: "does_not_exist" }), {
      ctx,
      frozenToolNames: new Set(["does_not_exist"]),
      requestId: "req-1",
    });
    expect(outcome.status).toBe("error");
    expect(outcome.toolMessage.tool_call_id).toBe("call-1");
  });

  test("rejects when isEnabled(ctx) is false at dispatch time, even after buildTools included it earlier", async () => {
    let enabled = true;
    let called = false;
    const registry = new ToolRegistry();
    registry.register(
      makeTool({
        name: "toggle",
        isEnabled: () => enabled,
        handler: async () => {
          called = true;
          return { llmResult: "should not run" };
        },
      }),
    );
    // Simulate the loop freezing a snapshot while the tool was still enabled.
    const frozen = new Set(registry.buildTools(ctx).map((t) => t.function.name));
    expect(frozen.has("toggle")).toBe(true);

    enabled = false; // disabled between snapshot freeze and dispatch
    const dispatcher = new ToolDispatcher(registry);
    const outcome = await dispatcher.dispatch(makeCall({ name: "toggle" }), {
      ctx,
      frozenToolNames: frozen,
      requestId: "req-1",
    });

    expect(called).toBe(false);
    expect(outcome.status).toBe("error");
  });

  test("invalid JSON arguments produce an error result", async () => {
    const { dispatcher } = setup([makeTool()]);
    const outcome = await dispatcher.dispatch(makeCall({ rawArguments: "{not json" }), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });
    expect(outcome.status).toBe("error");
    expect(
      typeof outcome.toolMessage.content === "string" && outcome.toolMessage.content.toLowerCase(),
    ).toContain("json");
  });

  test("validate() rejection produces an error result including the validator's message", async () => {
    const { dispatcher } = setup([
      makeTool({ validate: () => ({ ok: false, error: "field 'x' is required" }) }),
    ]);
    const outcome = await dispatcher.dispatch(makeCall({ rawArguments: "{}" }), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });
    expect(outcome.status).toBe("error");
    expect(outcome.toolMessage.content).toContain("field 'x' is required");
  });

  test.each(["", " \n "])("blank rawArguments %p is treated as {}", async (rawArguments) => {
    let receivedArgs: unknown;
    const { dispatcher } = setup([
      makeTool({
        validate: (args) => ({ ok: true, value: args }),
        handler: async (args) => {
          receivedArgs = args;
          return { llmResult: "ok" };
        },
      }),
    ]);
    const outcome = await dispatcher.dispatch(makeCall({ rawArguments }), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });
    expect(outcome.status).toBe("ok");
    expect(receivedArgs).toEqual({});
  });

  test.each([
    ["undefined", undefined],
    ["a number", 42],
    ["null part", [null]],
    ["missing text", [{ type: "input_text" }]],
    ["missing image URL", [{ type: "input_image", detail: "auto" }]],
    ["missing video URL", [{ type: "input_video", video_url: 42 }]],
    ["missing filename", [{ type: "input_file", file_data: "data:" }]],
    ["missing file data", [{ type: "input_file", filename: "a.pdf" }]],
    ["an image without detail auto", [{ type: "input_image", detail: "high", image_url: "data:" }]],
    ["an unknown part type", [{ type: "input_other", filename: "a.pdf", file_data: "data:" }]],
  ])(
    "a handler resolving with an unusable llmResult (%s) produces a bounded error result, not a false ok",
    async (_label, badLlmResult) => {
      const { dispatcher } = setup([
        makeTool({
          handler: async () => ({ llmResult: badLlmResult }) as unknown as IToolHandlerResult,
        }),
      ]);
      const outcome = await dispatcher.dispatch(makeCall(), {
        ctx,
        frozenToolNames: new Set(["echo"]),
        requestId: "req-1",
      });
      expect(outcome.status).toBe("error");
      expect(typeof outcome.toolMessage.content).toBe("string");
      expect(outcome.toolMessage.content).toContain("non-string result");
      expect(outcome.toolMessage.tool_call_id).toBe("call-1");
      expect(outcome.render).toBeUndefined();
    },
  );

  test("parts over the multimodal limit are refused instead of sent", async () => {
    const { dispatcher } = setup([
      makeTool({
        handler: async () => ({
          llmResult: [{ type: "input_video", video_url: "a".repeat(MAX_TOOL_RESULT_PART_BYTES) }],
        }),
      }),
    ]);
    const outcome = await dispatcher.dispatch(makeCall(), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });
    expect(outcome.status).toBe("error");
    expect(outcome.toolMessage.content).toContain("exceeds the multimodal output limit");
  });

  test("a handler that throws produces a bounded error result", async () => {
    const { dispatcher } = setup([
      makeTool({
        handler: async () => {
          throw new Error("boom");
        },
      }),
    ]);
    const outcome = await dispatcher.dispatch(makeCall(), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });
    expect(outcome.status).toBe("error");
    expect(outcome.toolMessage.content).toContain("boom");
    expect(outcome.toolMessage.tool_call_id).toBe("call-1");
  });
  test("cancellation during validation prevents the tool from starting", async () => {
    const controller = new AbortController();
    const handler = mock(async () => ({ llmResult: "unexpected" }));
    const { dispatcher } = setup([
      makeTool({
        validate: (value) => {
          controller.abort();
          return { ok: true, value };
        },
        handler,
      }),
    ]);
    const outcome = await dispatcher.dispatch(makeCall(), {
      ctx,
      requestSignal: controller.signal,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });
    expect(handler).not.toHaveBeenCalled();
    expect(outcome.status).toBe("cancelled");
    expect(outcome.toolMessage.content).toContain("cancelled");
  });

  test("dispatch never invokes the handler when the request signal is already aborted", async () => {
    let called = false;
    const { dispatcher } = setup([
      makeTool({
        handler: async () => {
          called = true;
          return { llmResult: "should not run" };
        },
      }),
    ]);
    const controller = new AbortController();
    controller.abort();

    const outcome = await dispatcher.dispatch(makeCall(), {
      ctx,
      requestSignal: controller.signal,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });

    expect(called).toBe(false);
    expect(outcome.status).toBe("cancelled");
    expect(outcome.toolMessage.tool_call_id).toBe("call-1");
  });

  test("an already-aborted signal short-circuits to cancelled even when the call also carries a precomputedError", async () => {
    let called = false;
    const { dispatcher } = setup([
      makeTool({
        handler: async () => {
          called = true;
          return { llmResult: "should not run" };
        },
      }),
    ]);
    const controller = new AbortController();
    controller.abort();

    const outcome = await dispatcher.dispatch(
      makeCall({ precomputedError: "too many tool calls" }),
      {
        ctx,
        requestSignal: controller.signal,
        frozenToolNames: new Set(["echo"]),
        requestId: "req-1",
      },
    );

    expect(called).toBe(false);
    expect(outcome.status).toBe("cancelled");
    expect(outcome.toolMessage.tool_call_id).toBe("call-1");
  });

  test("an already-aborted signal short-circuits to cancelled instead of surfacing a validate() rejection as an error", async () => {
    const { dispatcher } = setup([
      makeTool({ validate: () => ({ ok: false, error: "field 'x' is required" }) }),
    ]);
    const controller = new AbortController();
    controller.abort();

    const outcome = await dispatcher.dispatch(makeCall({ rawArguments: "{}" }), {
      ctx,
      requestSignal: controller.signal,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });

    expect(outcome.status).toBe("cancelled");
    expect(outcome.toolMessage.tool_call_id).toBe("call-1");
  });

  test("a request cancel that arrives before the per-tool timeout is classified as cancelled, not timeout", async () => {
    let toolSignal: AbortSignal | undefined;
    const { dispatcher } = setup([
      makeTool({
        name: "hangs",
        timeoutMs: MIN_TOOL_TIMEOUT_MS, // clamped floor; deliberately much larger than the cancel delay below
        handler: (_args, _ctx, signal) => {
          toolSignal = signal;
          return new Promise(() => {});
        },
      }),
    ]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 25);

    const outcome = await dispatcher.dispatch(makeCall({ name: "hangs" }), {
      ctx,
      requestSignal: controller.signal,
      frozenToolNames: new Set(["hangs"]),
      requestId: "req-1",
    });

    expect(outcome.status).toBe("cancelled");
    expect(toolSignal?.aborted).toBe(true);
    expect(outcome.toolMessage.tool_call_id).toBe("call-1");
  });

  test(
    "timeout: the handler observes signal.aborted, dispatch resolves with status timeout, and a " +
      "late handler rejection after that does not produce an unhandled rejection",
    async () => {
      let observedAbort = false;
      let rejectLate: ((err: unknown) => void) | undefined;
      const { dispatcher } = setup([
        makeTool({
          name: "slow",
          timeoutMs: MIN_TOOL_TIMEOUT_MS,
          handler: (_args, _ctx, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                observedAbort = true;
              });
              rejectLate = reject;
            }),
        }),
      ]);

      const unhandled: unknown[] = [];
      const onUnhandledRejection = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandledRejection);

      try {
        const { outcome, elapsed } = await onFakeClock(async () => {
          const start = Date.now();
          const outcome = await dispatcher.dispatch(makeCall({ name: "slow" }), {
            ctx,
            frozenToolNames: new Set(["slow"]),
            requestId: "req-1",
          });
          return { outcome, elapsed: Date.now() - start };
        });

        expect(outcome.status).toBe("timeout");
        expect(outcome.toolMessage.tool_call_id).toBe("call-1");
        expect(elapsed).toBe(1_000);
        expect(observedAbort).toBe(true);

        // Now let the abandoned handler promise settle (reject) late.
        rejectLate?.(new Error("late failure after timeout"));
        await new Promise((resolve) => setImmediate(resolve));

        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandledRejection);
      }
    },
  );

  test("all dispatch outcomes (across every branch) use tool_call_id === call.id", async () => {
    const { dispatcher } = setup([makeTool({ validate: () => ({ ok: false, error: "nope" }) })]);
    const call = makeCall({ id: "distinctive-id-42" });
    const outcome = await dispatcher.dispatch(call, {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });
    expect(outcome.toolMessage.tool_call_id).toBe("distinctive-id-42");
  });

  test("the final fallback constant is returned when even error-message formatting throws", async () => {
    // `call.name` throws on access; every code path that formats an error
    // message interpolates `call.name`, so this exercises the outer
    // catch -> errorOutcome -> (throws again) -> fixed ASCII fallback chain.
    const call = {
      index: 0,
      id: "call-x",
      rawArguments: "{}",
      get name(): string {
        throw new Error("name getter boom");
      },
    } as unknown as INormalizedToolCall;

    const { dispatcher } = setup([]);
    const outcome = await dispatcher.dispatch(call, {
      ctx,
      frozenToolNames: new Set(),
      requestId: "req-1",
    });

    expect(outcome.status).toBe("error");
    expect(outcome.toolMessage.tool_call_id).toBe("call-x");
    expect(outcome.toolMessage.content).toBe(
      "Tool execution failed and the error detail could not be serialized.",
    );
  });
});

describe("ToolDispatcher tool-call log", () => {
  let log: ReturnType<typeof spyOn<typeof logger, "info">>;
  beforeEach(() => {
    log = spyOn(logger, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
  });

  /** The one `Tool call` line a call produced; a second line for the same call fails here. */
  function logged(): Record<string, unknown> {
    const calls = log.mock.calls.filter(([message]) => message === "Tool call");
    expect(calls).toHaveLength(1);
    return calls[0]?.[1] as Record<string, unknown>;
  }

  test("an ok JSON result is logged by shape: counts, scalars, and status strings, not what was read", async () => {
    const { dispatcher } = setup([
      makeTool({
        handler: async () => ({
          llmResult: JSON.stringify({
            messages: [{ text: "secret" }, { text: "secret" }],
            has_more: false,
            stop_reason: "fetch_deadline",
            name: "secret-channel",
            topic: "secret topic",
            active: { events: [{ name: "secret" }], has_more: true, detail: { deep: 1 } },
          }),
        }),
      }),
    ]);
    await dispatcher.dispatch(makeCall({ rawArguments: '{"count":5}' }), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "msg-1",
    });

    expect(logged()).toMatchObject({
      messageId: "msg-1",
      name: "echo",
      status: "ok",
      args: '{"count":5}',
      result: {
        messages: 2,
        has_more: false,
        stop_reason: "fetch_deadline",
        active: { events: 1, has_more: true },
      },
    });
    expect(JSON.stringify(logged())).not.toContain("deep");
    expect(typeof logged().elapsed).toBe("number");
    expect(JSON.stringify(logged())).not.toContain("secret");
  });

  test("a multimodal result is logged as its part count", async () => {
    const { dispatcher } = setup([
      makeTool({
        handler: async () => ({ llmResult: [{ type: "input_text", text: "secret" }] }),
      }),
    ]);
    await dispatcher.dispatch(makeCall(), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "msg-1",
    });

    expect(logged().result).toEqual({ parts: 1 });
  });

  test("a precomputed error is logged without running the tool", async () => {
    const { dispatcher } = setup([makeTool()]);
    await dispatcher.dispatch(makeCall({ precomputedError: "too many tool calls" }), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "msg-1",
    });

    expect(logged()).toMatchObject({ status: "error", result: "too many tool calls" });
  });

  test("a timed-out call is logged as timeout", async () => {
    const { dispatcher } = setup([
      makeTool({ timeoutMs: MIN_TOOL_TIMEOUT_MS, handler: () => new Promise(() => {}) }),
    ]);
    await onFakeClock(() =>
      dispatcher.dispatch(makeCall(), {
        ctx,
        frozenToolNames: new Set(["echo"]),
        requestId: "msg-1",
      }),
    );

    expect(logged().status).toBe("timeout");
  });

  test("logCall writes the line for a call the loop answers without dispatching", () => {
    const { dispatcher } = setup([makeTool()]);
    const call = makeCall();
    dispatcher.logCall(call, dispatcher.buildStoppedOutcome(call), "msg-1", 0);

    expect(logged()).toMatchObject({ messageId: "msg-1", status: "error", elapsed: 0 });
  });

  test.each(["plain", "null", "[123]"])("logs only the length of %s", async (raw) => {
    const { dispatcher } = setup([makeTool({ handler: async () => ({ llmResult: raw }) })]);
    await dispatcher.dispatch(makeCall(), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "msg-1",
    });

    expect(logged().result).toEqual({ chars: raw.length });
  });

  test("an error outcome, including a call never executed, is logged with its message", async () => {
    const { dispatcher } = setup([makeTool()]);
    await dispatcher.dispatch(makeCall({ name: "missing" }), {
      ctx,
      frozenToolNames: new Set(["missing"]),
      requestId: "msg-1",
    });

    expect(logged()).toMatchObject({ name: "missing", status: "error" });
    expect(logged().result).toContain("Unknown tool");
  });

  test("a cancelled call is logged as cancelled", async () => {
    const { dispatcher } = setup([makeTool()]);
    const controller = new AbortController();
    controller.abort();
    await dispatcher.dispatch(makeCall(), {
      ctx,
      requestSignal: controller.signal,
      frozenToolNames: new Set(["echo"]),
      requestId: "msg-1",
    });

    expect(logged().status).toBe("cancelled");
  });

  test("long arguments are clipped to 200 characters", async () => {
    const { dispatcher } = setup([makeTool()]);
    await dispatcher.dispatch(makeCall({ rawArguments: `{"q":"${"あ".repeat(300)}"}` }), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "msg-1",
    });

    expect(Array.from(logged().args as string)).toHaveLength(201);
    expect(logged().args as string).toEndWith("…");
  });

  test("a failing log does not replace the outcome", async () => {
    log.mockImplementation(() => {
      throw new Error("log failed");
    });
    const { dispatcher } = setup([makeTool({ handler: async () => ({ llmResult: "ran" }) })]);
    const outcome = await dispatcher.dispatch(makeCall(), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "msg-1",
    });

    expect(outcome.status).toBe("ok");
    expect(outcome.toolMessage.content).toBe("ran");
  });
});

describe("ToolDispatcher.buildCancelledOutcome", () => {
  test("produces a bounded cancellation result for a call that was never dispatched", () => {
    const { dispatcher } = setup([]);
    const outcome = dispatcher.buildCancelledOutcome(makeCall({ id: "never-started" }));
    expect(outcome.status).toBe("cancelled");
    expect(outcome.toolMessage.tool_call_id).toBe("never-started");
    expect(outcome.render).toBeUndefined();
  });
});

describe("clipToolResultBytes", () => {
  test("leaves text at or under the byte limit unchanged", () => {
    const text = "hello world";
    expect(clipToolResultBytes(text, 100)).toBe(text);

    const exact = "a".repeat(50);
    expect(utf8Encoder.encode(exact).length).toBe(50);
    expect(clipToolResultBytes(exact, 50)).toBe(exact);
  });

  test("clips text exceeding the byte limit, staying within budget and keeping head/tail", () => {
    const text = `${"A".repeat(100)}MIDDLE${"B".repeat(100)}`;
    const clipped = clipToolResultBytes(text, 60);
    expect(utf8Encoder.encode(clipped).length).toBeLessThanOrEqual(60);
    expect(clipped.startsWith("A")).toBe(true);
    expect(clipped.endsWith("B")).toBe(true);
    expect(clipped).toContain("...[truncated");
    expect(clipped).toContain("bytes]...");
  });

  test("never splits a multi-byte UTF-8 character at the clip boundary", () => {
    // 3-byte-per-character text (Japanese), well over the byte cap.
    const text = "あ".repeat(2000);
    const clipped = clipToolResultBytes(text, 101); // cap not a multiple of 3
    const bytes = utf8Encoder.encode(clipped);
    expect(bytes.length).toBeLessThanOrEqual(101);
    // Must decode cleanly as UTF-8 (throws on split multi-byte sequences).
    expect(() => utf8Decoder.decode(bytes)).not.toThrow();
  });

  test("degrades gracefully when the cap is smaller than the marker itself", () => {
    const text = "x".repeat(1000);
    const clipped = clipToolResultBytes(text, 5);
    const bytes = utf8Encoder.encode(clipped);
    expect(bytes.length).toBeLessThanOrEqual(5);
    expect(() => utf8Decoder.decode(bytes)).not.toThrow();
  });

  test("clips an error text the dispatcher generates to the fixed error cap", async () => {
    const { dispatcher } = setup([
      makeTool({
        handler: async () => {
          throw new Error("失敗".repeat(1_000));
        },
      }),
    ]);
    const outcome = await dispatcher.dispatch(makeCall(), {
      ctx,
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });
    expect(outcome.status).toBe("error");
    const content = outcome.toolMessage.content as string;
    expect(utf8Encoder.encode(content).length).toBeLessThanOrEqual(MAX_TOOL_ERROR_RESULT_BYTES);
    expect(estimateToolResultTokens(content)).toBeLessThanOrEqual(
      FIXED_RESULT_TOKENS - CALL_ID_TOKEN_ALLOWANCE,
    );
  });
});

describe("ToolDispatcher result budget", () => {
  const dispatchWith = (
    handler: IClientTool["handler"],
    resultBudgetTokens?: number,
  ): ReturnType<ToolDispatcher["dispatch"]> => {
    const { dispatcher } = setup([makeTool({ handler })]);
    return dispatcher.dispatch(makeCall(), {
      ctx: { ...ctx, ...(resultBudgetTokens !== undefined && { resultBudgetTokens }) },
      frozenToolNames: new Set(["echo"]),
      requestId: "req-1",
    });
  };

  test("passes a string result through whole, however long, when it fits the budget", async () => {
    const json = JSON.stringify({ messages: [{ text: "x".repeat(20_000) }] });
    const outcome = await dispatchWith(
      async () => ({ llmResult: json }),
      estimateToolResultTokens(json),
    );
    expect(outcome.status).toBe("ok");
    expect(outcome.toolMessage.content).toBe(json);
    expect(() => JSON.parse(outcome.toolMessage.content as string)).not.toThrow();
  });

  test("replaces a result over the budget with result_too_large and flags it", async () => {
    const text = "y".repeat(4_000);
    const outcome = await dispatchWith(async () => ({ llmResult: text }), 100);
    expect(outcome.status).toBe("error");
    expect(outcome.resultTooLarge).toBe(true);
    expect(JSON.parse(outcome.toolMessage.content as string)).toEqual({
      error: "result_too_large",
      estimated_tokens: estimateToolResultTokens(text),
      budget: 100,
    });
  });

  test("accepts a small terminal result even with no budget left", async () => {
    const terminal = '{"messages":[],"has_more":true,"stop_reason":"result_budget_exhausted"}';
    const outcome = await dispatchWith(async () => ({ llmResult: terminal, terminal: true }), 0);
    expect(outcome.status).toBe("ok");
    expect(outcome.toolMessage.content).toBe(terminal);
  });

  test("does not let a terminal result larger than the fixed size bypass the budget", async () => {
    const large = "z".repeat(FIXED_RESULT_TOKENS * 8);
    const outcome = await dispatchWith(async () => ({ llmResult: large, terminal: true }), 0);
    expect(outcome.resultTooLarge).toBe(true);
  });

  test("refuses multimodal parts whose estimate exceeds the budget", async () => {
    const outcome = await dispatchWith(
      async () => ({
        llmResult: [{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,AA" }],
      }),
      10,
    );
    expect(outcome.resultTooLarge).toBe(true);
  });

  test("keeps a file with its name and data when the budget fits", async () => {
    const parts = [
      {
        type: "input_file" as const,
        filename: "a.pdf",
        file_data: "data:application/pdf;base64,AA",
      },
    ];
    const outcome = await dispatchWith(
      async () => ({ llmResult: parts, render: { kind: "pdf" } }),
      estimateToolResultTokens(parts),
    );
    expect(outcome.status).toBe("ok");
    expect(outcome.render).toEqual({ kind: "pdf" });
    expect(outcome.toolMessage.content).toEqual(parts);
  });

  test("passes a video on when 40,000 tokens and the framing fit", async () => {
    const parts = [{ type: "input_video" as const, video_url: "data:video/mp4;base64,AA" }];
    const needed = estimateToolResultTokens(parts);
    expect(needed).toBe(40_008);
    const fits = await dispatchWith(async () => ({ llmResult: parts }), needed);
    expect(fits.status).toBe("ok");
    expect(fits.toolMessage.content).toEqual(parts);
    const over = await dispatchWith(async () => ({ llmResult: parts }), needed - 1);
    expect(over.resultTooLarge).toBe(true);
  });

  test("builds a fixed error for calls skipped after result_too_large", () => {
    const { dispatcher } = setup([]);
    const outcome = dispatcher.buildStoppedOutcome(makeCall({ id: "later" }));
    expect(outcome.status).toBe("error");
    expect(outcome.toolMessage).toEqual({
      role: "tool",
      tool_call_id: "later",
      content: '{"error":"client_tools_stopped","reason":"result_too_large"}',
    });
  });

  test("logs only sizes for a reply that can hold private data", async () => {
    const info = spyOn(logger, "info").mockImplementation(() => {});
    try {
      const registry = new ToolRegistry();
      registry.register(
        makeTool({
          handler: async (args) => {
            if ((args as { fail?: boolean }).fail) throw new Error("SECRET-ERROR");
            return { llmResult: "SECRET-RESULT" };
          },
        }),
      );
      const dispatcher = new ToolDispatcher(registry, false);
      const options = { ctx, frozenToolNames: new Set(["echo"]), requestId: "req-1" };
      const rawArguments = '{"q":"SECRET-ARGUMENT"}';
      await dispatcher.dispatch(makeCall({ rawArguments }), options);
      await dispatcher.dispatch(
        makeCall({ rawArguments: '{"q":"SECRET-ARGUMENT","fail":true}' }),
        options,
      );
      expect(info).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(info.mock.calls)).not.toContain("SECRET");
      expect(info.mock.calls[0]?.[1]).toMatchObject({
        name: "echo",
        status: "ok",
        args: { chars: rawArguments.length },
        result: { chars: "SECRET-RESULT".length },
      });
    } finally {
      info.mockRestore();
    }
  });
});
