import {
  BadRequestError,
  ContextLengthExceededError,
  ModelNotServedError,
  ModerationError,
  ToolProtocolError,
  WebSearchFailedError,
} from "../errors";
import type {
  AssistantChatMessage,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ChatPlugin,
  FunctionTool,
  ReasoningDisplayText,
  ResponsesReasoningItem,
  ServerTool,
  StreamChunk,
  StreamFinalResult,
  StreamHeartbeatChunk,
  StreamReasoningItemChunk,
  StreamServerToolChunk,
  StreamToolCallChunk,
  Tool,
  ToolChoice,
  WebFetchCall,
  WebSearchTrace,
} from "../types";
import { logger } from "../utils/logger";
import { estimateTextTokens } from "../utils/tokenEstimate";
import {
  CONTEXT_BUDGET_SAFETY_FACTOR,
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  estimateChatMessageTokens,
  estimateToolsTokens,
  FIXED_RESULT_TOKENS,
} from "./contextBudget";
import type { ILLMClient } from "./openrouter";
import { isPlainObject, MAX_TOOL_CALL_INDEX } from "./openrouter";
import {
  countFailedCommands,
  dropShellOutput,
  fitShellItems,
  normalizeShellItem,
  readFinishedStatus,
  SHELL_TOOL_TYPE,
  type ShellItem,
  shellItemBytes,
} from "./serverTools/shell";
import type { IToolContext, ToolRegistry, ToolRenderPayload } from "./tools/registry";
import type { INormalizedToolCall } from "./tools/toolHandler";
import { ToolDispatcher } from "./tools/toolHandler";
import { countFetchedPages, readWebFetchCall, WEB_FETCH_TOOL_TYPE } from "./tools/webFetch";

/** How one server tool run ended. `aborted` means its turn ended first. */
export type ServerToolOutcome =
  | { kind: "finished" }
  | { kind: "shell"; commands: number; failed: number }
  | { kind: "sandbox-failed" }
  | { kind: "unreadable" }
  | { kind: "aborted" };

/**
 * Streaming updater the loop drives for one assistant turn at a time. See
 * design "updater への content 反映" for the state machine this implements:
 * `beginTurn()` opens a turn, `stageContent()` reports the cumulative
 * (not delta) content as it streams in, and exactly one of `commitTurn()` /
 * `abortTurn()` closes it. `beginToolBlock()`/`endToolBlock()` bracket a
 * single tool dispatch and are independent of the turn state machine.
 * `beginServerToolBlock()`/`endServerToolBlock()` bracket one server tool run
 * inside a turn. `key` is `<turn>:<output_index>`, since a turn can hold
 * several runs and `output_index` restarts with every request. Every begun
 * block is ended before the turn is committed or aborted.
 *
 * Contract: after a successful `beginTurn()`, the loop calls `commitTurn()`
 * or `abortTurn()` exactly once before starting a new turn. If `beginTurn()`
 * itself was never called (e.g. the request was already cancelled), none of
 * these methods are called.
 * A throwing or rejecting updater method is logged and progression continues with the same commit or abort decision.
 * A slow/never-settling updater method also never stops progression: every
 * call is bounded by a race against the request cancel signal and a fixed
 * timeout (`UPDATER_CALL_TIMEOUT_MS`) — if the updater doesn't settle in
 * time the loop stops waiting on it (abandoning that render) and moves on.
 * The call is still always made; only the `await` is cut short.
 */
export interface IToolLoopUpdater {
  beginTurn(): void | Promise<void>;
  /** Cumulative content for the current assistant turn (not a delta). */
  stageContent(text: string): void | Promise<void>;
  commitTurn(kind: "tool_calls" | "final"): void | Promise<void>;
  abortTurn(reason: string): void | Promise<void>;
  beginToolBlock(name: string): void | Promise<void>;
  endToolBlock(name: string, render?: ToolRenderPayload): void | Promise<void>;
  beginServerToolBlock(key: string, type: string): void | Promise<void>;
  endServerToolBlock(key: string, type: string, outcome: ServerToolOutcome): void | Promise<void>;
}

type TurnUsage = NonNullable<ChatCompletionResponse["usage"]>;

/**
 * Sum of `StreamFinalResult.usage` across every turn. An optional field is
 * present only if at least one turn reported it: a field no turn reported is
 * "unknown", which a consumer must be able to tell apart from a reported 0.
 * `is_byok` is left out because a per-request flag has no meaningful sum.
 */
export type AggregatedUsage = Omit<TurnUsage, "is_byok">;

/**
 * Request fields never taken from `requestFields`. The loop builds all but the
 * last itself; `stop_server_tools_when` makes OpenRouter ignore `max_tool_calls`.
 */
const LOOP_OWNED_REQUEST_FIELDS = [
  "model",
  "messages",
  "plugins",
  "tools",
  "tool_choice",
  "max_tool_calls",
  "stop_server_tools_when",
] as const;
type LoopOwnedRequestField = (typeof LOOP_OWNED_REQUEST_FIELDS)[number];

/**
 * Request fields `runToolLoop()` does not build itself. Whatever a caller
 * puts here is sent on every turn's request (first request, re-request after
 * tool dispatch, and the forced-final turn alike).
 */
export type ToolLoopRequestFields = Omit<ChatCompletionRequest, LoopOwnedRequestField>;

/** The shell runs of one generation, whichever way it ended. */
export interface ShellRunRecord {
  containerId: string;
  /** Normalized items in the order they finished. */
  items: ShellItem[];
  /** Finished runs whose item failed validation. */
  unreadableCount: number;
  /** Finished runs left out by `MAX_SHELL_ITEMS` or `MAX_SHELL_ITEMS_BYTES`. */
  omittedCount: number;
  /** A turn failed or ended with a run unfinished, so commands may have run unreported or still be running. */
  aborted: boolean;
}

export type ToolLoopOutcome = {
  history: ChatMessage[];
  usage?: AggregatedUsage;
  model?: string;
  /** Absent when no shell command was requested. */
  shellRuns?: ShellRunRecord;
  /** Page fetches of every turn, a failed one's included. */
  webFetches?: WebFetchCall[];
} & (
  | {
      status: "final";
      text: string;
      finishReason: "stop" | "length" | "content_filter";
      provider?: string;
      webSearch?: WebSearchTrace;
      reasoningText?: ReasoningDisplayText;
      /** Set by the chat service when it answered again without web search after the search failed. */
      webSearchSkipped?: true;
    }
  | { status: "cancelled" }
  | { status: "error"; error: unknown }
);

interface ToolLoopAccounting {
  turnCount: number;
  costReportedTurnCount: number;
  /** A turn did not report `cache_write_tokens`, so the sum in `usage` is only a part. */
  cacheWritesUnknown?: true;
  model?: string;
  shellRuns?: ShellRunRecord;
  /** What is left of `IToolLoopParams.serverToolCallBudget`. */
  serverToolCallsLeft?: number;
  webFetches?: WebFetchCall[];
}

export type ToolLoopResult = ToolLoopOutcome & ToolLoopAccounting;

export interface IToolLoopParams {
  llmClient: Pick<ILLMClient, "chatStream">;
  model: string;
  /** Initial history. The caller's array is copied, never mutated. */
  messages: ChatMessage[];
  plugins?: ChatPlugin[];
  requestFields?: ToolLoopRequestFields;
  registry: ToolRegistry;
  /** Defaults to `new ToolDispatcher(registry)`. */
  dispatcher?: ToolDispatcher;
  serverTools?: ServerTool[];
  /** The container the shell tool in `serverTools` runs in; its items are checked against it. */
  shellContainerId?: string;
  /**
   * Server tool runs the loop may request, all server tools together, set for
   * a reply that is offered the shell. Once it is spent, only
   * `openrouter:datetime` stays, without a limit. Undefined sends no limit and
   * keeps every server tool on every turn, also after a failed one.
   */
  serverToolCallBudget?: number;
  ctx: IToolContext;
  updater: IToolLoopUpdater;
  /** Request-level cancellation (stop button). */
  signal?: AbortSignal;
  requestId: string;
  /**
   * The model's context length, from which the loop derives how much the
   * response's later turns may add to the history (see `ContextBudget`).
   * Absent or null when unknown, in which case a fixed budget is used.
   */
  contextLength?: number | null;
  /**
   * Test-only override of the idle/wall-clock/updater-call timeouts, so
   * tests don't have to wait out the real (minutes-long) production
   * defaults. Defaults to `STREAM_IDLE_TIMEOUT_MS` / `STREAM_WALL_TIMEOUT_MS`
   * / `UPDATER_CALL_TIMEOUT_MS`.
   */
  timeouts?: { idleMs?: number; wallMs?: number; updaterCallMs?: number };
}

export const MAX_TURNS = 5;
export const MAX_TOOL_CALLS_PER_TURN = 8;
/**
 * `serverToolCallBudget` of a reply that is offered the shell. The API's
 * `max_tool_calls` limits a single request, so each turn is sent what is left.
 * It is approximate: OpenRouter ran one call more than `max_tool_calls` allowed.
 */
export const SERVER_TOOL_CALL_BUDGET = 8;
/** Bounds on the shell items one loop keeps; the SSE frame limit bounds only one of them. */
export const MAX_SHELL_ITEMS = 16;
export const MAX_SHELL_ITEMS_BYTES = 1024 * 1024;
/** Hard cap on distinct (by index) tool calls accumulated within a single turn. */
export const MAX_DISTINCT_TOOL_CALLS_HARD_CAP = 32;
/** Max UTF-8 bytes held per turn: content + all calls' id/name/args combined. */
export const MAX_TURN_ACCUM_BYTES = 1_048_576;
/**
 * Fixed per-fragment structural overhead charged to a turn's accumulated
 * byte budget for every accepted tool_call delta fragment, on top of the
 * UTF-8 bytes of any id/name/argumentsDelta it carries. Without this, a
 * fragment whose only payload is an empty `argumentsDelta` costs 0 bytes and
 * an unbounded number of them could be accumulated; charging a flat cost per
 * fragment ensures fragment *count* is itself bounded by MAX_TURN_ACCUM_BYTES.
 */
