import {
  cutToBudget,
  measureTextBudget,
  type TextBudget,
  ZERO_TEXT_BUDGET,
} from "./chatContainerBuilder";
import { breakFences, codeBlock, codeSpan } from "./codeBlock";
import { ellipsizeUtf16 } from "./message";
import { revealInvisible } from "./visibleText";

/** One call of a tool of an MCP server that ran without a confirmation. */
export interface UsedToolCall {
  /** `<server>/<tool>`, as text to show. */
  name: string;
  args: Record<string, unknown>;
  /** What came back, or why nothing did. */
  result: string;
}

/** One foldable item below the reasoning. */
export interface UsedToolItem {
  /** Plain text for Discord, and visible while the item is closed. */
  label: string;
  text: string;
}

/** Discord's limit on the items of a Collapsible, less one for the reasoning. */
export const MAX_USED_TOOL_ITEMS = 9;
const MAX_LABEL_CHARS = 100;
const MAX_ARGS_CHARS = 500;
const MAX_RESULT_CHARS = 1_000;
/** Room kept on the first page, so that a long answer or reasoning leaves every call some. */
const TOOLS_RESERVE: TextBudget = { chars: 1_000, bytes: 3_000 };

function showArguments(args: Record<string, unknown>): string {
  // The indent grows with the square of the depth, so long arguments stay on one line.
  const line = JSON.stringify(args);
  return line.length > MAX_ARGS_CHARS ? line : JSON.stringify(args, null, 2);
}

function toShown(text: string, maxChars: number): string {
  // A text of the server can be long, so it is cut before the rest of the work on it.
  const start = ellipsizeUtf16(text, maxChars);
  return cutToBudget(breakFences(revealInvisible(start, { keepNewlines: true })), {
    chars: maxChars,
    bytes: Number.POSITIVE_INFINITY,
  });
}

function buildItem({ name, args, result }: UsedToolCall, room: TextBudget): UsedToolItem {
  const label = ellipsizeUtf16(name, MAX_LABEL_CHARS);
  const frame = (shownArgs: string, shownResult: string): string =>
    `${label === name ? "" : `${codeSpan(name)}\n`}引数\n${codeBlock(shownArgs, "json")}\n結果\n${codeBlock(shownResult)}`;
  const wholeArgs = toShown(showArguments(args), MAX_ARGS_CHARS);
  const wholeResult = toShown(result, MAX_RESULT_CHARS);
  const whole = frame(wholeArgs, wholeResult);
  const { chars, bytes } = measureTextBudget(whole);
  if (chars <= room.chars && bytes <= room.bytes) return { label, text: whole };
  const empty = measureTextBudget(frame(" ", " "));
  const inner: TextBudget = { chars: room.chars - empty.chars, bytes: room.bytes - empty.bytes };
  // Too little for a character of each: the label still names the tool.
  if (inner.chars < 10 || inner.bytes < 30) return { label, text: "…" };
  const argsSize = measureTextBudget(wholeArgs);
  // The result is cut first, and long arguments leave it half of the room.
  const shownResult = cutToBudget(wholeResult, {
    chars: Math.max(inner.chars - argsSize.chars, Math.floor(inner.chars / 2)),
    bytes: Math.max(inner.bytes - argsSize.bytes, Math.floor(inner.bytes / 2)),
  });
  const resultSize = measureTextBudget(shownResult);
  const shownArgs = cutToBudget(wholeArgs, {
    chars: inner.chars - resultSize.chars,
    bytes: inner.bytes - resultSize.bytes,
  });
  return { label, text: frame(shownArgs, shownResult) };
}

/** An item for every call, whose texts together fit `room`; the calls past the limit share the last one. */
export function buildUsedToolItems(
  calls: readonly UsedToolCall[],
  room: TextBudget,
): UsedToolItem[] {
  const separate =
    calls.length > MAX_USED_TOOL_ITEMS ? calls.slice(0, MAX_USED_TOOL_ITEMS - 1) : calls;
  const rest = calls.slice(separate.length);
  let left = room;
  const deduct = (item: UsedToolItem): void => {
    const { chars, bytes } = measureTextBudget(item.text);
    left = { chars: left.chars - chars, bytes: left.bytes - bytes };
  };
  const restItem: UsedToolItem | undefined =
    rest.length > 0
      ? {
          label: `ほか ${rest.length} 件`,
          text: codeBlock(rest.map(({ name }) => ellipsizeUtf16(name, MAX_LABEL_CHARS)).join("\n")),
        }
      : undefined;
  if (restItem) deduct(restItem);
  const items = separate.map((call) => buildItem(call, UNLIMITED));
  const total = usedToolsBudget(items);
  if (total.chars <= left.chars && total.bytes <= left.bytes)
    return restItem ? [...items, restItem] : items;

  // Give short calls their share first without changing the display order.
  const order = items.map((item, index) => {
    const { chars, bytes } = measureTextBudget(item.text);
    return { index, size: Math.max(chars / left.chars, bytes / left.bytes) };
  });
  order.sort((a, b) => a.size - b.size);
  for (const [position, { index }] of order.entries()) {
    const count = order.length - position;
    const call = separate[index];
    if (!call) continue;
    const item = buildItem(call, {
      chars: Math.floor(left.chars / count),
      bytes: Math.floor(left.bytes / count),
    });
    items[index] = item;
    deduct(item);
  }
  return restItem ? [...items, restItem] : items;
}

const UNLIMITED = { chars: Number.MAX_SAFE_INTEGER, bytes: Number.MAX_SAFE_INTEGER };

/** What the calls take off the first page's budget before the answer is split. */
export function usedToolsReserve(calls: readonly UsedToolCall[]): TextBudget {
  const whole = usedToolsBudget(buildUsedToolItems(calls, UNLIMITED));
  return {
    chars: Math.min(whole.chars, TOOLS_RESERVE.chars),
    bytes: Math.min(whole.bytes, TOOLS_RESERVE.bytes),
  };
}

export function usedToolsBudget(items: readonly UsedToolItem[]): TextBudget {
  return items.length > 0
    ? measureTextBudget(items.map(({ text }) => text).join(""))
    : ZERO_TEXT_BUDGET;
}
