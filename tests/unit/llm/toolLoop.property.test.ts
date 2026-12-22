import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import fc from "fast-check";
import type { ILLMClient } from "../../../src/llm/openrouter";
import { type IToolLoopUpdater, runToolLoop, type ToolLoopResult } from "../../../src/llm/toolLoop";
import { type IClientTool, ToolRegistry } from "../../../src/llm/tools/registry";
import type {
  ChatMessage,
  StreamChunk,
  StreamFinalResult,
  StreamHeartbeatChunk,
  StreamToolCallChunk,
} from "../../../src/types";

// Runs the real runToolLoop() and ToolDispatcher against a fake model, tool,
// and updater. fast-check's scheduler decides the order in which their pending
// promises settle, and a generated plan decides when the request is cancelled.
//
// The scheduler alone cannot produce a cancel and a settlement in the same
// microtask batch, because it lets dozens of microtasks run between two released
// tasks. The plan therefore names a moment at which a fake is called or is about to settle,
// and cancels a generated number of microtasks after it (0 is before the fake
// goes on).
//
// The loop's timeouts run on real timers and never fire here; the example tests
// in toolLoop.test.ts cover them.

/** One letter per call the loop makes, so that the whole protocol is one regular expression. */
const CALLS = {
  beginTurn: "B",
  request: "M",
  stageContent: "S",
  commitToolCalls: "C",
  beginToolBlock: "b",
  handler: "H",
  endToolBlock: "e",
  commitFinal: "F",
  abortTurn: "A",
} as const;
type Call = keyof typeof CALLS;

type ToolKind = "ok" | "fail" | "tooLarge";
type Ending = "stop" | "throw" | "disconnect";
type UpdaterBehaviour = "sync" | "async" | "throw" | "reject";
type Cancel =
  | { at: "never" }
  | { at: "task" }
  | { at: Call | "chunk"; moment: number; microtasks: number };

interface Scenario {
  /** The tools each turn calls before the last turn. */
  toolTurns: ToolKind[][];
  /** Chunks that precede the tool calls or the ending of every turn. */
  lead: ("text" | "heartbeat")[];
  ending: Ending;
  /** Used in turn, one per updater call. */
  updater: UpdaterBehaviour[];
  cancel: Cancel;
}

const scenarios: fc.Arbitrary<Scenario> = fc.record({
  // Three tool turns and the last one stay under MAX_TURNS.
  toolTurns: fc.array(
    fc.array(
      fc.oneof(
        { weight: 4, arbitrary: fc.constant<ToolKind>("ok") },
        { weight: 1, arbitrary: fc.constantFrom<ToolKind>("fail", "tooLarge") },
      ),
      { minLength: 1, maxLength: 3 },
    ),
    { maxLength: 3 },
  ),
  lead: fc.array(fc.constantFrom("text" as const, "heartbeat" as const), { maxLength: 2 }),
  ending: fc.constantFrom<Ending>("stop", "throw", "disconnect"),
  updater: fc.array(fc.constantFrom<UpdaterBehaviour>("sync", "async", "throw", "reject"), {
    minLength: 1,
    maxLength: 4,
  }),
  cancel: fc.oneof(
    { weight: 1, arbitrary: fc.constant<Cancel>({ at: "never" }) },
    { weight: 1, arbitrary: fc.constant<Cancel>({ at: "task" }) },
    {
      weight: 6,
      arbitrary: fc.record({
        at: fc.constantFrom(...(Object.keys(CALLS) as Call[]), "chunk" as const),
        // Each call has up to two moments, when it starts and when it settles.
        moment: fc.nat({ max: 5 }),
        microtasks: fc.nat({ max: 12 }),
      }),
    },
  ),
});

// Every turn that began is closed exactly once, content is staged only while a
// turn is open, and tools run only after their turn was committed.
const PROTOCOL = /^(BMS*C(bH?e)*)*(BMS*F|B(MS*)?A)?$/;