export const TOOL_CALL_FRAGMENT_OVERHEAD_BYTES = 16;
/** Max gap between consecutive stream chunks before the turn is aborted. */
export const STREAM_IDLE_TIMEOUT_MS = 90_000;
/** Max wall-clock time to drain a single turn's stream. */
export const STREAM_WALL_TIMEOUT_MS = 600_000;
/** Max time to wait on a single updater callback before abandoning it and continuing the loop. */
export const UPDATER_CALL_TIMEOUT_MS = 10_000;
/**
 * Max time `runTurn()`'s cleanup waits on `iterator.return()` before
 * abandoning it. `chatStream()`'s own cleanup calls `reader.cancel()`
 * fire-and-forget (never awaited) specifically so its generator finalizes
 * promptly, but `iterator.return()` still only resolves once the generator
 * actually resumes and unwinds past its `finally` — which for a
 * pathologically slow/hung underlying stream implementation (or a future
 * regression of that fire-and-forget property) could still stall. This bound
 * ensures a single turn's cleanup can never hang the loop indefinitely.
 */
export const ITERATOR_CLEANUP_TIMEOUT_MS = 5_000;
/**
 * The assistant message of a turn that may call tools (its text, reasoning,
 * and call arguments) is counted only after the turn ends, so a turn is
 * allowed to call tools only while this much is still left on top of the
 * room for fixed-length results. A turn that writes more than this can push
 * the final request past the context; the loop then recovers from the
 * provider's `context_length_exceeded` once, or fails.
 */
export const ASSISTANT_TURN_ALLOWANCE_TOKENS = 2_048;
/**
 * Kept back from the tools so that the response can always finish: one
 * fixed-length result for every call a turn can accept (calls past
 * `MAX_TOOL_CALLS_PER_TURN` are not run but still get an error result), plus
 * the assistant turn allowance.
 */
export const FINISHING_RESERVE_TOKENS =
  MAX_DISTINCT_TOOL_CALLS_HARD_CAP * FIXED_RESULT_TOKENS + ASSISTANT_TURN_ALLOWANCE_TOKENS;
/** Replaces the previous turn's tool results when the provider rejects the request as too long. */
const CONTEXT_OVERFLOW_RESULT = '{"error":"result_dropped","reason":"context_overflow"}';
/**
 * Added to a final turn that is resent with `tool_choice:"auto"` after the
 * provider rejected `"none"`. Meta's endpoint for meta/muse-ember-1.1:free
 * answers that only `"auto"` is supported (2026-12-14), and the models API
 * does not show it: it lists `tool_choice` as supported there.
 *
 * Dropping `tools` without this message is not enough: that model then
 * repeated "still looking" until the output limit in 8 of 10 runs. With the
 * message none of 10 runs returned a tool call, whether `tools` was sent or
 * not, so the request keeps them.
 */
const ANSWER_NOW_MESSAGE: ChatMessage = {
  role: "system",
  content:
    "この応答で使えるツールの呼び出しは終わった。これ以上ツールを呼ばず、ここまでに得た情報だけで今すぐ利用者に答えること。分からなかったことは、分からなかったと書くこと。",
};

/**
 * Tokens the response may still add to the history. Decided once when the
 * loop starts: (context length - output reservation - first request) times
 * a safety factor. Every item appended to the history afterwards is charged
 * once, when it is appended.
 */
class ContextBudget {
  private shellTokens = 0;

  constructor(private remaining: number) {}

  /**
   * Charges the shell items of the next request in place of the last request's.
   * They are fitted together, so a new run can shorten the earlier ones.
   */
  chargeShellItems(items: readonly (ShellItem | undefined)[]): void {
    const tokens = items.reduce(
      (total, item) =>
        total + (item ? estimateChatMessageTokens({ role: "server_tool_item", item }) : 0),
      0,
    );
    this.remaining -= tokens - this.shellTokens;
    this.shellTokens = tokens;
  }

  charge(message: ChatMessage): void {
    this.remaining -= estimateChatMessageTokens(message);
  }

  /** What one tool result may use, leaving the finishing reserve untouched. */
  get forToolResult(): number {
    return Math.max(0, this.remaining - FINISHING_RESERVE_TOKENS);
  }

  /** True once the next turn must be the final answer. */
  get finishing(): boolean {
    return this.remaining < FINISHING_RESERVE_TOKENS;
  }
}

const utf8Encoder = new TextEncoder();
function byteLen(text: string): number {
  return utf8Encoder.encode(text).length;
}

type StreamYield =
  | StreamChunk
  | StreamToolCallChunk
  | StreamReasoningItemChunk
  | StreamServerToolChunk
  | StreamHeartbeatChunk
  | StreamFinalResult;

function isToolCallChunk(chunk: StreamYield): chunk is StreamToolCallChunk {
  return "toolCall" in chunk;
}

function isFinalResult(chunk: StreamYield): chunk is StreamFinalResult {
  return "fullText" in chunk;
}

function isHeartbeatChunk(chunk: StreamYield): chunk is StreamHeartbeatChunk {
  return "heartbeat" in chunk;
}

function isServerToolChunk(chunk: StreamYield): chunk is StreamServerToolChunk {
  return "serverTool" in chunk;
}

function isReasoningItemChunk(chunk: StreamYield): chunk is StreamReasoningItemChunk {
  return "reasoningItem" in chunk;
}

function reasoningItemDisplayText(item: ResponsesReasoningItem): string {
  const summary = item.summary
    .filter((part) => part.type === "summary_text")
    .map((part) => part.text);
  if (summary.length > 0) return summary.join("\n");
  return (item.content ?? [])
    .filter((part) => part.type === "reasoning_text")
    .map((part) => part.text)
    .join("\n");
}

function buildReasoningDisplayText(
  turns: readonly ResponsesReasoningItem[][],
): ReasoningDisplayText | undefined {
  const turnsWithItems = turns.filter((items) => items.length > 0).length;
  const blocks = turns.flatMap((items, index) => {
    const text = items
      .map(reasoningItemDisplayText)
      .filter((part) => part.length > 0)
      .join("\n");
    return text.length > 0 ? [{ turn: index + 1, text }] : [];
  });
  if (blocks.length === 0) return undefined;
  if (turnsWithItems > 1) {
    return blocks.map(({ turn, text }) => `## ターン ${turn}\n\n${text}`).join("\n\n");
  }
  return blocks.map(({ text }) => text).join("\n\n");
}

/**
 * Invokes a single updater callback without ever letting it stall protocol
 * progression. Never throws: a synchronous throw is caught and logged
 * immediately; an async rejection is caught via `.catch` (so it can never
 * surface as an unhandled rejection later) but is not necessarily awaited to
 * completion. The wait is raced against the request cancel signal and a
 * fixed `timeoutMs` — if neither the updater nor the request itself settles
 * in time, the loop stops waiting and moves on (abandoning that render). The
 * callback is always invoked; only the `await` on its result is bounded.
 */
