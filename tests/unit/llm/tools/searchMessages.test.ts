import { expect, mock, test } from "bun:test";
import type { IToolContext } from "../../../../src/llm/tools/registry";
import { createSearchMessagesTool } from "../../../../src/llm/tools/searchMessages";

const tool = createSearchMessagesTool();
const signal = new AbortController().signal;
const meta = { requestId: "r", toolCallId: "c", invocationId: "i" };
const context = (result = '{"messages":[]}') => {
  const search = mock(async () => result);
  return {
    search,
    ctx: {
      guildId: "guild",
      channelId: "channel",
      userId: "user",
      conversation: {},
      messageSearch: { search },
      resultBudgetTokens: 123,
    } as unknown as IToolContext,
  };
};

test("needs tools, a conversation and a search context", () => {
  const { ctx } = context();
  expect(tool.isEnabled(ctx)).toBe(true);
  expect(tool.isEnabled({ ...ctx, toolsAllowed: false })).toBe(false);
  expect(tool.isEnabled({ ...ctx, conversation: undefined })).toBe(false);
  expect(tool.isEnabled({ ...ctx, messageSearch: undefined })).toBe(false);
});

test("trims text and defaults the count", () => {
  expect(tool.validate({ content: " plan " })).toEqual({
    ok: true,
    value: { content: "plan", count: 10 },
  });
  const all = {
    content: "plan",
    author: "alice",
    channel: "general",
    has: ["image"],
    from: "2026-12-01T00:00:00+09:00",
    until: "2026-12-02T00:00:00Z",
    before: "m3",
    count: 25,
  };
  expect(tool.validate(all)).toEqual({ ok: true, value: all });
});

test.each([
  [null],
  [[]],
  [{}],
  [{ count: 5 }],
  [{ before: "m3" }],
  [{ content: "  " }],
  [{ content: 1 }],
  [{ content: "a".repeat(1025) }],
  [{ content: "a", from: "2026-12-01" }],
  [{ content: "a", until: "yesterday" }],
  [{ has: [] }],
  [{ has: ["snapshot"] }],
  [{ has: "image" }],
  [{ content: "a", count: 0 }],
  [{ content: "a", count: 26 }],
  [{ content: "a", count: 1.5 }],
])("refuses %j", (args) => {
  expect(tool.validate(args).ok).toBe(false);
});

test.each([
  ['{"messages":[{"ref":"m1"}]}', false],
  ['{"messages":[]}', true],
  ['{"error":"search_failed"}', true],
])("%s is terminal: %p", async (result, terminal) => {
  const { ctx, search } = context(result);
  expect(await tool.handler({ content: "a", count: 10 }, ctx, signal, meta)).toEqual({
    llmResult: result,
    terminal,
  });
  expect(search).toHaveBeenCalledWith({ content: "a", count: 10 }, signal, 123);
});