/** What the stop button promises never to start again. Content and the closing calls may follow it. */
const FORBIDDEN_AFTER_CANCEL: readonly Call[] = [
  "beginTurn",
  "request",
  "commitToolCalls",
  "beginToolBlock",
  "handler",
  "commitFinal",
];

/** Over the budget the loop uses when the model's context length is unknown, as it is here. */
const TOO_LARGE = "x".repeat(200_000);

interface Run {
  result: ToolLoopResult;
  calls: { call: Call; afterCancel: boolean }[];
  /** Call ids the handler ran for, in order. */
  handled: string[];
  /** The history each request carried. */
  requests: ChatMessage[][];
  cancelledBeforeReturn: boolean;
  /** Whether the updater call that closed the last turn settled before any cancel. */
  closedBeforeCancel: boolean;
  callsAfterReturn: number;
  /** Whether the loop, once cancelled, still waited for the model, the tool, or the updater. */
  waitedAfterCancel: boolean;
  /** Whether the loop, not cancelled, went on before an updater call had settled. */
  overtookUpdater: boolean;
  /** Whether a running handler's signal and the request's ever disagreed. */
  handlerMissedCancel: boolean;
}

/** Lets everything that needs no further release run to its end, however many microtasks it takes. */
function settleOthers(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function run(s: fc.Scheduler, scenario: Scenario): Promise<Run> {
  const { toolTurns, lead, ending, updater: behaviours, cancel } = scenario;
  const controller = new AbortController();
  const calls: Run["calls"] = [];
  const handled: Run["handled"] = [];
  const requests: Run["requests"] = [];
  let moments = 0;
  let closedBeforeCancel = false;
  let updating = false;
  let overtookUpdater = false;
  let handlerMissedCancel = false;

  async function cancelAfter(microtasks: number): Promise<void> {
    for (let i = 0; i < microtasks; i++) await undefined;
    controller.abort();
  }
  function moment(of: Call | "chunk"): void {
    if (cancel.at === of && moments++ === cancel.moment) void cancelAfter(cancel.microtasks);
  }
  function record(call: Call): void {
    calls.push({ call, afterCancel: controller.signal.aborted });
    if (updating && !controller.signal.aborted) overtookUpdater = true;
    moment(call);
  }
  async function settleLater(what: Call | "chunk"): Promise<void> {
    await s.schedule(Promise.resolve(), what);
    moment(what);
  }

  let updaterCalls = 0;
  function update(call: Call): void | Promise<void> {
    record(call);
    const closes = call === "commitFinal" || call === "abortTurn";
    const settled = (): void => {
      updating = false;
      if (closes) closedBeforeCancel = !controller.signal.aborted;
    };
    const behaviour = behaviours[updaterCalls++ % behaviours.length];
    if (behaviour === "sync" || behaviour === "throw") {
      settled();
      if (behaviour === "throw") throw new Error(`${call} threw`);
      return;
    }
    updating = true;
    return settleLater(call).then(() => {
      settled();
      if (behaviour === "reject") throw new Error(`${call} rejected`);
    });
  }
  const updater: IToolLoopUpdater = {
    beginTurn: () => update("beginTurn"),
    stageContent: () => update("stageContent"),
    commitTurn: (kind) => update(kind === "final" ? "commitFinal" : "commitToolCalls"),
    abortTurn: () => update("abortTurn"),
    beginToolBlock: () => update("beginToolBlock"),
    endToolBlock: () => update("endToolBlock"),
    // The scenarios stream no server tool items.
    beginServerToolBlock: () => {},
    endServerToolBlock: () => {},
  };

  const tool: IClientTool<{ id: string; kind: ToolKind }> = {
    name: "act",
    description: "Records that it ran.",
    parameters: { type: "object", properties: {} },
    isEnabled: () => true,
    validate: (args) => ({ ok: true, value: args as { id: string; kind: ToolKind } }),
    // Ignores the abort signal, as a tool that already reached Discord does.
    handler: async (args, _ctx, signal) => {
      handled.push(args.id);
      record("handler");
      await settleLater("handler");
      if (signal.aborted !== controller.signal.aborted) handlerMissedCancel = true;
      if (args.kind === "fail") throw new Error("tool failed");
      return { llmResult: args.kind === "tooLarge" ? TOO_LARGE : "done" };
    },
  };
  const registry = new ToolRegistry();
  registry.register(tool);

  /** A chunk that arrives when the scheduler lets it, or fails with the transport. */
  function arrival(signal: AbortSignal): Promise<void> {
    const aborted = new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return Promise.race([settleLater("chunk"), aborted]);
  }
  async function* stream(
    tools: ToolKind[] | undefined,
    turn: number,
    signal: AbortSignal,
  ): AsyncGenerator<
    StreamChunk | StreamHeartbeatChunk | StreamToolCallChunk | StreamFinalResult,
    void,
    void
  > {
    for (const chunk of lead) {
      await arrival(signal);
      yield chunk === "text" ? { content: "t", done: false } : { heartbeat: true, done: false };
    }
    for (const [index, kind] of (tools ?? []).entries()) {
      const id = callId(turn, index);
      await arrival(signal);
      yield {
        toolCall: { index, id, name: "act", argumentsDelta: JSON.stringify({ id, kind }) },
        done: false,
      };
    }
    if (tools === undefined && ending === "stop") {
      await arrival(signal);
      yield { content: "end", done: false };
    }
    await arrival(signal);
    if (tools === undefined && ending === "throw") throw new Error("stream failed");
    if (tools === undefined && ending === "disconnect") return;
    yield { done: true, fullText: "", finishReason: tools ? "tool_calls" : "stop" };
  }
  let turns = 0;
  const unused = async (): Promise<never> => {
    throw new Error("not used by the tool loop");
  };
  const llmClient: ILLMClient = {
    chat: unused,
    chatStream: (request, signal) => {
      record("request");
      requests.push(request.messages);
      const turn = turns++;
      // Like a model that obeys tool_choice, which the loop sets to "none" after `tooLarge`.
      const tools = request.tool_choice === "none" ? undefined : toolTurns[turn];
      return stream(tools, turn, signal ?? new AbortController().signal);
    },
    listModels: unused,
    listModelsWithPricing: unused,
    getCredits: unused,
    isRateLimited: () => false,
  };

  if (cancel.at === "task") void s.schedule(Promise.resolve(), "cancel").then(() => cancelAfter(0));
  let returned = false;
  let cancelledBeforeReturn = false;
  let callsAtReturn = 0;
  let waitedAfterCancel = false;
  const result = await s.waitFor(
    runToolLoop({
      llmClient,
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      registry,
      ctx: { guildId: "g", channelId: "c", userId: "u" },
      updater,
      signal: controller.signal,
      requestId: "r",
    }).then((value) => {
      returned = true;
      cancelledBeforeReturn = controller.signal.aborted;
      callsAtReturn = calls.length;
      return value;
    }),
    // Runs before each release. A cancelled loop must return without one.
    async (release) => {
      if (controller.signal.aborted && !returned) {
        await settleOthers();
        if (!returned) waitedAfterCancel = true;
      }
      await release();
    },
  );
  // Lets a handler and updater calls the loop stopped waiting for settle.
  await s.waitIdle();
  await settleOthers();
  return {
    result,
    calls,
    handled,
    requests,
    cancelledBeforeReturn,
    closedBeforeCancel,
    callsAfterReturn: calls.length - callsAtReturn,
    waitedAfterCancel,
    overtookUpdater,
    handlerMissedCancel,
  };
}

function callId(turn: number, index: number): string {
  return `call-${turn}-${index}`;
}

/** The tool calls in a history, turn by turn, beside the ids of the results that directly follow them. */
function exchanges(history: ChatMessage[]): { calls: string[]; results: string[] }[] {
  const turns: { calls: string[]; results: string[] }[] = [];
  for (const [i, message] of history.entries()) {
    if (message.role === "assistant" && message.tool_calls)
      turns.push({ calls: message.tool_calls.map((call) => call.id), results: [] });
    if (message.role !== "tool") continue;
    // A result that follows neither a call nor another result gets a turn of its
    // own, which no plan has.
    const before = history[i - 1];
    if (before?.role !== "tool" && !(before?.role === "assistant" && before.tool_calls))
      turns.push({ calls: [], results: [] });
    turns.at(-1)?.results.push(message.tool_call_id);
  }
  return turns;
}

beforeEach(() => {
  for (const level of ["info", "warn", "error"] as const)
    spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  mock.restore();
});

test("however the model, the tools, the updater, and a cancel interleave, the loop keeps its protocol", async () => {
  const statuses = new Set<ToolLoopResult["status"]>();

  await fc.assert(
    fc.asyncProperty(fc.scheduler(), scenarios, async (s, scenario) => {
      const r = await run(s, scenario);
      statuses.add(r.result.status);

      expect(r.calls.map(({ call }) => CALLS[call]).join("")).toMatch(PROTOCOL);
      expect(r.callsAfterReturn).toBe(0);
      expect(r.waitedAfterCancel).toBe(false);
      expect(r.overtookUpdater).toBe(false);
      expect(r.handlerMissedCancel).toBe(false);
      expect(
        r.calls.filter((c) => c.afterCancel && FORBIDDEN_AFTER_CANCEL.includes(c.call)),
      ).toEqual([]);

      // A cancel wins over the model's answer or failure until the turn's closing
      // call has settled. One that lands later can still be seen by the last check.
      const withoutCancel = scenario.ending === "stop" ? "final" : "error";
      if (!r.cancelledBeforeReturn) expect(r.result.status).toBe(withoutCancel);
      else if (!r.closedBeforeCancel) expect(r.result.status).toBe("cancelled");
      else expect(["cancelled", withoutCancel]).toContain(r.result.status);

      // The updater is told the same outcome as the caller.
      if (r.result.status !== "cancelled")
        expect(r.calls.at(-1)?.call).toBe(
          r.result.status === "final" ? "commitFinal" : "abortTurn",
        );

      // A result that does not fit the budget ends the tools: its turn is the last
      // with calls, and the calls after it are answered without running.
      const tooLargeTurn = scenario.toolTurns.findIndex((kinds) => kinds.includes("tooLarge"));
      const toolTurns =
        tooLargeTurn < 0 ? scenario.toolTurns : scenario.toolTurns.slice(0, tooLargeTurn + 1);
      const ids = toolTurns.map((kinds, turn) => kinds.map((_kind, index) => callId(turn, index)));
      const tooLarge = toolTurns.flat().indexOf("tooLarge");
      const runnable = tooLarge < 0 ? ids.flat() : ids.flat().slice(0, tooLarge + 1);

      // Every call has exactly one result, in order, in the returned history and
      // in each request, which the API would refuse otherwise.
      const answered = ids.map((calls) => ({ calls, results: calls }));
      const committed = r.calls.filter(({ call }) => call === "commitToolCalls").length;
      expect(exchanges(r.result.history)).toEqual(answered.slice(0, committed));
      for (const [turn, messages] of r.requests.entries())
        expect(exchanges(messages)).toEqual(answered.slice(0, turn));
      expect(r.handled).toEqual(runnable.slice(0, r.handled.length));
      if (!r.cancelledBeforeReturn) {
        expect(committed).toBe(answered.length);
        expect(r.handled).toHaveLength(runnable.length);
      }
    }),
    { numRuns: 3_000 },
  );

  expect([...statuses].sort()).toEqual(["cancelled", "error", "final"]);
  // About a second locally; bun's default of 5 seconds leaves a slow CI runner little room.
}, 30_000);