async function invokeUpdater(
  fn: () => void | Promise<void>,
  requestSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<void> {
  let result: void | Promise<void>;
  try {
    result = fn();
  } catch (error) {
    logger.error("[toolLoop] updater callback threw", { error });
    return;
  }
  if (result === undefined) return; // synchronous updater: already complete

  const settled = Promise.resolve(result).catch((error) => {
    logger.error("[toolLoop] updater callback threw", { error });
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });

  let cancelListener: (() => void) | undefined;
  const cancelPromise = new Promise<void>((resolve) => {
    if (!requestSignal) return; // never resolves: nothing to race against
    cancelListener = () => resolve();
    requestSignal.addEventListener("abort", cancelListener);
    if (requestSignal.aborted) resolve();
  });

  try {
    await Promise.race([settled, timeoutPromise, cancelPromise]);
  } finally {
    clearTimeout(timer);
    if (cancelListener && requestSignal) {
      requestSignal.removeEventListener("abort", cancelListener);
    }
  }
}

async function decideCommit(
  updater: IToolLoopUpdater,
  kind: "tool_calls" | "final",
  requestSignal: AbortSignal | undefined,
  updaterCallMs: number,
): Promise<void> {
  await invokeUpdater(() => updater.commitTurn(kind), requestSignal, updaterCallMs);
}

async function decideAbort(
  updater: IToolLoopUpdater,
  reason: string,
  requestSignal: AbortSignal | undefined,
  updaterCallMs: number,
): Promise<void> {
  await invokeUpdater(() => updater.abortTurn(reason), requestSignal, updaterCallMs);
}

/**
 * Aborts the current turn via `decideAbort()` and, if the request was
 * cancelled while that bounded wait was in flight, returns `cancelled`
 * instead of the caller's prepared `error`. `abortTurn()` is never called
 * twice for the same turn here: `decideAbort()` itself is never skipped
 * (only the `await` on it may be cut short — see `invokeUpdater()`), so the
 * terminal abort decision has already been made exactly once by the time
 * this checks `requestSignal`; this only decides which `ToolLoopResult` to
 * surface. Without this recheck, a slow/hung `abortTurn()` that only settles
 * because the request was cancelled (not because the abort genuinely
 * completed) would still be reported as `status:"error"` even though the
 * stop button succeeded.
 */
async function abortToErrorOrCancelled(
  updater: IToolLoopUpdater,
  reason: string,
  requestSignal: AbortSignal | undefined,
  updaterCallMs: number,
  history: ChatMessage[],
  usage: AggregatedUsage | undefined,
  error: unknown,
): Promise<ToolLoopOutcome> {
  await decideAbort(updater, reason, requestSignal, updaterCallMs);
  if (requestSignal?.aborted) {
    return { status: "cancelled", history, usage };
  }
  return { status: "error", error, history, usage };
}

/**
 * Commits a "final" turn via `decideCommit()` and, if the request was
 * cancelled while that bounded wait was in flight, returns `cancelled`
 * instead of the caller's prepared `final` result. `abortTurn()` is
 * deliberately not called in that case: `commitTurn("final")` itself is
 * never skipped (only the `await` on it may be cut short — see
 * `invokeUpdater()`), so the turn's terminal commit/abort decision has
 * already been made exactly once; calling `abortTurn()` too would decide it
 * twice. The assistant message already pushed to `history` by the caller is
 * intentionally left in place — the stop button no longer promises "nothing
 * was said", only "nothing further will happen".
 */
async function commitFinalOrCancelled(
  updater: IToolLoopUpdater,
  requestSignal: AbortSignal | undefined,
  updaterCallMs: number,
  history: ChatMessage[],
  usage: AggregatedUsage | undefined,
  finalResult: Extract<ToolLoopOutcome, { status: "final" }>,
): Promise<ToolLoopOutcome> {
  await decideCommit(updater, "final", requestSignal, updaterCallMs);
  if (requestSignal?.aborted) {
    return { status: "cancelled", history, usage };
  }
  return finalResult;
}

/**
 * Adds `delta` to `previous`, but never lets the result become non-finite
 * (e.g. two `Number.MAX_VALUE`-scale token counts summing to `Infinity`).
 * `openrouter.ts`'s `assertValidUsage` bounds any *single* chunk's fields to
 * safe integers / non-negative finite numbers, but says nothing about their
 * *sum* across turns — a pair of individually-valid extreme values can still
 * overflow on aggregation. Usage is display-only metadata (see
 * `buildUsageDetailsText`), never something the response body's success
 * depends on, so an overflow here must degrade the number, not fail the
 * turn.
 * The loop logs a warning and preserves the previous value because capping it would misrepresent the total.
 *
 * `requireSafeInteger` additionally rejects a *finite but unsafe* sum (e.g.
 * `Number.MAX_SAFE_INTEGER + 2`, which is finite yet no longer represents an
 * exact integer). Token counts are inherently integral and are consumed
 * downstream as exact counts, so a rounded/imprecise sum is just as
 * misleading as a non-finite one — only `cost` (a monetary amount, not a
 * count) is exempt and keeps the plain finiteness check.
 */
function addFinite(
  previous: number,
  delta: number,
  field: string,
  requireSafeInteger = false,
): number {
  const sum = previous + delta;
  const valid = requireSafeInteger ? Number.isSafeInteger(sum) : Number.isFinite(sum);
  if (!valid) {
    logger.warn(
      `[toolLoop] usage aggregation for "${field}" overflowed to ` +
        `${requireSafeInteger ? "an unsafe" : "a non-finite"} value ` +
        `(${previous} + ${delta}); keeping the pre-addition total.`,
    );
    return previous;
  }
  return sum;
}

/**
 * Adds every key of `turn` that the turn actually reported onto `acc`,
 * leaving a key neither side has absent. Returns `undefined` when `turn` is
 * itself absent and nothing was accumulated before.
 */
function addReported<K extends string>(
  acc: Partial<Record<K, number>> | undefined,
  turn: Partial<Record<K, number>> | undefined,
  path: string,
  requireSafeInteger: boolean,
): Partial<Record<K, number>> | undefined {
  if (!turn) return acc;
  const base: Partial<Record<K, number>> = { ...acc };
  for (const key of Object.keys(turn) as K[]) {
    const value = turn[key];
    if (value === undefined) continue;
    base[key] = addFinite(base[key] ?? 0, value, `${path}.${key}`, requireSafeInteger);
  }
  return base;
}

export function addUsage(
  acc: AggregatedUsage | undefined,
  turn: ChatCompletionResponse["usage"] | undefined,
): AggregatedUsage | undefined {
  if (!turn) return acc;
  const base: AggregatedUsage = acc ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  base.prompt_tokens = addFinite(base.prompt_tokens, turn.prompt_tokens, "prompt_tokens", true);
  base.completion_tokens = addFinite(
    base.completion_tokens,
    turn.completion_tokens,
    "completion_tokens",
    true,
  );
  base.total_tokens = addFinite(base.total_tokens, turn.total_tokens, "total_tokens", true);
  if (turn.cost !== undefined) {
    base.cost = addFinite(base.cost ?? 0, turn.cost, "cost");
  }
  const details = [
    ["prompt_tokens_details", true],
    ["completion_tokens_details", true],
    ["cost_details", false],
    // `{}` (a server tool ran but reported no counters) still creates the
    // key: its presence is what distinguishes "ran" from "never ran".
    ["server_tool_use_details", true],
  ] as const;
  for (const [key, requireSafeInteger] of details) {
    const summed = addReported<string>(base[key], turn[key], key, requireSafeInteger);
    if (summed) base[key] = summed;
  }
  return base;
}

/**
 * Adds a finished shell run to `record` and logs it. The commands and their
 * output stay out of these entries: they are the user's data. An upstream
 * error that quotes the request can still log them (`openrouter.ts`).
 */
function recordShellItem(
  record: ShellRunRecord,
  rawItem: Record<string, unknown>,
  requestId: string,
): { outcome: ServerToolOutcome; kept?: ShellItem } {
  const { containerId } = record;
  const item = normalizeShellItem(rawItem, containerId);
  if (!item) {
    record.unreadableCount++;
    logger.warn("[toolLoop] shell item failed validation", {
      requestId,
      containerId,
      status: readFinishedStatus(rawItem.status) ?? "unrecognized",
    });
    return { outcome: { kind: "unreadable" } };
  }
  const executed = "output" in item;
  logger.info("[toolLoop] shell run finished", {
    requestId,
    containerId,
    status: item.status,
    commands: item.action?.commands.length ?? 0,
    ...(executed && {
      exitCodes: item.output.map(({ outcome }) =>
        outcome.type === "exit" ? outcome.exit_code : outcome.type,
      ),
      outputBytes: item.output.reduce(
        (total, { stdout, stderr }) => total + byteLen(stdout) + byteLen(stderr),
        0,
      ),
    }),
  });
  const outcome: ServerToolOutcome = executed
    ? { kind: "shell", commands: item.action.commands.length, failed: countFailedCommands(item) }
    : { kind: "sandbox-failed" };
  const keptBytes = record.items.reduce((total, kept) => total + shellItemBytes(kept), 0);
  if (
    record.items.length >= MAX_SHELL_ITEMS ||
    keptBytes + shellItemBytes(item) > MAX_SHELL_ITEMS_BYTES
  ) {
    record.omittedCount++;
    return { outcome };
  }
  record.items.push(item);
  return { outcome, kept: item };
}

/** Which server tools' items a turn has received. */
interface ServerToolsSeen {
  any: boolean;
  /** Anything but a search, which only `tool_calls_requested` counts. */
  requested: boolean;
  search: boolean;
}

/**
 * Server tool runs of a completed turn, or undefined when they are unknown,
 * which spends all that was allowed.
 *
 * OpenRouter leaves `server_tool_use_details` out when no server tool ran (two
 * models, 2026-12-22), so usage without it counts as none unless a run was seen.
 */
function countServerToolCalls(
  final: StreamFinalResult,
  seen: ServerToolsSeen,
  searchesCountApart: boolean,
): number | undefined {
  if (!final.usage) return undefined;
  // Citations are a search's results, so they show one even without its item.
  const searched = seen.search || final.webSearch !== undefined;
  const details = final.usage.server_tool_use_details;
  if (!details) return seen.any || searched ? undefined : 0;
  const {
    tool_calls_requested: requested,
    tool_calls_executed: executed,
    web_search_requests: searches,
  } = details;
  if (!searchesCountApart) return requested;
  if (requested === undefined && (seen.requested || executed || searches === undefined))
    return undefined;
  if (searches === undefined && searched) return undefined;
  return (requested ?? 0) + (searches ?? 0);
}

/** A shell item to resend, with the index in the history of its turn's assistant message. */
interface ResentShellItem {
  assistantIndex: number;
  item: ShellItem;
}

/**
 * The history as sent: each turn's shell items go after its reasoning and
 * before its function calls. They are kept out of the history itself, which
 * the caller gets back and which outlives the container.
 */
function withShellItems(
  history: readonly ChatMessage[],
  resent: readonly ResentShellItem[],
): ChatMessage[] {
  if (resent.length === 0) return [...history];
  const fitted = fitShellItems(resent.map(({ item }) => item));
  return history.flatMap((message, index): ChatMessage[] => {
    const items = resent.flatMap(({ assistantIndex }, position): ChatMessage[] => {
      const item = fitted[position];
      return assistantIndex === index && item ? [{ role: "server_tool_item", item }] : [];
    });
    if (items.length === 0 || message.role !== "assistant") return [message];
    const { reasoningItems, ...rest } = message;
    return [
      ...(reasoningItems ? [{ role: "assistant" as const, content: null, reasoningItems }] : []),
      ...items,
      rest,
    ];
  });
}

interface AccumulatedCall {
  index: number;
  id?: string;
  name?: string;
  argsParts: string[];
}

/**
 * `usage` on the non-`completed` variants is the last usage observed via a
 * heartbeat chunk during this turn (see `runTurn()`'s `lastHeartbeatUsage`).
 * OpenRouter sends the turn's usage on `response.completed`, immediately
 * before `[DONE]`, which `openrouter.ts` yields as a heartbeat — so a
 * cancel/timeout/guard-violation/transport-error that lands after that
 * event but before the terminal `StreamFinalResult` would otherwise lose
 * usage the turn already paid for. `completed` never needs this: its usage
 * comes from `final.usage`, the same underlying value.
 */
type TurnOutcome =
  | {
      kind: "completed";
      final: StreamFinalResult;
      content: string;
      calls: Map<number, AccumulatedCall>;
      reasoningItems: ResponsesReasoningItem[];
    }
  | { kind: "cancelled"; usage?: ChatCompletionResponse["usage"] }
  | { kind: "timeout"; usage?: ChatCompletionResponse["usage"] }
  | { kind: "guard-violation"; message: string; usage?: ChatCompletionResponse["usage"] }
  | {
      kind: "transport-error";
      error: unknown;
      /** The response had begun, so a server tool can have run. */
      streamed: boolean;
      usage?: ChatCompletionResponse["usage"];
    };

interface RunTurnParams {
  llmClient: Pick<ILLMClient, "chatStream">;
  request: ChatCompletionRequest;
  requestSignal: AbortSignal | undefined;
  idleMs: number;
  wallMs: number;
  onContent: (fullContentSoFar: string) => void | Promise<void>;
  onGeneratedOutput: () => void;
  onServerTool: (event: StreamServerToolChunk["serverTool"]) => Promise<void>;
}

/**
 * Drains one turn's stream, accumulating content/tool_call deltas and
 * enforcing idle/wall-clock timeouts and the per-turn accumulation
 * guardrails. Never throws — every failure mode maps to a `TurnOutcome`
 * variant so the caller can classify cancel > timeout > other deterministically.
 */
async function runTurn(params: RunTurnParams): Promise<TurnOutcome> {
  const {
    llmClient,
    request,
    requestSignal,
    idleMs,
    wallMs,
    onContent,
    onGeneratedOutput,
    onServerTool,
  } = params;

  const transportController = new AbortController();
  const combinedSignal = requestSignal
    ? AbortSignal.any([requestSignal, transportController.signal])
    : transportController.signal;

  // Obtained inside the try below (not here) so a synchronous throw from
  // `chatStream()` itself — e.g. a client implementation that validates its
  // arguments eagerly rather than deferring to the generator body — is
  // caught and classified instead of propagating out of `runTurn()` as a
  // rejection (see the `catch` below and its comment).
  let iterator: AsyncGenerator<StreamYield, void, void> | undefined;

  let content = "";
  const calls = new Map<number, AccumulatedCall>();
  const reasoningItems: ResponsesReasoningItem[] = [];
  let accumBytes = 0;
  // Last usage observed via a heartbeat chunk this turn (see the
  // `TurnOutcome` doc comment for why this exists): the usage on
  // `response.completed` arrives as a heartbeat, one or more frames
  // before the terminal `StreamFinalResult` — a cancel/timeout/
  // guard-violation/transport-error landing in that gap must not lose it.
  let lastHeartbeatUsage: ChatCompletionResponse["usage"] | undefined;
  let streamed = false;

  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let requestAbortListener: (() => void) | undefined;
  let wallExpired = false;
  let cancelled = false;

  // Armed once per turn (race-safe: listener attached, then `aborted`
  // rechecked synchronously) — mirrors the pattern in toolHandler.ts.
  const cancelPromise = new Promise<void>((resolve) => {
    if (!requestSignal) return; // never resolves: nothing to race against
    requestAbortListener = () => {
      cancelled = true;
      resolve();
    };
    requestSignal.addEventListener("abort", requestAbortListener);
    if (requestSignal.aborted) {
      cancelled = true;
      resolve();
    }
  });

  const wallPromise = new Promise<void>((resolve) => {
    wallTimer = setTimeout(() => {
      wallExpired = true;
      resolve();
    }, wallMs);
  });

  try {
    iterator = llmClient.chatStream(request, combinedSignal);
    while (true) {
      let idleExpired = false;
      const idlePromise = new Promise<void>((resolve) => {
        idleTimer = setTimeout(() => {
          idleExpired = true;
          resolve();
        }, idleMs);
      });

      // Never let the race itself reject: a raw `iterator.next()` promise
      // participating in Promise.race would make `await Promise.race(...)`
      // throw whenever it wins by rejecting, short-circuiting past the
      // `cancelled` check below and turning a same-tick cancel+throw race
      // into an uncaught rejection instead of a classified TurnOutcome
      // (design "stream の throw と cancel が同時 → cancel 優先"; also
      // required by "reject はプログラマ/不変条件違反のみ" — a transport
      // rejection must become `status:'error'`, not an exception). Wrapping
      // it into an always-resolving settlement lets us pick the race winner
      // without ever awaiting a rejected promise.
      const nextSettled: Promise<
        | {
            ok: true;
            step: IteratorResult<StreamYield, void>;
          }
        | { ok: false; error: unknown }
      > = iterator.next().then(
        (step) => ({ ok: true, step }),
        (error) => ({ ok: false, error }),
      );
      await Promise.race([nextSettled, idlePromise, wallPromise, cancelPromise]);
      clearTimeout(idleTimer);

      // Priority: request cancel > timeout (idle or wall) > stream result.
      // Decided by rechecking state, not by which promise "won" the race —
      // cancel and a stream rejection can settle in the same microtask
      // batch, and cancel must win regardless of settlement order.
      if (cancelled) {
        transportController.abort();
        return { kind: "cancelled", usage: lastHeartbeatUsage };
      }
      if (wallExpired || idleExpired) {
        transportController.abort();
        return { kind: "timeout", usage: lastHeartbeatUsage };
      }

      // Neither cancel nor timeout fired, so the race settled via the
      // stream (nextSettled is guaranteed resolved at this point).
      const settlement = await nextSettled;
      if (!settlement.ok) {
        // A reject racing a cancel is classified as cancel (design "stream
        // の throw と cancel が同時 → cancel 優先").
        if (requestSignal?.aborted) {
          return { kind: "cancelled", usage: lastHeartbeatUsage };
        }
        return {
          kind: "transport-error",
          error: settlement.error,
          streamed,
          usage: lastHeartbeatUsage,
        };
      }
      const step = settlement.step;

      if (step.done) {
        // Generator ended without ever yielding a terminal StreamFinalResult:
        // treated the same as a mid-stream disconnect.
        return {
          kind: "transport-error",
          error: new ToolProtocolError("Stream ended without a final result."),
          streamed,
          usage: lastHeartbeatUsage,
        };
      }

      const chunk = step.value;
      streamed = true;
      if (isFinalResult(chunk)) {
        return { kind: "completed", final: chunk, content, calls, reasoningItems };
      }

      if (isHeartbeatChunk(chunk)) {
        // No data to accumulate or stage — looping back to `while (true)`
        // re-arms `idlePromise`/`idleTimer` from scratch, which is exactly
        // the "reset the idle timer" behavior a heartbeat-only lull needs:
        // a stream sending nothing but keep-alive comments must not be
        // mistaken for a stalled one. A heartbeat carrying `usage` (see
        // `StreamHeartbeatChunk`'s doc comment) updates `lastHeartbeatUsage`
        // so it survives into a subsequent cancel/timeout/error outcome.
        if (chunk.usage !== undefined) {
          lastHeartbeatUsage = chunk.usage;
        }
        continue;
      }

      // Not generated output: a turn that failed with nothing but such an item
      // has never been counted as one whose cost is missing from the footer.
      if (!isServerToolChunk(chunk) || chunk.serverTool.phase !== "seen") onGeneratedOutput();
      if (isServerToolChunk(chunk)) {
        // Not charged to `accumBytes`: the run is over on OpenRouter's side,
        // and failing the turn for its size would lose the answer about it.
        await safeCall(() => onServerTool(chunk.serverTool));
        continue;
      }

      if (isReasoningItemChunk(chunk)) {
        // Charged like content: each item is under the per-frame limit, but
        // many of them would otherwise grow the turn (and reasoning.md)
        // without bound.
        // Defence in depth: once charged, the content and tool_call guards
        // below also trip on the next fragment; the test pins the charge.
        const itemBytes = byteLen(JSON.stringify(chunk.reasoningItem));
        if (accumBytes + itemBytes > MAX_TURN_ACCUM_BYTES) {
          transportController.abort();
          return {
            kind: "guard-violation",
            message: "Turn accumulation exceeded the maximum byte budget.",
            usage: lastHeartbeatUsage,
          };
        }
        accumBytes += itemBytes;
        reasoningItems.push(chunk.reasoningItem);
        continue;
      }

      if (isToolCallChunk(chunk)) {
        const delta = chunk.toolCall;

        // Defense in depth: `OpenRouterClient` already validates `index` at
        // the wire (see `MAX_TOOL_CALL_INDEX` in openrouter.ts), but `ILLMClient`
        // is an interface any implementation can satisfy — a different client
        // that skips that validation must not be able to hand this loop
        // `index:-1`, a fractional index, or an unsafe-integer index and have
        // it reach the `Map<number, AccumulatedCall>` below, where a
        // non-safe-integer key can silently collide with another index and a
        // negative/fractional one has no defined accumulation slot at all.
        if (
          !Number.isSafeInteger(delta.index) ||
          delta.index < 0 ||
          delta.index > MAX_TOOL_CALL_INDEX
        ) {
          transportController.abort();
          return {
            kind: "guard-violation",
            message: `invalid tool_call index: ${delta.index}`,
            usage: lastHeartbeatUsage,
          };
        }

        const existingCall = calls.get(delta.index);
        if (!existingCall && calls.size >= MAX_DISTINCT_TOOL_CALLS_HARD_CAP) {
          transportController.abort();
          return {
            kind: "guard-violation",
            message: "Too many distinct tool calls accumulated in a single turn.",
            usage: lastHeartbeatUsage,
          };
        }

        // A later fragment at an already-seen index carrying a *different*
        // id/name than the one already recorded is a malformed/adversarial
        // stream, not a benign resend: silently keeping the first value (as a
        // plain "only record the first" accumulator would) risks executing
        // the call under a name/id the model never actually settled on. A
        // resend of the *same* value is still ignored below (willSetId/
        // willSetName only fire once per field), so this only rejects a
        // genuine mismatch.
        if (existingCall) {
          if (
            delta.id !== undefined &&
            existingCall.id !== undefined &&
            delta.id !== existingCall.id
          ) {
            transportController.abort();
            return {
              kind: "guard-violation",
              message:
                `Conflicting tool_call id at index ${delta.index}: ` +
                `"${existingCall.id}" then "${delta.id}".`,
              usage: lastHeartbeatUsage,
            };
          }
          if (
            delta.name !== undefined &&
            existingCall.name !== undefined &&
            delta.name !== existingCall.name
          ) {
            transportController.abort();
            return {
              kind: "guard-violation",
              message:
                `Conflicting tool_call name at index ${delta.index}: ` +
                `"${existingCall.name}" then "${delta.name}".`,
              usage: lastHeartbeatUsage,
            };
          }
        }

        // Computed (and budget-checked) *before* any mutation of `calls`/
        // `accumBytes`, so a fragment that would push the turn over budget is
        // rejected outright rather than partially applied first and only
        // then discovered to be over budget (design "byte ガードは蓄積/
        // staging の前に評価する" — the guard must gate acceptance, not just
        // detect overflow after the fact).
        // Charged for every accepted fragment regardless of payload, so a
        // stream of otherwise-free (empty-argumentsDelta) fragments still
        // accumulates bytes and eventually trips the MAX_TURN_ACCUM_BYTES
        // guard below instead of growing `argsParts` unbounded.
        let additionalBytes = TOOL_CALL_FRAGMENT_OVERHEAD_BYTES;
        const willSetId = delta.id !== undefined && existingCall?.id === undefined;
        const willSetName = delta.name !== undefined && existingCall?.name === undefined;
        if (willSetId) additionalBytes += byteLen(delta.id as string);
        if (willSetName) additionalBytes += byteLen(delta.name as string);
        const hasArgsDelta = delta.argumentsDelta !== undefined && delta.argumentsDelta.length > 0;
        if (hasArgsDelta) additionalBytes += byteLen(delta.argumentsDelta as string);

        if (accumBytes + additionalBytes > MAX_TURN_ACCUM_BYTES) {
          transportController.abort();
          return {
            kind: "guard-violation",
            message: "Turn accumulation exceeded the maximum byte budget.",
            usage: lastHeartbeatUsage,
          };
        }

        const call = existingCall ?? { index: delta.index, argsParts: [] };
        if (!existingCall) calls.set(delta.index, call);
        accumBytes += additionalBytes;
        if (willSetId) call.id = delta.id;
        if (willSetName) call.name = delta.name;
        if (hasArgsDelta) call.argsParts.push(delta.argumentsDelta as string);
      } else {
        // Same "check before mutate" ordering as the tool_call branch above:
        // a chunk that would push the turn over budget must never reach
        // `content`/`onContent` (which stages it to Discord) in the first
        // place, even if the chunk itself is individually under the limit.
        const chunkBytes = byteLen(chunk.content);
        if (accumBytes + chunkBytes > MAX_TURN_ACCUM_BYTES) {
          transportController.abort();
          return {
            kind: "guard-violation",
            message: "Turn accumulation exceeded the maximum byte budget.",
            usage: lastHeartbeatUsage,
          };
        }
        accumBytes += chunkBytes;
        content += chunk.content;
        await safeCall(() => onContent(content));
      }
    }
  } catch (error) {
    // A synchronous throw here (most plausibly from the `chatStream()` call
    // itself, before any iterator was even obtained) previously escaped
    // `runTurn()` entirely and rejected `runToolLoop()` — breaking the
    // documented "never reject" contract and, for a turn where `beginTurn()`
    // had already been called, skipping the terminal commit/abort decision
    // the loop otherwise always makes exactly once. Classifying it as
    // `transport-error` instead routes it through the same `decideAbort()` +
    // `status:"error"` path as a mid-stream transport rejection.
    return { kind: "transport-error", error, streamed, usage: lastHeartbeatUsage };
  } finally {
    clearTimeout(wallTimer);
    clearTimeout(idleTimer);
    if (requestAbortListener && requestSignal) {
      requestSignal.removeEventListener("abort", requestAbortListener);
    }
    // Every exit path above (completed/cancelled/timeout/guard-violation/
    // transport-error) must finalize `iterator` here, not just abort the
    // transport: `chatStream()`'s own `finally` (which releases/cancels the
    // response body reader) only runs once the generator itself resumes and
    // unwinds, which for an async generator only happens via a `next()`/
    // `return()` call reaching it — never merely by the caller stopping
    // consumption. Aborting first ensures a `reader.read()` the generator is
    // suspended on rejects promptly, so the queued `return()` below can
    // actually resolve instead of hanging forever. `iterator` can still be
    // `undefined` here if `chatStream()` itself threw synchronously before
    // ever producing one.
    transportController.abort();
    if (iterator) {
      await boundedIteratorReturn(iterator);
    }
  }
}

/**
 * Calls `iterator.return()` to finalize the stream generator, bounded by a
 * fixed `ITERATOR_CLEANUP_TIMEOUT_MS` race: if `return()` doesn't settle in
 * time, this function returns anyway and the call is abandoned (left to
 * settle — or never settle — on its own). Without this bound, a
 * pathologically slow/hung generator finalize would stall every future turn
 * of the loop (this `await` sits in `runTurn()`'s `finally`, which every exit
 * path passes through) even though `chatStream()`'s own cleanup no longer
 * awaits its `reader.cancel()`. The timer is always cleared so an abandoned
 * (losing) race never leaks a pending timeout.
 */
async function boundedIteratorReturn(
  iterator: AsyncGenerator<StreamYield, void, void>,
): Promise<void> {
  const returnSettled = (async () => {
    try {
      await iterator.return?.(undefined);
    } catch {
      // The generator's cleanup throwing must not override this turn's
      // already-decided outcome.
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ITERATOR_CLEANUP_TIMEOUT_MS);
  });

  try {
    await Promise.race([returnSettled, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Wraps a caller-supplied side-effecting callback so it can never break stream draining. */
async function safeCall(fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    logger.error("[toolLoop] onContent callback threw", { error });
  }
}

type NormalizeResult = { ok: true; calls: INormalizedToolCall[] } | { ok: false; reason: string };

/**
 * Normalizes accumulated `tool_calls` deltas (design step 4 / "正規化"):
 * drop calls with a missing/empty `function.name` (warn), assign a
 * synthetic id to calls missing an id or repeating one already seen, sort by
 * numeric index, and flag the tail beyond `maxPerTurn` with a
 * `precomputedError` so the dispatcher turns it into an error result instead
 * of executing it.
 */
function normalizeToolCalls(
  calls: Map<number, AccumulatedCall>,
  maxPerTurn: number,
): NormalizeResult {
  const sorted = [...calls.values()].sort((a, b) => a.index - b.index);

  const withNames = sorted.filter((call) => {
    const hasName = call.name !== undefined && call.name.trim().length > 0;
    if (!hasName) {
      console.warn(`[toolLoop] dropping tool call at index ${call.index}: missing function.name`);
    }
    return hasName;
  });

  if (withNames.length === 0) {
    return {
      ok: false,
      reason:
        sorted.length === 0
          ? 'finish_reason was "tool_calls" but no tool call fragments were accumulated.'
          : "All accumulated tool calls were dropped due to a missing function name.",
    };
  }

  const seenIds = new Set<string>();
  const normalized = withNames.map((call, i): INormalizedToolCall => {
    let id = call.id;
    if (id === undefined || id.length === 0 || seenIds.has(id)) {
      id = `synthetic-${crypto.randomUUID()}`;
    }
    seenIds.add(id);
    return {
      index: call.index,
      id,
      // Safe: `withNames` was filtered to entries with a non-empty name.
      name: call.name as string,
      rawArguments: call.argsParts.join(""),
      ...(i >= maxPerTurn && { precomputedError: "too many tool calls in one turn" }),
    };
  });

  return { ok: true, calls: normalized };
}

interface DispatchCallsParams {
  budget: ContextBudget;
  normalizedCalls: INormalizedToolCall[];
  dispatcher: ToolDispatcher;
  ctx: IToolContext;
  requestSignal: AbortSignal | undefined;
  frozenToolNames: ReadonlySet<string>;
  requestId: string;
  updater: IToolLoopUpdater;
  history: ChatMessage[];
  updaterCallMs: number;
}

/**
 * Sequentially dispatches normalized calls, pushing each `role:"tool"`
 * result to `history` as it completes and charging it to `budget`. If the
 * request is cancelled before or during a call, every remaining
 * (not-yet-started) call — and the in-flight one, if the dispatcher itself
 * reports `cancelled` — is filled with a bounded cancellation result, and no
 * further calls are attempted. Once a result comes back `result_too_large`,
 * the remaining calls get a fixed error without running (`stopped`).
 */
async function dispatchCalls(
  params: DispatchCallsParams,
): Promise<{ cancelled: boolean; stopped: boolean }> {
  const {
    budget,
    normalizedCalls,
    dispatcher,
    ctx,
    requestSignal,
    frozenToolNames,
    requestId,
    updater,
    history,
    updaterCallMs,
  } = params;
  let stopped = false;

  for (let i = 0; i < normalizedCalls.length; i++) {
    const call = normalizedCalls[i];
    if (!call) continue;

    if (requestSignal?.aborted) {
      for (let j = i; j < normalizedCalls.length; j++) {
        const remaining = normalizedCalls[j];
        if (!remaining) continue;
        const cancelled = dispatcher.buildCancelledOutcome(remaining);
        dispatcher.logCall(remaining, cancelled, requestId, 0);
        history.push(cancelled.toolMessage);
      }
      return { cancelled: true, stopped };
    }

    if (stopped) {
      const stoppedOutcome = dispatcher.buildStoppedOutcome(call);
      dispatcher.logCall(call, stoppedOutcome, requestId, 0);
      const stoppedMessage = stoppedOutcome.toolMessage;
      history.push(stoppedMessage);
      budget.charge(stoppedMessage);
      continue;
    }

    await invokeUpdater(() => updater.beginToolBlock(call.name), requestSignal, updaterCallMs);
    // The result is sent with its call id, which the tool cannot shrink.
    const resultBudgetTokens = Math.max(0, budget.forToolResult - estimateTextTokens(call.id));
    const outcome = await dispatcher.dispatch(call, {
      ctx: { ...ctx, resultBudgetTokens },
      requestSignal,
      frozenToolNames,
      requestId,
    });
    history.push(outcome.toolMessage);
    budget.charge(outcome.toolMessage);
    if (outcome.resultTooLarge) stopped = true;
    await invokeUpdater(
      () => updater.endToolBlock(call.name, outcome.render),
      requestSignal,
      updaterCallMs,
    );

    if (outcome.status === "cancelled") {
      for (let j = i + 1; j < normalizedCalls.length; j++) {
        const remaining = normalizedCalls[j];
        if (!remaining) continue;
        const cancelled = dispatcher.buildCancelledOutcome(remaining);
        dispatcher.logCall(remaining, cancelled, requestId, 0);
        history.push(cancelled.toolMessage);
      }
      return { cancelled: true, stopped };
    }
  }

  return { cancelled: false, stopped };
}

/**
 * Runs the client tool-calling protocol loop against `llmClient`: builds the
 * (frozen) combined `tools` array once, streams each assistant turn,
 * normalizes and sequentially dispatches any `tool_calls`, and repeats up to
 * `MAX_TURNS`. A turn is sent with `tool_choice:"none"` when it is the last
 * one, when the context budget is down to the finishing reserve, after a
 * `result_too_large`, and when recovering from a context overflow. If the
 * provider rejects that turn, it is resent once with `tool_choice:"auto"`
 * and `ANSWER_NOW_MESSAGE`; a client tool call there is not run either. If no
 * endpoint can serve a turn whose history holds encrypted reasoning, that
 * turn is resent once without the reasoning items. Any of these resends leaves
 * out the page fetch tool once a page was read. See
 * `docs/changes/tool-calling-foundation/design.md` for the full protocol
 * this implements.
 */
export async function runToolLoop(params: IToolLoopParams): Promise<ToolLoopResult> {
  const accounting: ToolLoopAccounting = {
    turnCount: 0,
    costReportedTurnCount: 0,
    serverToolCallsLeft: params.serverToolCallBudget,
  };
  const outcome = await runTurns(params, accounting);
  if (accounting.shellRuns) {
    logger.info("[toolLoop] shell runs of the response", {
      requestId: params.requestId,
      containerId: accounting.shellRuns.containerId,
      status: outcome.status,
      serverToolCost: outcome.usage?.cost_details?.server_tool_cost,
    });
  }
  return { ...outcome, ...accounting };
}

async function runTurns(
  params: IToolLoopParams,
  accounting: ToolLoopAccounting,
): Promise<ToolLoopOutcome> {
  const {
    llmClient,
    model,
    plugins,
    requestFields,
    registry,
    ctx,
    updater,
    signal: requestSignal,
    requestId,
  } = params;
  const dispatcher = params.dispatcher ?? new ToolDispatcher(registry);
  const serverTools = params.serverTools ?? [];
  const idleMs = params.timeouts?.idleMs ?? STREAM_IDLE_TIMEOUT_MS;
  const wallMs = params.timeouts?.wallMs ?? STREAM_WALL_TIMEOUT_MS;
  const updaterCallMs = params.timeouts?.updaterCallMs ?? UPDATER_CALL_TIMEOUT_MS;

  const history: ChatMessage[] = [...params.messages];

  // Mirrors the per-turn abort check further down (before `beginTurn()` for
  // turn 1), but must happen here too: `registry.buildTools(ctx)` below runs
  // arbitrary per-tool `isEnabled()` code before any turn is opened, so an
  // already-cancelled request must short-circuit before that call is even
  // made rather than rely on it succeeding.
  if (requestSignal?.aborted) {
    return { status: "cancelled", history };
  }

  // Frozen once for the whole loop (design step 1): re-authorization at
  // dispatch time is handled by ToolDispatcher re-evaluating `isEnabled`,
  // not by rebuilding this snapshot. `isEnabled()` is per-tool user/tool
  // code, not something this loop controls — a throw here happens before
  // `beginTurn()` for turn 1 is ever called, so there is no open turn to
  // abort and no updater call to make; it is reported directly as an error.
  let clientTools: FunctionTool[];
  try {
    clientTools = registry.buildTools(ctx);
  } catch (error) {
    return { status: "error", error, history };
  }

  const outputReservation =
    typeof requestFields?.max_output_tokens === "number"
      ? requestFields.max_output_tokens
      : DEFAULT_MAX_OUTPUT_TOKENS;
  const firstRequestTokens =
    history.reduce((total, message) => total + estimateChatMessageTokens(message), 0) +
    estimateToolsTokens([...clientTools, ...serverTools]);
  const budget = new ContextBudget(
    params.contextLength != null && params.contextLength > 0
      ? Math.floor(
          (params.contextLength - outputReservation - firstRequestTokens) *
            CONTEXT_BUDGET_SAFETY_FACTOR,
        )
      : DEFAULT_CONTEXT_BUDGET_TOKENS,
  );
  // Offering the client tools with no room for a single result would only
  // let the model spend a turn on calls that come back empty.
  if (clientTools.length > 0 && budget.finishing) {
    console.info("[toolLoop] context budget too small for client tools; not offering them");
    clientTools = [];
  }
  const frozenToolNames = new Set(clientTools.map((t) => t.function.name));
  // Deep-cloned so the frozen snapshot is structurally independent of
  // `registry`/`serverTools` state from this point on: `clientTools` carries
  // each tool's `parameters` object by reference, and a tool handler (or any
  // other code) mutating that object during turn 1's dispatch must not change
  // what gets resent on turn 2+ — the "毎ターン同一の凍結 tools を再送する"
  // contract requires the snapshot taken here to never change again, except
  // for `dropFetchToolOnceUsed()` below. A clone
  // failure (a non-structured-cloneable value somewhere in a tool's
  // parameters, e.g. a function) is reported the same way as a
  // `buildTools()` throw above: no turn has been opened yet, so there is
  // nothing to abort.
  let tools: Tool[];
  try {
    tools = structuredClone<Tool[]>([...clientTools, ...serverTools]);
  } catch (error) {
    return { status: "error", error, history };
  }
  // `openrouter:datetime` outlives the budget: it has no charge of its own, and
  // Gemini rejects a turn that follows an image when the request holds no
  // server tool (`DATETIME_SERVER_TOOL` in chatService.ts).
  const unbudgetedTools = tools.filter(
    ({ type }) => type === "function" || type === "openrouter:datetime",
  );
  // A failed turn's pages are lost, so a resend that still offered the tool
  // could fetch, and bill, them again.
  const dropFetchToolOnceUsed = (): void => {
    if (countFetchedPages(accounting.webFetches) > 0) {
      tools = tools.filter(({ type }) => type !== WEB_FETCH_TOOL_TYPE);
    }
  };

  // The type already excludes the loop-owned fields, but an object with extra
  // keys still satisfies it structurally. Spreading alone would not be enough:
  // the loop *omits* `plugins`/`tools`/`tool_choice` in some requests, and an
  // omitted key overwrites nothing — a smuggled `tools` would reach the API in
  // a turn the loop treats as tool-less.
  const passthroughFields: Record<string, unknown> = { ...requestFields };
  for (const key of LOOP_OWNED_REQUEST_FIELDS) delete passthroughFields[key];

  let aggregatedUsage: AggregatedUsage | undefined;
  // Last non-`undefined` model/provider observed across every turn's final
  // chunk so far (not just the most recent turn's). A turn's `StreamFinalResult`
  // is allowed to omit `model`/`provider` (see `openrouter.ts`'s `state.lastModel`/
  // `lastProvider`, only set `if (chunk.model)` / `if (chunk.provider)`), and the
  // design requires the loop's own result to reflect whatever was observed
  // across the whole tool-calling conversation, not just whichever turn
  // happened to finish last.
  let lastObservedProvider: string | undefined;
  // Every turn's server-side searches, in order, for the final result only:
  // a cancelled or failed reply shows no search results.
  let webSearch: WebSearchTrace | undefined;
  const reasoningTurns: ResponsesReasoningItem[][] = [];
  let clientToolsStopped = false;
  // Where the tool results of the previous turn start in `history`, while
  // they are the last thing appended; the context-overflow recovery
  // replaces them.
  let lastToolResultsStart: number | undefined;
  let recovering = false;

  // Set once a final turn sent with `tool_choice:"none"` was rejected.
  let noneRejected = false;

  // Set once a turn was resent without the earlier turns' reasoning items.
  let reasoningDropped = false;

  // A provider's own search is reported in `web_search_requests` alone, while
  // the other engines' searches are in `tool_calls_requested` as well
  // (openapi.json). `auto` can be either and is counted as if it were native.
  const searchesCountApart = serverTools.some(
    ({ type, parameters }) =>
      type === "openrouter:web_search" &&
      isPlainObject(parameters) &&
      (parameters.engine === "native" || parameters.engine === "auto"),
  );
  const resentShellItems: ResentShellItem[] = [];

  // None of the recovery turn after a context overflow, the resend of a
  // rejected final turn, and the resend without reasoning items counts
  // toward MAX_TURNS.
  for (
    let turn = 1;
    turn <= MAX_TURNS + (recovering ? 1 : 0) + (noneRejected ? 1 : 0) + (reasoningDropped ? 1 : 0);
    turn++
  ) {
    // Covers both "before the first request" and "before the next model
    // request after a turn's tool dispatch" — in both cases `beginTurn()`
    // for the *new* turn has not been called yet, so no updater call is made.
    if (requestSignal?.aborted) {
      return { status: "cancelled", history, usage: aggregatedUsage };
    }

    const finalTurn =
      turn >= MAX_TURNS + (reasoningDropped ? 1 : 0) ||
      recovering ||
      clientToolsStopped ||
      (frozenToolNames.size > 0 && budget.finishing);
    const toolChoice: ToolChoice = finalTurn && !noneRejected ? "none" : "auto";
    const callsLeft = accounting.serverToolCallsLeft;
    const offeredTools = callsLeft === 0 ? unbudgetedTools : tools;
    const callsAllowed = serverTools.length > 0 && callsLeft ? callsLeft : undefined;
    const messages = withShellItems(history, resentShellItems);
    const request: ChatCompletionRequest = {
      ...passthroughFields,
      model,
      messages: noneRejected ? [...messages, ANSWER_NOW_MESSAGE] : messages,
      ...(plugins && { plugins }),
      ...(offeredTools.length > 0 && { tools: offeredTools, tool_choice: toolChoice }),
      ...(callsAllowed !== undefined && { max_tool_calls: callsAllowed }),
    };

    await invokeUpdater(() => updater.beginTurn(), requestSignal, updaterCallMs);

    // `beginTurn()`'s bounded wait (like every `invokeUpdater()` call) can be
    // cut short by the request cancelling mid-wait. Unlike the `aborted`
    // check above (before `beginTurn()` was called, so no turn is open yet),
    // a cancel observed here means `beginTurn()` *was* already called, so the
    // turn must still be closed via `abortTurn()` before returning —
    // otherwise the model stream would start for a turn the loop is about to
    // report as cancelled, and the updater's beginTurn/commit-or-abort
    // contract would be violated (a begun turn left with no terminal call).
    if (requestSignal?.aborted) {
      await decideAbort(updater, "request cancelled", requestSignal, updaterCallMs);
      return { status: "cancelled", history, usage: aggregatedUsage };
    }

    let textReceived = false;
    let generatedOutput = false;
    const serverToolsSeen: ServerToolsSeen = { any: false, requested: false, search: false };
    const openServerTools = new Map<number, string>();
    const turnShellItems: ShellItem[] = [];
    const shellRecord = (type: string): ShellRunRecord | undefined => {
      if (type !== SHELL_TOOL_TYPE || params.shellContainerId === undefined) return undefined;
      accounting.shellRuns ??= {
        containerId: params.shellContainerId,
        items: [],
        unreadableCount: 0,
        omittedCount: 0,
        aborted: false,
      };
      return accounting.shellRuns;
    };
    const endServerTool = (
      index: number,
      type: string,
      outcome: ServerToolOutcome,
    ): Promise<void> =>
      invokeUpdater(
        () => updater.endServerToolBlock(`${turn}:${index}`, type, outcome),
        requestSignal,
        updaterCallMs,
      );
    const turnResult = await runTurn({
      llmClient,
      request,
      requestSignal,
      idleMs,
      wallMs,
      onContent: (full) => {
        textReceived = true;
        return invokeUpdater(() => updater.stageContent(full), requestSignal, updaterCallMs);
      },
      onGeneratedOutput: () => {
        generatedOutput = true;
      },
      onServerTool: async (event) => {
        serverToolsSeen.any = true;
        // The second is a provider's own search (openapi.json, `OutputItems`).
        if (event.type === "openrouter:web_search" || event.type === "web_search_call") {
          serverToolsSeen.search = true;
        } else {
          serverToolsSeen.requested = true;
        }
        if (event.phase === "seen") return;
        const { index, type } = event;
        // Kept from the updater, which shows nothing for it: a begun block
        // counts as shown, and `chatService.ts` would then not answer again
        // after a failure that leaves the fetch tool out.
        if (type === WEB_FETCH_TOOL_TYPE) {
          const call = event.phase === "finished" ? readWebFetchCall(event.item) : undefined;
          if (call) accounting.webFetches = [...(accounting.webFetches ?? []), call];
          return;
        }
        const record = shellRecord(type);
        if (event.phase === "started") {
          openServerTools.set(index, type);
          await invokeUpdater(
            () => updater.beginServerToolBlock(`${turn}:${index}`, type),
            requestSignal,
            updaterCallMs,
          );
          return;
        }
        openServerTools.delete(index);
        const recorded = record && recordShellItem(record, event.item, requestId);
        if (recorded?.kept) turnShellItems.push(recorded.kept);
        await endServerTool(index, type, recorded?.outcome ?? { kind: "finished" });
      },
    });
    for (const [index, type] of openServerTools) {
      const record = shellRecord(type);
      if (record) record.aborted = true;
      // After a stop, an edit started here would compete with the page that shows it.
      if (!requestSignal?.aborted) await endServerTool(index, type, { kind: "aborted" });
    }
    const turnUsage = turnResult.kind === "completed" ? turnResult.final.usage : turnResult.usage;
    aggregatedUsage = addUsage(aggregatedUsage, turnUsage);
    // Offering the tools again after a run would repeat the same shell commands,
    // and what a stream says before it fails need not tell that they ran. Only a
    // request refused before its stream began is known to have run nothing.
    const rejected =
      turnResult.kind === "transport-error" &&
      (turnResult.error instanceof BadRequestError ||
        turnResult.error instanceof ModerationError) &&
      !turnResult.streamed;
    if (callsAllowed !== undefined && !rejected) {
      const used =
        turnResult.kind === "completed" &&
        countServerToolCalls(turnResult.final, serverToolsSeen, searchesCountApart);
      accounting.serverToolCallsLeft =
        typeof used === "number" ? Math.max(0, callsAllowed - used) : 0;
      // A run this turn never reported can have changed the files of the earlier ones.
      if (turnResult.kind !== "completed" && accounting.shellRuns) {
        accounting.shellRuns.aborted = true;
      }
    }
    // A failed server tool can incur charges before returning any usage or generated output.
    if (
      turnResult.kind === "completed" ||
      turnUsage !== undefined ||
      generatedOutput ||
      (turnResult.kind === "transport-error" && turnResult.error instanceof WebSearchFailedError)
    ) {
      accounting.turnCount++;
    }
    if (Number.isFinite(turnUsage?.cost)) accounting.costReportedTurnCount++;
    // A request refused before any output is resent, not a turn of its own.
    const refused =
      turnResult.kind === "transport-error" &&
      turnUsage === undefined &&
      !generatedOutput &&
      (turnResult.error instanceof BadRequestError ||
        turnResult.error instanceof ModelNotServedError);
    if (!refused && turnUsage?.prompt_tokens_details?.cache_write_tokens === undefined) {
      accounting.cacheWritesUnknown = true;
    }
    if (turnResult.kind === "completed" && turnResult.final.model !== undefined) {
      accounting.model = turnResult.final.model;
    }

    // `runTurn()`'s own cleanup (`boundedIteratorReturn`, bounded by
    // `ITERATOR_CLEANUP_TIMEOUT_MS`) runs in its `finally` after a terminal
    // chunk is already decided, so a cancel can land there — after the turn
    // is internally `kind:"completed"` — without ever being observed by the
    // cancel check inside `runTurn()`'s own loop. Rechecking here, before
    // branching on `turnResult.kind`, ensures a cancel that arrives during
    // that cleanup window still ends the turn as cancelled instead of
    // committing/returning a "final" the stop button already reports as
    // succeeded. This subsumes the `kind === "cancelled"` branch below (that
    // branch's cancel implies `requestSignal.aborted` too), which is kept as
    // defense in depth — `abortTurn()` is idempotent for the loop's "decide
    // the turn's outcome exactly once" contract.
    if (requestSignal?.aborted) {
      await decideAbort(updater, "request cancelled", requestSignal, updaterCallMs);
      return { status: "cancelled", history, usage: aggregatedUsage };
    }

    if (turnResult.kind === "cancelled") {
      await decideAbort(updater, "request cancelled", requestSignal, updaterCallMs);
      return { status: "cancelled", history, usage: aggregatedUsage };
    }

    if (turnResult.kind === "timeout") {
      return await abortToErrorOrCancelled(
        updater,
        "stream timed out",
        requestSignal,
        updaterCallMs,
        history,
        aggregatedUsage,
        new ToolProtocolError("Tool loop turn timed out waiting for the model stream."),
      );
    }

    if (turnResult.kind === "guard-violation") {
      return await abortToErrorOrCancelled(
        updater,
        turnResult.message,
        requestSignal,
        updaterCallMs,
        history,
        aggregatedUsage,
        new ToolProtocolError(turnResult.message),
      );
    }

    if (turnResult.kind === "transport-error") {
      // Only a rejection after tool results were appended is recovered: the
      // first request has nothing the loop added, and a second overflow means
      // dropping the results was not enough. The tools' own state for the
      // dropped results (messages marked shown, attachments marked loaded)
      // is left as is; no tool runs again, so it never shows.
      if (
        turnResult.error instanceof ContextLengthExceededError &&
        !recovering &&
        lastToolResultsStart !== undefined
      ) {
        for (let index = lastToolResultsStart; index < history.length; index++) {
          const message = history[index];
          if (message?.role === "tool") {
            history[index] = { ...message, content: CONTEXT_OVERFLOW_RESULT };
          }
        }
        for (const entry of resentShellItems) entry.item = dropShellOutput(entry.item);
        console.warn(
          "[toolLoop] context length exceeded; dropping the last tool results and resending",
        );
        await decideAbort(updater, "context length exceeded", requestSignal, updaterCallMs);
        if (requestSignal?.aborted) {
          return { status: "cancelled", history, usage: aggregatedUsage };
        }
        recovering = true;
        dropFetchToolOnceUsed();
        continue;
      }
      // Any other 400 on a `tool_choice:"none"` turn is resent once, whatever
      // its message says: with a server tool in the request OpenRouter
      // replaces the provider's reason with a generic one. A 400 that comes
      // after text is not a rejected request, and resending would clear it.
      if (
        turnResult.error instanceof BadRequestError &&
        !(turnResult.error instanceof ContextLengthExceededError) &&
        request.tool_choice === "none" &&
        !textReceived
      ) {
        console.warn('[toolLoop] final turn rejected; resending with tool_choice "auto"');
        await decideAbort(updater, "final turn rejected", requestSignal, updaterCallMs);
        if (requestSignal?.aborted) {
          return { status: "cancelled", history, usage: aggregatedUsage };
        }
        noneRejected = true;
        dropFetchToolOnceUsed();
        continue;
      }
      // OpenRouter routes a request that carries encrypted reasoning only to
      // the endpoint that wrote it, and answers 404 when that endpoint does
      // not take an input a tool has added since (meta/muse-ember-1.1 on
      // Google takes no PDF, on Meta it does; 2026-12-19). Without the
      // reasoning every endpoint of the model is open again. It is not left
      // out from the start because the model loses its earlier reasoning.
      if (
        turnResult.error instanceof ModelNotServedError &&
        !reasoningDropped &&
        !textReceived &&
        history.some(
          (message) =>
            message.role === "assistant" &&
            message.reasoningItems?.some((item) => typeof item.encrypted_content === "string"),
        )
      ) {
        for (const [index, message] of history.entries()) {
          if (message.role !== "assistant" || !message.reasoningItems) continue;
          const { reasoningItems: _dropped, ...rest } = message;
          history[index] = rest;
        }
        console.warn("[toolLoop] no endpoint for the turn; resending without reasoning items");
        await decideAbort(updater, "no endpoint for the turn", requestSignal, updaterCallMs);
        if (requestSignal?.aborted) {
          return { status: "cancelled", history, usage: aggregatedUsage };
        }
        reasoningDropped = true;
        dropFetchToolOnceUsed();
        continue;
      }
      return await abortToErrorOrCancelled(
        updater,
        "stream error",
        requestSignal,
        updaterCallMs,
        history,
        aggregatedUsage,
        turnResult.error,
      );
    }

    const { final, content, calls, reasoningItems } = turnResult;
    reasoningTurns.push(reasoningItems);
    const reasoningText = buildReasoningDisplayText(reasoningTurns);
    if (final.webSearch) {
      webSearch = {
        calls: [...(webSearch?.calls ?? []), ...final.webSearch.calls],
        results: [...(webSearch?.results ?? []), ...final.webSearch.results],
      };
    }
    if (final.provider !== undefined) lastObservedProvider = final.provider;
    const hasToolFragments = calls.size > 0;
    const finishReason = final.finishReason;

    // No tools were offered in this turn's request (frozen combined `tools`
    // is empty, so `tools`/`tool_choice` were omitted entirely — see
    // `tools.length` above). A model that still emits tool_call fragments or a
    // terminal `finish_reason:"tool_calls"` here is hallucinating a call
    // against an empty registry; letting it through would either dispatch a
    // "not offered" result and start another model request (breaking the
    // documented single-request equivalence for an empty registry) or, once
    // Fix 3 above is trusted, be silently absorbed. Fail the turn outright
    // instead, with no further model request.
    //
    // Server tools do not count as "offered" here: they run inside OpenRouter
    // and never come back as a function call, so a call against a
    // server-tool-only request is the same hallucination. Letting it through
    // would dispatch a "not offered" result and resend the server tools,
    // multiplying their per-request `max_uses` budget (web search is billed
    // per search).
    if (frozenToolNames.size === 0 && (hasToolFragments || finishReason === "tool_calls")) {
      return await abortToErrorOrCancelled(
        updater,
        "tool_calls received but no tools were offered",
        requestSignal,
        updaterCallMs,
        history,
        aggregatedUsage,
        new ToolProtocolError(
          "Model attempted a tool call but no tools were offered to it in this request.",
        ),
      );
    }

    if (finishReason === undefined || finishReason === null) {
      return await abortToErrorOrCancelled(
        updater,
        "stream ended without a terminal finish_reason",
        requestSignal,
        updaterCallMs,
        history,
        aggregatedUsage,
        new ToolProtocolError(
          "Stream ended without a terminal finish_reason (disconnect or missing terminal chunk).",
        ),
      );
    }

    if (finishReason === "tool_calls") {
      if (finalTurn) {
        // 最終ターンは tool_choice:"none" (断られた後の再送では ANSWER_NOW_MESSAGE) で送るが、従わずに tool を呼ぶモデルがある。
        // その要求は通せない一方、本文を書いていればそれが利用者への答えになる。
        // 捨てるとエラー表示だけが残り、ここまでの tool の往復も無駄になる。
        // ここは正規化 (normalizeToolCalls) より前なので、断片が 0 件や関数名の欠けた
        // tool_calls も本文があれば答えとして返す。最終ターンの要求はどのみち実行しないので、
        // 壊れた要求の形を理由に本文を捨てる必要はない。
        if (content.length > 0) {
          history.push({ role: "assistant", content });
          return await commitFinalOrCancelled(
            updater,
            requestSignal,
            updaterCallMs,
            history,
            aggregatedUsage,
            {
              status: "final",
              text: content,
              finishReason: "stop",
              history,
              usage: aggregatedUsage,
              provider: lastObservedProvider,
              ...(webSearch && { webSearch }),
              ...(reasoningText !== undefined && { reasoningText }),
            },
          );
        }
        return await abortToErrorOrCancelled(
          updater,
          "model returned tool_calls on the final turn",
          requestSignal,
          updaterCallMs,
          history,
          aggregatedUsage,
          new ToolProtocolError(
            noneRejected
              ? 'Model returned "tool_calls" on a final turn resent with tool_choice:"auto".'
              : 'Model returned "tool_calls" on a final turn despite tool_choice:"none".',
          ),
        );
      }

      const normalizeResult = normalizeToolCalls(calls, MAX_TOOL_CALLS_PER_TURN);
      if (!normalizeResult.ok) {
        return await abortToErrorOrCancelled(
          updater,
          normalizeResult.reason,
          requestSignal,
          updaterCallMs,
          history,
          aggregatedUsage,
          new ToolProtocolError(normalizeResult.reason),
        );
      }
      const normalizedCalls = normalizeResult.calls;

      const assistantMessage: AssistantChatMessage = {
        role: "assistant",
        content: content.length > 0 ? content : null,
        tool_calls: normalizedCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.rawArguments },
        })),
        ...(reasoningItems.length > 0 && { reasoningItems }),
      };
      for (const item of turnShellItems) {
        resentShellItems.push({ assistantIndex: history.length, item });
      }
      budget.chargeShellItems(fitShellItems(resentShellItems.map(({ item }) => item)));
      history.push(assistantMessage);
      budget.charge(assistantMessage);
      await decideCommit(updater, "tool_calls", requestSignal, updaterCallMs);

      const resultsStart = history.length;
      const dispatchOutcome = await dispatchCalls({
        budget,
        normalizedCalls,
        dispatcher,
        ctx,
        requestSignal,
        frozenToolNames,
        requestId,
        updater,
        history,
        updaterCallMs,
      });

      if (dispatchOutcome.cancelled) {
        return { status: "cancelled", history, usage: aggregatedUsage };
      }
      if (dispatchOutcome.stopped) clientToolsStopped = true;
      lastToolResultsStart = resultsStart;

      continue;
    }

    if (finishReason === "stop") {
      if (hasToolFragments) {
        return await abortToErrorOrCancelled(
          updater,
          'received tool_call fragments with finish_reason "stop"',
          requestSignal,
          updaterCallMs,
          history,
          aggregatedUsage,
          new ToolProtocolError('Received tool_call fragments with finish_reason "stop".'),
        );
      }
      if (content.length === 0 && !ctx.images?.hasImages()) {
        return await abortToErrorOrCancelled(
          updater,
          "empty response",
          requestSignal,
          updaterCallMs,
          history,
          aggregatedUsage,
          new ToolProtocolError(
            "The model returned an empty response (no content, no tool calls).",
          ),
        );
      }
      history.push({ role: "assistant", content });
      return await commitFinalOrCancelled(
        updater,
        requestSignal,
        updaterCallMs,
        history,
        aggregatedUsage,
        {
          status: "final",
          text: content,
          finishReason: "stop",
          history,
          usage: aggregatedUsage,
          provider: lastObservedProvider,
          ...(webSearch && { webSearch }),
          ...(reasoningText !== undefined && { reasoningText }),
        },
      );
    }

    if (finishReason === "length" || finishReason === "content_filter") {
      // As above, the text of a final turn is the answer whatever call came with it.
      if (hasToolFragments && !(finalTurn && content.length > 0)) {
        return await abortToErrorOrCancelled(
          updater,
          `received tool_call fragments with finish_reason "${finishReason}"`,
          requestSignal,
          updaterCallMs,
          history,
          aggregatedUsage,
          new ToolProtocolError(
            `Received tool_call fragments with finish_reason "${finishReason}".`,
          ),
        );
      }
      if (content.length === 0 && !ctx.images?.hasImages()) {
        return await abortToErrorOrCancelled(
          updater,
          "empty response",
          requestSignal,
          updaterCallMs,
          history,
          aggregatedUsage,
          new ToolProtocolError(
            "The model returned an empty response (no content, no tool calls).",
          ),
        );
      }
      history.push({ role: "assistant", content });
      return await commitFinalOrCancelled(
        updater,
        requestSignal,
        updaterCallMs,
        history,
        aggregatedUsage,
        {
          status: "final",
          text: content,
          finishReason,
          history,
          usage: aggregatedUsage,
          provider: lastObservedProvider,
          ...(webSearch && { webSearch }),
          ...(reasoningText !== undefined && { reasoningText }),
        },
      );
    }

    if (finishReason === "error") {
      return await abortToErrorOrCancelled(
        updater,
        'model reported finish_reason "error"',
        requestSignal,
        updaterCallMs,
        history,
        aggregatedUsage,
        new ToolProtocolError('Stream finished with finish_reason "error".'),
      );
    }

    // Unknown non-null finish_reason: never treated as an implicit completion.
    return await abortToErrorOrCancelled(
      updater,
      `unknown finish_reason: "${finishReason}"`,
      requestSignal,
      updaterCallMs,
      history,
      aggregatedUsage,
      new ToolProtocolError(`Unknown finish_reason: "${finishReason}".`),
    );
  }

  // Unreachable: every branch above either `return`s or `continue`s, and
  // `continue` only happens on a turn that is not final (whose successor is
  // within the bound), to enter the one recovery turn, to enter the one
  // resend of a rejected final turn, or to enter the one resend without
  // reasoning items, and the last three each extend the bound by one. Kept
  // for type-safety.
  throw new ToolProtocolError("Tool loop exited without producing a result.");
}
