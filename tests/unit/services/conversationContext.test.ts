import { expect, mock, test } from "bun:test";
import type {
  IReplyRecordRepository,
  ReplyPage,
  ReplyRecord,
} from "../../../src/db/repositories/replyRecord";
import {
  CALL_ID_TOKEN_ALLOWANCE,
  estimateToolResultTokens,
  FIXED_RESULT_TOKENS,
} from "../../../src/llm/contextBudget";
import {
  type BuildConversationWindowInput,
  CONVERSATION_REST_LIMIT,
  ConversationWindowService,
  NOTHING_OLDER_NOTE,
  truncateTextByBytes,
  WINDOW_RAW_MESSAGE_LIMIT,
  WINDOW_REBUILD_AFTER_MS,
  WINDOW_SHRUNK_AGE_MS,
} from "../../../src/services/conversationWindow";
import type {
  DiscordMessageFetchResult,
  DiscordMessageListResult,
  IDiscordMessageReader,
} from "../../../src/services/discordMessageReader";
import { DiscordRestBudget } from "../../../src/services/discordMessageReader";
import {
  estimateNormalizedMessageTokens,
  type RawDiscordMessage,
} from "../../../src/utils/discordMessageNormalizer";
import { createMessageRefResolver, linkMessageRefs } from "../../../src/utils/messageRefLinks";
import { onFakeClock } from "../../helpers/fakeClock";

const NOW = Date.parse("2026-09-22T12:00:00.000Z");

function message(
  id: string,
  timestamp = new Date(NOW - 1_000).toISOString(),
  overrides: Partial<RawDiscordMessage> = {},
): RawDiscordMessage {
  return {
    id,
    channel_id: "channel",
    guild_id: "guild",
    content: `message-${id}`,
    timestamp,
    author: { id: `user-${id}`, username: `user-${id}`, bot: false },
    components: [],
    attachments: [],
    ...overrides,
  };
}

class FakeReader implements IDiscordMessageReader {
  readonly listQueries: Array<Record<string, string | number>> = [];
  readonly fetchQueries: string[] = [];
  listResponses: DiscordMessageListResult[] = [];
  fetchResponses: DiscordMessageFetchResult[] = [];

  async list(
    _channelId: string,
    query: { before?: string; after?: string; limit: number },
    budget: DiscordRestBudget,
    _signal?: AbortSignal,
  ): Promise<DiscordMessageListResult> {
    if (!budget.consume()) return { status: "failed", messages: [] };
    this.listQueries.push(query);
    return this.listResponses.shift() ?? { status: "ok", messages: [] };
  }

  async fetch(
    _channelId: string,
    messageId: string,
    budget: DiscordRestBudget,
    _signal?: AbortSignal,
  ): Promise<DiscordMessageFetchResult> {
    if (!budget.consume()) return { status: "failed", error: new Error("REST budget exhausted") };
    this.fetchQueries.push(messageId);
    return this.fetchResponses.shift() ?? { status: "not-found" };
  }
}

const records = (): IReplyRecordRepository => ({
  deletePendingWithoutPages: mock(() => true),
  createPending: mock(() => true),
  appendPage: mock(() => true),
  removePage: mock(() => true),
  finalize: mock(() => true),
  findByTrigger: mock(() => null),
  findByPage: mock(() => null),
  reopenLatest: mock(() => false),
  findLatestReply: mock(() => null),
  listPages: mock(() => []),
  appendGenerations: mock(() => 0),
  listGenerations: mock(() => []),
  markPendingFailed: mock(() => 0),
  deleteByGuild: mock(() => 0),
  deleteByChannel: mock(() => 0),
  deleteGuildsNotIn: mock(() => 0),
});

test("FakeReader reports exhausted REST budgets", async () => {
  const reader = new FakeReader();
  const listResult = await reader.list(
    "channel",
    { before: "100", limit: 100 },
    new DiscordRestBudget(0),
  );
  const fetchResult = await reader.fetch("channel", "100", new DiscordRestBudget(0));

  expect(listResult.status).toBe("failed");
  expect(fetchResult.status).toBe("failed");
});

function input(current: RawDiscordMessage): BuildConversationWindowInput {
  return {
    current,
    guildId: "guild",
    userId: "user-current",
    botUserId: "bot",
    botUser: {},
    channel: {},
    historyEnabled: true,
    authorize: async () => true,
  };
}

test.each([0, 19])(
  "explicit replies quote another bot (type %s) without including it in history",
  async (type) => {
    const reader = new FakeReader();
    const target = message("900", undefined, {
      type,
      author: { id: "other-bot", username: "Other Bot", bot: true },
      content: "bot text",
      embeds: [
        {
          title: "embed title",
          description: "embed description",
          url: "https://x.com/example/status/20",
          fields: [{ name: "field name", value: "field value" }],
        },
      ],
      components: [
        {
          type: 17,
          components: [
            { type: 10, content: "**Model:** other model" },
            { type: 9, components: [{ type: 10, content: "section text" }] },
            { type: 14, divider: false },
            { type: 10, content: "other footer" },
          ],
        },
      ],
    });
    reader.listResponses.push({ status: "ok", messages: [target, message("950")] });
    const service = new ConversationWindowService(reader, records(), () => NOW);
    const context = await service.build(
      input(
        message("1000", new Date(NOW).toISOString(), {
          message_reference: { channel_id: "channel", message_id: target.id },
        }),
      ),
    );
    expect(context?.messages.map((entry) => entry.id)).toEqual(["950"]);
    expect(context?.replyTarget).toMatchObject({ kind: "user", author: "Other Bot (@Other Bot)" });
    for (const text of [
      "bot text",
      "embed title",
      "embed description",
      "https://x.com/example/status/20",
      "field name",
      "field value",
      "**Model:** other model",
      "section text",
      "other footer",
    ]) {
      expect(context?.replyTarget?.text).toContain(text);
    }
    expect(context).toHaveProperty("replyTargetRef", context?.replyTarget?.ref);
    expect(reader.fetchQueries).toEqual([]);
    reader.listResponses.push({ status: "ok", messages: [target, message("800")] });
    const earlier = await context?.toolContext.readEarlierMessages(5, new AbortController().signal);
    expect(String(earlier)).not.toContain("bot text");
  },
);

test.each([false, true])(
  "a human reply target has a reference whether inside the window (%s) or outside",
  async (inside) => {
    const reader = new FakeReader();
    const target = message("900");
    reader.listResponses.push({ status: "ok", messages: inside ? [target] : [message("950")] });
    if (!inside) reader.fetchResponses.push({ status: "found", message: target });
    const context = await new ConversationWindowService(reader, records(), () => NOW).build(
      input(
        message("1000", new Date(NOW).toISOString(), {
          message_reference: { channel_id: "channel", message_id: target.id },
        }),
      ),
    );
    const shown = inside ? context?.messages[0] : context?.replyTarget;
    expect(shown?.id).toBe("900");
    expect(context).toHaveProperty("replyTargetRef", shown?.ref);
    expect(context?.toolContext.shownMessageBody(shown?.ref ?? "missing")).toEqual({
      text: target.content,
    });
    if (inside) expect(context?.replyTarget).toBeUndefined();
  },
);

test("shown message bodies cover the window, earlier messages and pins without refetching", async () => {
  const reader = new FakeReader();
  const original = message("900", undefined, {
    content: "https://x.com/a/status/20",
    attachments: [
      {
        id: "pdf",
        filename: "file.pdf",
        content_type: "application/pdf",
        size: 3,
        url: "https://cdn.discordapp.com/attachments/1/file.pdf",
      },
    ],
  });
  reader.listResponses.push({ status: "ok", messages: [original] });
  const context = await new ConversationWindowService(reader, records(), () => NOW).build(
    input(message("1000", new Date(NOW).toISOString())),
  );
  if (!context) throw new Error("missing context");
  const ref = context.messages[0]?.ref ?? "missing";
  original.content = "edited after being shown";
  const queriesBefore = reader.listQueries.length;
  expect(context.toolContext.shownMessageBody(ref)).toEqual({ text: "https://x.com/a/status/20" });
  expect(context.toolContext.shownMessageBody("m999")).toEqual({ error: "message_ref_not_shown" });
  expect(reader.fetchQueries).toHaveLength(0);
  expect(reader.listQueries).toHaveLength(queriesBefore);
  const earlier = message("800", undefined, { content: "https://x.com/a/status/21" });
  reader.listResponses.push({ status: "ok", messages: [earlier] });
  const result = JSON.parse(
    String(await context.toolContext.readEarlierMessages(1, new AbortController().signal)),
  );
  expect(context.toolContext.shownMessageBody(result.messages[0].ref)).toEqual({
    text: earlier.content,
  });
  const pin = message("700", undefined, { content: "https://x.com/a/status/22" });
  if (!context.readPins) throw new Error("missing pin reader");
  const pins = JSON.parse(
    await context.readPins(
      async () => ({
        items: [{ message: pin, pinnedAt: new Date(NOW).toISOString() }],
        hasMore: false,
      }),
      new AbortController().signal,
    ),
  );
  expect(context.toolContext.shownMessageBody(pins.pins[0].ref)).toEqual({ text: pin.content });
  reader.fetchResponses.push({ status: "not-found" });
  await context.toolContext.viewAttachment(ref, 1, "model", new AbortController().signal);
  expect(context.toolContext.shownMessageBody(ref)).toEqual({ error: "message_unavailable" });
});

test.each(["earlier", "pins"] as const)(
  "shown %s bodies preserve truncation metadata",
  async (source) => {
    const reader = new FakeReader();
    reader.listResponses.push({ status: "ok", messages: [] });
    const context = await new ConversationWindowService(reader, records(), () => NOW).build(
      input(message("1000", new Date(NOW).toISOString())),
    );
    if (!context?.readPins) throw new Error("missing context");
    const long = message("900", undefined, { content: "https://x.com/a/status/20 ".repeat(100) });
    let entry: { ref: string; text: string; truncated: boolean };
    if (source === "earlier") {
      reader.listResponses.push({ status: "ok", messages: [long] });
      const result = JSON.parse(
        String(await context.toolContext.readEarlierMessages(1, new AbortController().signal, 180)),
      );
      entry = result.messages[0];
    } else {
      const result = JSON.parse(
        await context.readPins(
          async () => ({
            items: [{ message: long, pinnedAt: new Date(NOW).toISOString() }],
            hasMore: false,
          }),
          new AbortController().signal,
          180,
        ),
      );
      entry = result.pins[0];
    }
    expect(entry.truncated).toBe(true);
    expect(context.toolContext.shownMessageBody(entry.ref)).toEqual({
      text: entry.text,
      toolTruncated: true,
    });
  },
);

test("explicit replies quote webhooks outside the window", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [] });
  reader.fetchResponses.push({
    status: "found",
    message: message("900", undefined, {
      webhook_id: "hook",
      content: "webhook quote",
      author: { id: "hook", username: "Webhook", bot: true },
    }),
  });
  const context = await new ConversationWindowService(reader, records(), () => NOW).build(
    input(
      message("1000", new Date(NOW).toISOString(), {
        message_reference: { channel_id: "channel", message_id: "900" },
      }),
    ),
  );
  expect(context?.replyTarget).toMatchObject({ kind: "user", text: "webhook quote" });
  expect(reader.fetchQueries).toEqual(["900"]);
});

test.each(["inside", "outside", "deleted-page", "deleted-trigger"])(
  "replying to a second DisQord page resolves its verified full reply (%s)",
  async (location) => {
    const reader = new FakeReader();
    const record: ReplyRecord = {
      triggerMsgId: "800",
      channelId: "channel",
      guildId: "guild",
      status: "completed",
      pageCount: 2,
      createdAt: NOW - 3000,
      finalizedAt: NOW - 1000,
      settledAt: NOW - 1000,
    };
    const repository = records();
    repository.findByTrigger = mock((id: string) => (id === "800" ? record : null));
    repository.findByPage = mock((id: string) => (["900", "901"].includes(id) ? record : null));
    repository.listPages = mock(() =>
      [0, 1].map((seq) => ({ triggerMsgId: "800", pageMsgId: String(900 + seq), seq })),
    );
    const firstAnswer = linkMessageRefs("[m1]", () => ({
      name: "Alice [m1]",
      label: "Alice [m1] の発言",
      url: "https://discord.com/channels/guild/channel/700",
    }));
    const pages = [firstAnswer, "second answer"].map((content, index) =>
      message(String(900 + index), undefined, {
        content: "",
        author: { id: "bot", username: "bot", bot: true },
        components: [{ type: 17, components: [{ type: 10, content }] }],
      }),
    );
    const [firstPage, secondPage] = pages;
    if (!firstPage || !secondPage) throw new Error("reply page fixtures missing");
    reader.listResponses.push({
      status: "ok",
      messages: location === "inside" ? [message("800"), ...pages] : [],
    });
    if (location !== "inside") {
      reader.fetchResponses.push({ status: "found", message: secondPage });
      reader.fetchResponses.push(
        location === "deleted-trigger"
          ? { status: "not-found" }
          : { status: "found", message: message("800") },
      );
      reader.fetchResponses.push(
        location === "deleted-page"
          ? { status: "not-found" }
          : { status: "found", message: firstPage },
      );
    }
    const context = await new ConversationWindowService(reader, repository, () => NOW).build(
      input(
        message("1000", new Date(NOW).toISOString(), {
          message_reference: { channel_id: "channel", message_id: "901" },
        }),
      ),
    );
    if (location.startsWith("deleted")) {
      expect(context?.replyTargetRef).toBeUndefined();
      expect(context?.replyTarget).toBeUndefined();
      return;
    }
    const quote =
      location === "inside"
        ? context?.messages.find((entry) => entry.kind === "assistant")
        : context?.replyTarget;
    expect(quote).toMatchObject({
      id: "900",
      text: `${firstAnswer}\nsecond answer`,
      pageIds: ["900", "901"],
    });
    expect(context?.replyTargetRef).toBe(quote?.ref);
    expect(context?.toolContext.resolveMessageRef(context?.replyTargetRef ?? "")).toBe("900");
    expect(context?.toolContext.describeMessageRef(context?.replyTargetRef ?? "")).toEqual({
      messageId: "900",
      channelId: "channel",
      author: "assistant",
      kind: "assistant",
    });
    if (!context || !quote) throw new Error("reply context missing");
    expect(
      linkMessageRefs(
        quote.text,
        createMessageRefResolver("guild", context.toolContext, "DisQord"),
      ),
    ).toBe(quote.text);
    if (location === "inside") expect(context?.replyTarget).toBeUndefined();
  },
);

test.each([
  "history-off",
  "denied",
  "cross-channel",
  "404",
  "system",
  "own-unrecorded",
  "list-failed",
])("reply target is unavailable for %s", async (reason) => {
  const reader = new FakeReader();
  reader.listResponses.push(
    reason === "list-failed"
      ? { status: "forbidden", messages: [] }
      : { status: "ok", messages: [] },
  );
  if (reason !== "404")
    reader.fetchResponses.push({
      status: "found",
      message: message("900", undefined, {
        type: reason === "system" ? 7 : 0,
        author: {
          id: reason === "own-unrecorded" ? "bot" : "other-bot",
          username: "Bot",
          bot: true,
        },
      }),
    });
  const context = await new ConversationWindowService(reader, records(), () => NOW).build({
    ...input(
      message("1000", new Date(NOW).toISOString(), {
        message_reference: {
          channel_id: reason === "cross-channel" ? "elsewhere" : "channel",
          message_id: "900",
        },
      }),
    ),
    historyEnabled: reason !== "history-off",
    authorize: async () => reason !== "denied",
  });
  expect(context?.replyTarget).toBeUndefined();
  if (["history-off", "denied", "cross-channel", "list-failed"].includes(reason))
    expect(reader.fetchQueries).toEqual([]);
  if (["history-off", "denied"].includes(reason)) expect(reader.listQueries).toEqual([]);
});

test.each(["slow", "failed"])(
  "rebuild skips an old record with a %s page fetch and resolves the recent reply target",
  async (failure) => {
    const reader = new FakeReader();
    const oldTime = new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString();
    const record: ReplyRecord = {
      triggerMsgId: "100",
      channelId: "channel",
      guildId: "guild",
      status: "completed",
      pageCount: 1,
      createdAt: Date.parse(oldTime),
      finalizedAt: Date.parse(oldTime) + 1000,
      settledAt: Date.parse(oldTime) + 1000,
    };
    const repository = records();
    repository.findByTrigger = mock((id: string) => (id === "100" ? record : null));
    repository.listPages = mock(() => [{ triggerMsgId: "100", pageMsgId: "200", seq: 0 }]);
    const target = message("950", undefined, {
      author: { id: "other-bot", username: "Other Bot", bot: true },
      content: "recent quote",
    });
    reader.listResponses.push({
      status: "ok",
      messages: [
        ...Array.from({ length: 99 }, (_, index) => message(String(100 + index), oldTime)),
        target,
      ],
    });
    reader.fetch = mock(
      async (
        _channelId: string,
        id: string,
        budget: DiscordRestBudget,
        signal?: AbortSignal,
      ): Promise<DiscordMessageFetchResult> => {
        budget.consume();
        reader.fetchQueries.push(id);
        if (failure === "slow") {
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        return { status: "failed", error: new Error("old page unavailable") };
      },
    );
    const service = new ConversationWindowService(
      reader,
      repository,
      () => NOW,
      async () => true,
      20,
    );
    const context = await service.build(
      input(
        message("1000", new Date(NOW).toISOString(), {
          message_reference: { channel_id: "channel", message_id: target.id },
        }),
      ),
    );

    expect(context).not.toBeNull();
    expect(context?.replyTarget).toMatchObject({ id: target.id, text: "recent quote" });
    expect(context?.replyTargetRef).toBe(context?.replyTarget?.ref);
    expect(reader.fetchQueries).toEqual([]);
    expect(reader.listQueries).toEqual([{ before: "1000", limit: 100 }]);
  },
);

test.each(["known", "fetched", "deleted-trigger", "deleted-page"])(
  "rebuild still verifies an explicit old split reply target (%s)",
  async (location) => {
    const reader = new FakeReader();
    const oldTime = new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString();
    const trigger = message("100", oldTime);
    const pages = ["old first", "old second"].map((content, index) =>
      message(String(200 + index), oldTime, {
        author: { id: "bot", username: "bot", bot: true },
        content: "",
        components: [{ type: 17, components: [{ type: 10, content }] }],
      }),
    );
    const record: ReplyRecord = {
      triggerMsgId: trigger.id,
      channelId: "channel",
      guildId: "guild",
      status: "completed",
      pageCount: 2,
      createdAt: Date.parse(oldTime),
      finalizedAt: Date.parse(oldTime) + 1000,
      settledAt: Date.parse(oldTime) + 1000,
    };
    const repository = records();
    repository.findByTrigger = mock((id: string) => (id === trigger.id ? record : null));
    repository.findByPage = mock((id: string) =>
      pages.some((page) => page.id === id) ? record : null,
    );
    repository.listPages = mock(() =>
      pages.map((page, seq) => ({ triggerMsgId: trigger.id, pageMsgId: page.id, seq })),
    );
    const first = pages[0];
    const second = pages[1];
    if (!first || !second) throw new Error("reply page fixtures missing");
    reader.listResponses.push({
      status: "ok",
      messages: location === "known" ? [trigger, ...pages, message("950")] : [message("950")],
    });
    if (location !== "known") {
      reader.fetchResponses.push({ status: "found", message: second });
      reader.fetchResponses.push(
        location === "deleted-trigger"
          ? { status: "not-found" }
          : { status: "found", message: trigger },
      );
      if (location !== "deleted-trigger")
        reader.fetchResponses.push(
          location === "deleted-page"
            ? { status: "not-found" }
            : { status: "found", message: first },
        );
    }
    const context = await new ConversationWindowService(reader, repository, () => NOW).build(
      input(
        message("1000", new Date(NOW).toISOString(), {
          message_reference: { channel_id: "channel", message_id: second.id },
        }),
      ),
    );

    expect(context?.messages.map((entry) => entry.id)).toEqual(["950"]);
    if (location.startsWith("deleted")) {
      expect(context?.replyTarget).toBeUndefined();
      expect(context?.replyTargetRef).toBeUndefined();
    } else {
      expect(context?.replyTarget).toMatchObject({
        id: first.id,
        text: "old first\nold second",
        pageIds: [first.id, second.id],
      });
      expect(context?.replyTargetRef).toBe(context?.replyTarget?.ref);
    }
    expect(reader.fetchQueries).toEqual(
      location === "known"
        ? []
        : location === "deleted-trigger"
          ? ["201", "100"]
          : ["201", "100", "200"],
    );
  },
);

test.each([false, true])(
  "rebuild retains old raw trigger and pages for a recent exchange (old first page: %s)",
  async (oldFirstPage) => {
    const reader = new FakeReader();
    const oldTime = new Date(NOW - WINDOW_SHRUNK_AGE_MS - 1).toISOString();
    const record: ReplyRecord = {
      triggerMsgId: "100",
      channelId: "channel",
      guildId: "guild",
      status: "completed",
      pageCount: 2,
      createdAt: Date.parse(oldTime),
      finalizedAt: NOW - 500,
      settledAt: NOW - 500,
    };
    const repository = records();
    repository.findByTrigger = mock((id: string) => (id === "100" ? record : null));
    repository.findByPage = mock((id: string) => (["200", "900"].includes(id) ? record : null));
    repository.listPages = mock(() =>
      ["200", "900"].map((pageMsgId, seq) => ({ triggerMsgId: "100", pageMsgId, seq })),
    );
    const pages = ["200", "900"].map((id, index) =>
      message(id, index === 0 && oldFirstPage ? oldTime : undefined, {
        author: { id: "bot", username: "bot", bot: true },
        content: "",
        components: [{ type: 17, components: [{ type: 10, content: `page-${index}` }] }],
      }),
    );
    reader.listResponses.push({
      status: "ok",
      messages: [message("100", oldTime), ...pages, message("950")],
    });
    const context = await new ConversationWindowService(reader, repository, () => NOW).build(
      input(
        message("1000", new Date(NOW).toISOString(), {
          message_reference: { channel_id: "channel", message_id: "900" },
        }),
      ),
    );

    expect(reader.fetchQueries).toEqual([]);
    expect(context?.messages.map((entry) => entry.id)).toEqual(
      oldFirstPage ? ["950"] : ["200", "950"],
    );
    const reply = oldFirstPage ? context?.replyTarget : context?.messages[0];
    expect(reply).toMatchObject({ text: "page-0\npage-1", pageIds: ["200", "900"] });
    expect(context?.replyTargetRef).toBe(reply?.ref);
  },
);

test.each([-1, 0, 1])(
  "rebuild includes the 30-minute age boundary with offset %s ms",
  async (offset) => {
    const reader = new FakeReader();
    const boundary = message("900", new Date(NOW - WINDOW_SHRUNK_AGE_MS + offset).toISOString());
    reader.listResponses.push({ status: "ok", messages: [boundary, message("950")] });
    const context = await new ConversationWindowService(reader, records(), () => NOW).build(
      input(message("1000", new Date(NOW).toISOString())),
    );

    expect(context?.messages.map((entry) => entry.id)).toEqual(
      offset < 0 ? ["950"] : ["900", "950"],
    );
  },
);

test("resolves only shown message references, including pages shown by read_earlier_messages", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({
    status: "ok",
    messages: [
      message("900", undefined, {
        author: { id: "user-900", username: "user-900", global_name: "田中", bot: false },
      }),
      message("950", undefined, {
        author: { id: "other-bot", username: "other-bot", bot: true },
      }),
    ],
  });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));
  const first = context?.messages.find((entry) => entry.id === "900");
  expect(first?.ref).toBeString();
  expect(first?.author).toBe("田中 (@user-900)");
  expect(context?.toolContext.resolveMessageRef(first?.ref ?? "")).toBe("900");
  // A link shows the display name alone, not the model's label.
  expect(context?.toolContext.describeMessageRef(first?.ref ?? "")).toEqual({
    messageId: "900",
    channelId: "channel",
    author: "田中",
    kind: "user",
  });
  expect(context?.toolContext.resolveMessageRef("m2")).toBeUndefined();
  expect(context?.toolContext.describeMessageRef("m2")).toBeUndefined();

  reader.listResponses.push({ status: "ok", messages: [message("800")] });
  const earlier = JSON.parse(
    (await context?.toolContext.readEarlierMessages(1, new AbortController().signal)) as string,
  ) as { messages: Array<{ ref: string }> };
  expect(earlier.messages).toHaveLength(1);
  expect(context?.toolContext.resolveMessageRef(earlier.messages[0]?.ref ?? "")).toBe("800");
  expect(context?.toolContext.describeMessageRef(earlier.messages[0]?.ref ?? "")).toEqual({
    messageId: "800",
    channelId: "channel",
    author: "user-800",
    kind: "user",
  });
});

test("anchored windows shrink to the compact limits and rebuild after sixty minutes", async () => {
  let now = NOW;
  const reader = new FakeReader();
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 41 }, (_, index) =>
      message(String(900 + index), new Date(NOW - index * 1_000).toISOString()),
    ),
  });
  const service = new ConversationWindowService(reader, records(), () => now);
  const first = await service.build(input(message("1000", new Date(NOW).toISOString())));

  expect(first?.messages).toHaveLength(20);
  expect(first?.sessionId).toBeString();
  const firstSessionId = first?.sessionId;

  now += 61 * 60 * 1000;
  reader.fetchResponses.push({
    status: "found",
    message: message("2000", new Date(now - 1_000).toISOString()),
  });
  reader.listResponses.push({
    status: "ok",
    messages: [message("2000", new Date(now).toISOString())],
  });
  const second = await service.build(input(message("2001", new Date(now).toISOString())));

  expect(second?.sessionId).toBeString();
  expect(second?.sessionId).not.toBe(firstSessionId);
});

test("a detached build reads the conversation as of an old message", async () => {
  const targetTime = NOW - 3 * 24 * 60 * 60 * 1000;
  const reader = new FakeReader();
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 25 }, (_, index) =>
      message(String(200 + index), new Date(targetTime - 60_000 + index * 1_000).toISOString()),
    ),
  });
  const service = new ConversationWindowService(reader, records(), () => NOW);

  const context = await service.build({
    ...input(message("500", new Date(targetTime).toISOString())),
    detached: true,
  });

  expect(reader.listQueries).toEqual([{ before: "500", limit: 100 }]);
  expect(context?.messages.map((entry) => entry.id)).toEqual(
    Array.from({ length: 20 }, (_, index) => String(205 + index)),
  );
});

test("a detached build leaves out messages older than the window's age limit", async () => {
  const targetTime = NOW - 24 * 60 * 60 * 1000;
  const reader = new FakeReader();
  reader.listResponses.push({
    status: "ok",
    messages: [
      message("100", new Date(targetTime - WINDOW_SHRUNK_AGE_MS - 1).toISOString()),
      message("200", new Date(targetTime - WINDOW_SHRUNK_AGE_MS).toISOString()),
    ],
  });
  const context = await new ConversationWindowService(reader, records(), () => NOW).build({
    ...input(message("500", new Date(targetTime).toISOString())),
    detached: true,
  });

  expect(context?.messages.map((entry) => entry.id)).toEqual(["200"]);
});

test.each([
  ["50", 3 * 24 * 60 * 60 * 1000],
  ["103", 0],
])(
  "a detached build of message %s from %i ms ago leaves the stored window as it was",
  async (targetId, age) => {
    const targetTime = NOW - age;
    const reader = new FakeReader();
    reader.listResponses.push({ status: "ok", messages: [message("100")] });
    const service = new ConversationWindowService(reader, records(), () => NOW);
    const first = await service.build(input(message("101", new Date(NOW).toISOString())));

    reader.listResponses.push({
      status: "ok",
      messages: [message("40", new Date(targetTime - 1_000).toISOString())],
    });
    const detached = await service.build({
      ...input(message(targetId, new Date(targetTime).toISOString())),
      detached: true,
    });
    expect(detached?.messages.map((entry) => entry.id)).toEqual(["40"]);
    expect(reader.listQueries[1]).toEqual({ before: targetId, limit: 100 });
    expect(reader.fetchQueries).toEqual([]);

    reader.fetchResponses.push({ status: "found", message: message("100") });
    reader.listResponses.push({ status: "ok", messages: [message("101")] });
    const next = await service.build(input(message("104", new Date(NOW).toISOString())));
    expect(next?.sessionId).toBe(first?.sessionId);
    expect(next?.windowStartMessageId).toBe("100");
    expect(reader.listQueries[2]).toEqual({ after: "100", limit: 100 });
  },
);

test("a detached build stores no window for a channel without one", async () => {
  const reader = new FakeReader();
  const service = new ConversationWindowService(reader, records(), () => NOW);
  reader.listResponses.push({ status: "ok", messages: [message("40")] });
  await service.build({
    ...input(message("50", new Date(NOW).toISOString())),
    detached: true,
  });

  reader.listResponses.push({ status: "ok", messages: [message("100")] });
  await service.build(input(message("101", new Date(NOW).toISOString())));
  expect(reader.listQueries[1]).toEqual({ before: "101", limit: 100 });
});

test("extends from the same anchor with an after-only query and preserves chronological order", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [message("100")] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const first = await service.build(input(message("101", new Date(NOW).toISOString())));

  reader.fetchResponses.push({ status: "found", message: message("100") });
  reader.listResponses.push({
    status: "ok",
    messages: [message("101"), message("102"), message("103")],
  });
  const second = await service.build(input(message("104", new Date(NOW).toISOString())));

  const anchor = first?.windowStartMessageId ?? "100";
  expect(second?.windowStartMessageId).toBe(first?.windowStartMessageId);
  expect(second?.sessionId).toBe(first?.sessionId);
  expect(reader.listQueries[1]).toEqual({ after: anchor, limit: 100 });
  expect(reader.listQueries[1]).not.toHaveProperty("before");
  expect(second?.messages.map((entry) => entry.id)).toEqual(["100", "101", "102", "103"]);
});

for (const anchorStatus of ["not-found", "failed"] as const) {
  test(`keeps the stored anchor boundary when the anchor is ${anchorStatus}`, async () => {
    const reader = new FakeReader();
    reader.listResponses.push({ status: "ok", messages: [message("100")] });
    const service = new ConversationWindowService(reader, records(), () => NOW);
    const first = await service.build(input(message("101", new Date(NOW).toISOString())));

    reader.fetchResponses.push(
      anchorStatus === "not-found"
        ? { status: "not-found" }
        : { status: "failed", error: new Error("temporary failure") },
    );
    reader.listResponses.push({ status: "ok", messages: [message("101"), message("102")] });
    const second = await service.build(input(message("103", new Date(NOW).toISOString())));

    expect(second?.windowStartMessageId).toBe(first?.windowStartMessageId);
    expect(second?.sessionId).toBe(first?.sessionId);
    expect(second?.messages.map((entry) => entry.id)).toEqual(["101", "102"]);
    expect(reader.listQueries[1]).toEqual({ after: "100", limit: 100 });
  });
}

test("stops extending on the page that reaches the current message", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [message("100")] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const first = await service.build(input(message("101", new Date(NOW).toISOString())));

  reader.fetchResponses.push({ status: "found", message: message("100") });
  reader.listResponses.push({
    status: "ok",
    messages: [
      ...Array.from({ length: 99 }, (_, index) => message(String(102 + index))),
      message("500", new Date(NOW).toISOString()),
    ],
  });
  const second = await service.build(input(message("500", new Date(NOW).toISOString())));

  // 100 件のページに今回の発言が入っていたので、ここで走査は終わる。
  expect(first?.windowStartMessageId).toBe("100");
  expect(reader.listQueries).toHaveLength(2);
  expect(second?.messages.map((entry) => entry.id)).not.toContain("500");
});

test("rebuilds from the newest messages after extending ran out of REST calls", async () => {
  const reader = new FakeReader();
  const service = new ConversationWindowService(reader, records(), () => NOW);
  reader.listResponses.push({ status: "ok", messages: [message("100")] });
  await service.build(input(message("101")));

  reader.fetchResponses.push({ status: "found", message: message("100") });
  for (let page = 0; page < CONVERSATION_REST_LIMIT; page++) {
    reader.listResponses.push({
      status: "ok",
      messages: Array.from({ length: 100 }, (_, index) =>
        message(String(1_000 + page * 100 + index)),
      ),
    });
  }
  expect(await service.build(input(message("9000")))).toBeNull();

  reader.listQueries.length = 0;
  reader.listResponses = [{ status: "ok", messages: [message("9000")] }];
  const context = await service.build(input(message("9001")));
  expect(reader.listQueries).toEqual([{ before: "9001", limit: 100 }]);
  expect(context?.messages.map(({ id }) => id)).toEqual(["9000"]);
});

test("excludes an exchange when the extend anchor is externally deleted", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "90",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const pages: ReplyPage[] = [{ pageMsgId: "100", triggerMsgId: "90", seq: 0 }];
  const repository = records();
  repository.findByTrigger = mock((id: string) => (id === "90" ? replyRecord : null));
  repository.findByPage = mock((id: string) => (id === "100" ? replyRecord : null));
  repository.listPages = mock(() => pages);
  const page100 = message("100", undefined, {
    author: { id: "bot", username: "bot", bot: true },
    content: "",
  });
  reader.listResponses.push({ status: "ok", messages: [page100] });
  reader.fetchResponses.push({ status: "found", message: message("90") });
  const service = new ConversationWindowService(reader, repository, () => NOW);
  const first = await service.build(input(message("102", new Date(NOW).toISOString())));

  reader.fetchResponses.push({ status: "not-found" }, { status: "found", message: message("90") });
  reader.listResponses.push({ status: "ok", messages: [page100] });
  const second = await service.build(input(message("103", new Date(NOW).toISOString())));

  expect(first?.messages).toHaveLength(1);
  expect(second?.messages).toEqual([]);
  expect(second?.windowStartMessageId).toBe(first?.windowStartMessageId);
  expect(second?.sessionId).toBe(first?.sessionId);
  expect(reader.fetchQueries).toEqual(["90", "100"]);
});

test("rebuilds a stale message below the stored start without clobbering the newer state", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [message("119")] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const states = (
    service as unknown as {
      states: Map<string, { startMessageId: string; sessionId: string; lastUsedAt: number }>;
    }
  ).states;
  states.set("channel", { startMessageId: "180", sessionId: "newer", lastUsedAt: NOW });

  const context = await service.build(input(message("120", new Date(NOW).toISOString())));
  reader.listResponses.push({
    status: "ok",
    messages: [message("177"), message("178"), message("179")],
  });
  const result = JSON.parse(
    (await context?.toolContext.readEarlierMessages(3, new AbortController().signal)) as string,
  ) as { messages: Array<{ text: string }> };

  expect(result.messages).toEqual([]);
  expect(reader.listQueries[0]).toEqual({ before: "120", limit: 100 });
  expect(reader.listQueries[1]).toEqual({ before: "120", limit: 100 });
  expect(states.get("channel")?.startMessageId).toBe("180");
});

test("shrinking filters the original order instead of flattening exchange groups", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "100",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByTrigger = mock((id: string) => (id === "100" ? replyRecord : null));
  repository.findByPage = mock((id: string) => (id === "102" ? replyRecord : null));
  repository.listPages = mock(() => [{ pageMsgId: "102", triggerMsgId: "100", seq: 0 }]);
  reader.listResponses.push({
    status: "ok",
    messages: [
      ...Array.from({ length: 41 }, (_, index) => message(String(index + 1))),
      message("100"),
      message("101"),
      message("102", new Date(NOW - 1_000).toISOString(), {
        author: { id: "bot", username: "bot", bot: true },
      }),
    ],
  });
  const service = new ConversationWindowService(reader, repository, () => NOW);
  const first = await service.build(input(message("103", new Date(NOW).toISOString())));
  expect(first?.messages.map((entry) => entry.id).slice(-3)).toEqual(["100", "101", "102"]);

  const anchor = first?.windowStartMessageId ?? "25";
  reader.fetchResponses.push({ status: "found", message: message(anchor) });
  reader.listResponses.push({
    status: "ok",
    messages: [
      message("100"),
      message("101"),
      message("102", new Date(NOW - 1_000).toISOString(), {
        author: { id: "bot", username: "bot", bot: true },
      }),
      message("103"),
    ],
  });
  const second = await service.build(input(message("104", new Date(NOW).toISOString())));
  expect(second?.windowStartMessageId).toBe(first?.windowStartMessageId);
  expect(second?.messages.map((entry) => entry.id).slice(-4)).toEqual(["100", "101", "102", "103"]);
});

test("keeps a reply selected by page position stable when its trigger falls before the start", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "100",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByTrigger = mock((id: string) => (id === "100" ? replyRecord : null));
  repository.findByPage = mock((id: string) => (id === "131" ? replyRecord : null));
  repository.listPages = mock(() => [{ pageMsgId: "131", triggerMsgId: "100", seq: 0 }]);
  const history = [
    message("100"),
    ...Array.from({ length: 29 }, (_, index) => message(String(101 + index))),
    message("131", undefined, {
      author: { id: "bot", username: "bot", bot: true },
      content: "",
    }),
    ...Array.from({ length: 10 }, (_, index) => message(String(132 + index))),
  ];
  reader.listResponses.push({ status: "ok", messages: history });
  const service = new ConversationWindowService(reader, repository, () => NOW);

  const first = await service.build(input(message("142", new Date(NOW).toISOString())));
  const start = BigInt(first?.windowStartMessageId ?? "0");
  expect(start).toBeGreaterThan(100n);
  expect(start).toBeLessThanOrEqual(131n);
  expect(first?.messages.map((entry) => entry.id)).toContain("131");
  expect(first?.messages.map((entry) => entry.id)).not.toContain("100");

  reader.fetchResponses.push({
    status: "found",
    message:
      history.find((candidate) => candidate.id === first?.windowStartMessageId) ??
      message(first?.windowStartMessageId ?? "0"),
  });
  reader.fetchResponses.push({ status: "found", message: message("100") });
  reader.listResponses.push({
    status: "ok",
    messages: history.filter((candidate) => BigInt(candidate.id) > start),
  });
  const second = await service.build(input(message("143", new Date(NOW).toISOString())));

  expect(second?.windowStartMessageId).toBe(first?.windowStartMessageId);
  expect(second?.sessionId).toBe(first?.sessionId);
  expect(second?.messages.map(({ id, ref }) => ({ id, ref }))).toEqual(
    first?.messages.map(({ id, ref }) => ({ id, ref })),
  );
  expect(reader.fetchQueries).toContain("100");
});

test.each<[string, number, RawDiscordMessage[]]>([
  [
    "messages",
    0,
    Array.from({ length: WINDOW_RAW_MESSAGE_LIMIT + 1 }, (_, index) =>
      message(
        String(101 + index),
        new Date(NOW - (WINDOW_RAW_MESSAGE_LIMIT - index) * 1_000).toISOString(),
      ),
    ),
  ],
  [
    "tokens",
    0,
    [101, 102, 103].map((id) => message(String(id), undefined, { content: "あ".repeat(3_500) })),
  ],
  ["age", 32 * 60_000, [message("101", new Date(NOW + 31 * 60_000).toISOString())]],
])(
  "an extended window over the %s limit shrinks once to all compact limits and renews the session",
  async (_limit, elapsedMs, extension) => {
    let now = NOW;
    const reader = new FakeReader();
    const oldest = message("100", new Date(NOW - 29 * 60_000).toISOString());
    reader.listResponses.push({ status: "ok", messages: [oldest] });
    const service = new ConversationWindowService(reader, records(), () => now);
    const first = await service.build(input(message("101", new Date(now).toISOString())));
    expect(first?.windowStartMessageId).toBe("100");

    now += elapsedMs;
    reader.fetchResponses.push({ status: "found", message: oldest });
    reader.listResponses.push({ status: "ok", messages: extension });
    const second = await service.build(input(message("150", new Date(now).toISOString())));

    expect(second?.sessionId).not.toBe(first?.sessionId);
    expect(second?.windowStartMessageId).not.toBe(first?.windowStartMessageId);
    expect(second?.messages.at(-1)?.id).toBe(extension.at(-1)?.id);
    expect(second?.messages.length).toBeLessThanOrEqual(20);
    expect(
      second?.messages.reduce(
        (total, entry, index) => total + estimateNormalizedMessageTokens(entry, `m${index + 1}`),
        0,
      ),
    ).toBeLessThanOrEqual(4_000);
    expect(new Date(second?.messages[0]?.time ?? 0).getTime()).toBeGreaterThanOrEqual(
      now - WINDOW_SHRUNK_AGE_MS,
    );
  },
);

test("keeps the extend window state when reply-target deletion removes the over-limit exchange", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "50",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByTrigger = mock((id: string) => (id === "50" ? replyRecord : null));
  repository.findByPage = mock((id: string) => (id === "30" ? replyRecord : null));
  repository.listPages = mock(() => [{ pageMsgId: "30", triggerMsgId: "50", seq: 0 }]);
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 20 }, (_, index) => message(String(index + 1))),
  });
  const service = new ConversationWindowService(reader, repository, () => NOW);
  const first = await service.build(input(message("21", new Date(NOW).toISOString())));

  const extension = Array.from({ length: 40 }, (_, index) => {
    const id = String(index + 2);
    return id === "30"
      ? message(id, undefined, {
          author: { id: "bot", username: "bot", bot: true },
          content: "",
        })
      : message(id);
  });
  reader.fetchResponses.push(
    { status: "found", message: message("1") },
    { status: "found", message: message("50") },
    { status: "not-found" },
  );
  reader.listResponses.push({ status: "ok", messages: extension });
  const second = await service.build(
    input(
      message("100", new Date(NOW).toISOString(), {
        message_reference: { channel_id: "channel", message_id: "50" },
      }),
    ),
  );

  expect(second?.windowStartMessageId).toBe(first?.windowStartMessageId);
  expect(second?.sessionId).toBe(first?.sessionId);
  expect(second?.messages).toHaveLength(40);
  expect(second?.messages.map((entry) => entry.id)).not.toContain("30");
  expect(reader.fetchQueries).toEqual(["1", "50", "50"]);
});

test("keeps rebuilding while eligible entries stay below the compact boundary until the REST budget ends", async () => {
  const reader = new FakeReader();
  const pageOf = (base: number): RawDiscordMessage[] =>
    Array.from({ length: 100 }, (_, index) => {
      const id = String(base + index);
      if (index === 0) return message(id, new Date(NOW - 1_000).toISOString());
      return message(id, new Date(NOW - 1_000).toISOString(), {
        author: { id: "other-bot", username: "other", bot: true },
      });
    });
  for (let page = 0; page < 12; page += 1) {
    reader.listResponses.push({ status: "ok", messages: pageOf(1_000 + page * 1_000) });
  }
  const service = new ConversationWindowService(reader, records(), () => NOW);

  const context = await service.build(input(message("100000", new Date(NOW).toISOString())));

  expect(context).not.toBeNull();
  expect(reader.listQueries).toHaveLength(12);
});

test("pages past a full raw page of other-bot messages to find an eligible human message", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 100 }, (_, index) =>
      message(String(900 + index), new Date(NOW - 1_000).toISOString(), {
        author: { id: "other-bot", username: "other", bot: true },
      }),
    ),
  });
  reader.listResponses.push({ status: "ok", messages: [message("800")] });
  const service = new ConversationWindowService(reader, records(), () => NOW);

  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));

  expect(reader.listQueries).toHaveLength(2);
  expect(context?.messages.map((entry) => entry.id)).toEqual(["800"]);
});

test("includes a verified reply when its trigger is outside the fetched window", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "800",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByPage = mock((id: string) => (id === "900" ? replyRecord : null));
  repository.listPages = mock(() => [{ pageMsgId: "900", triggerMsgId: "800", seq: 0 }]);
  const trigger = message("800", new Date(NOW - 20 * 60 * 1000).toISOString());
  const page = message("900", new Date(NOW - 10 * 60 * 1000).toISOString(), {
    author: { id: "bot", username: "bot", bot: true },
    content: "",
  });
  reader.listResponses.push({ status: "ok", messages: [page] });
  reader.fetchResponses.push({ status: "found", message: trigger });

  const service = new ConversationWindowService(reader, repository, () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));

  expect(context?.messages).toHaveLength(1);
  expect(context?.messages[0]?.kind).toBe("assistant");
  expect(reader.fetchQueries).toEqual(["800"]);
});

test("reuses a fetched reply target when only two REST calls remain", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "1000",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByPage = mock((id: string) => (id === "2000" ? replyRecord : null));
  repository.listPages = mock(() => [{ pageMsgId: "2000", triggerMsgId: "1000", seq: 0 }]);
  for (let page = 0; page < 9; page += 1) {
    reader.listResponses.push({
      status: "ok",
      messages: Array.from({ length: 100 }, (_, index) =>
        message(String(10_000 + page * 100 + index), undefined, {
          author: { id: "other-bot", username: "other", bot: true },
        }),
      ),
    });
  }
  reader.listResponses.push({
    status: "ok",
    messages: [
      message("20000", undefined, {
        author: { id: "other-bot", username: "other", bot: true },
      }),
    ],
  });
  const target = message("2000", new Date(NOW - 10 * 60 * 1000).toISOString(), {
    author: { id: "bot", username: "bot", bot: true },
    content: "",
  });
  const trigger = message("1000", new Date(NOW - 20 * 60 * 1000).toISOString());
  reader.fetchResponses.push({ status: "found", message: target });
  reader.fetchResponses.push({ status: "found", message: trigger });

  const service = new ConversationWindowService(reader, repository, () => NOW);
  const context = await service.build(
    input(
      message("30000", new Date(NOW).toISOString(), {
        message_reference: { channel_id: "channel", message_id: "2000" },
      }),
    ),
  );

  expect(reader.listQueries).toHaveLength(10);
  expect(context?.replyTarget?.kind).toBe("assistant");
  expect(reader.fetchQueries).toEqual(["2000", "1000"]);
});

test("read_earlier_messages scans past a split reply positioned before the cursor", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "100",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 2,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByPage = mock((id: string) => (id === "900" ? replyRecord : null));
  repository.listPages = mock(() => [
    { pageMsgId: "110", triggerMsgId: "100", seq: 0 },
    { pageMsgId: "900", triggerMsgId: "100", seq: 1 },
  ]);
  reader.listResponses.push({ status: "ok", messages: [] });
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 100 }, (_, index) =>
      message(String(801 + index), undefined, {
        author: { id: "other-bot", username: "other-bot", bot: true },
        ...(index === 99 && { author: { id: "bot", username: "bot", bot: true }, content: "" }),
      }),
    ),
  });
  reader.listResponses.push({ status: "ok", messages: [message("799")] });
  reader.fetchResponses.push({ status: "found", message: message("100") });
  reader.fetchResponses.push({
    status: "found",
    message: message("110", undefined, {
      author: { id: "bot", username: "bot", bot: true },
      content: "",
    }),
  });
  const service = new ConversationWindowService(reader, repository, () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));

  const result = JSON.parse(
    (await context?.toolContext.readEarlierMessages(1, new AbortController().signal)) as string,
  ) as { messages: Array<{ text: string }> };

  expect(result.messages).toHaveLength(1);
  expect(result.messages[0]?.text).toBe("message-799");
  expect(reader.listQueries.at(-1)).toEqual({ before: "801", limit: 100 });
});

test("read_earlier_messages holds back a split reply when paging fails mid-scan", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "100",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 2,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByPage = mock((id: string) => (id === "900" ? replyRecord : null));
  repository.listPages = mock(() => [
    { pageMsgId: "110", triggerMsgId: "100", seq: 0 },
    { pageMsgId: "900", triggerMsgId: "100", seq: 1 },
  ]);
  reader.listResponses.push({ status: "ok", messages: [] });
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 100 }, (_, index) =>
      message(String(801 + index), undefined, {
        author: { id: "other-bot", username: "other-bot", bot: true },
        ...(index === 99 && { author: { id: "bot", username: "bot", bot: true }, content: "" }),
      }),
    ),
  });
  reader.listResponses.push({ status: "failed", messages: [], error: new Error("boom") });
  reader.fetchResponses.push({ status: "found", message: message("100") });
  reader.fetchResponses.push({
    status: "found",
    message: message("110", undefined, {
      author: { id: "bot", username: "bot", bot: true },
      content: "",
    }),
  });
  const service = new ConversationWindowService(reader, repository, () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));

  const result = JSON.parse(
    (await context?.toolContext.readEarlierMessages(1, new AbortController().signal)) as string,
  ) as { messages: Array<{ text: string }>; has_more: boolean; stop_reason: string | null };

  // 801 より前は走査できていないので、位置 110 の返答を先に返すと「新しい方から」に反する。
  expect(result.messages).toHaveLength(0);
  expect(result.has_more).toBe(true);
  expect(result.stop_reason).toBe("fetch_failed");
});

test("truncateTextByBytes backs off at a multibyte UTF-8 boundary", () => {
  const text = "日本語😀abc";
  const maxBytes = 10;
  const encoded = new TextEncoder().encode(text);
  const result = truncateTextByBytes(text, maxBytes);
  const resultBytes = new TextEncoder().encode(result);

  expect(result).toBe("日本語");
  expect(resultBytes.byteLength).toBeLessThanOrEqual(maxBytes);
  expect(new TextDecoder().decode(resultBytes)).toBe(result);
  expect(new TextDecoder().decode(encoded.slice(0, resultBytes.byteLength + 1))).toContain("�");
  expect(new TextEncoder().encode(`${result}😀`).byteLength).toBeGreaterThan(maxBytes);
});

test("read_earlier_messages truncates a message larger than the whole budget to fit it", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));
  reader.listResponses.push({
    status: "ok",
    messages: [message("900", undefined, { content: "日".repeat(5_000) })],
  });

  const budget = 2_000;
  const raw = (await context?.toolContext.readEarlierMessages(
    1,
    new AbortController().signal,
    budget,
  )) as string;
  const result = JSON.parse(raw) as {
    messages: Array<{ text: string; truncated: boolean }>;
  };

  expect(estimateToolResultTokens(raw)).toBeLessThanOrEqual(budget);
  expect(estimateToolResultTokens(raw)).toBeGreaterThan(budget - 100);
  expect(result.messages[0]?.truncated).toBe(true);
  expect(result.messages[0]?.text.length).toBeGreaterThan(1_500);
});

test("read_earlier_messages advances past an entirely ineligible page", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [] });
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 100 }, (_, index) =>
      message(String(801 + index), undefined, {
        author: { id: "other-bot", username: "other", bot: true },
      }),
    ),
  });
  reader.listResponses.push({ status: "ok", messages: [message("700")] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));
  const result = await context?.toolContext.readEarlierMessages(1, new AbortController().signal);

  expect(result).toBeString();
  const parsed = JSON.parse(result as string) as { messages: Array<{ ref: string }> };
  expect(parsed.messages).toHaveLength(1);
  expect(reader.listQueries[2]).toMatchObject({ before: "801" });
});

test("read_earlier_messages restores deferred large messages and reports has_more", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));
  reader.listResponses.push({
    status: "ok",
    messages: [
      message("900", new Date(NOW - 3_000).toISOString(), { content: "a".repeat(8_000) }),
      message("901", new Date(NOW - 2_000).toISOString(), { content: "b".repeat(8_000) }),
      message("902", new Date(NOW - 1_000).toISOString(), { content: "c".repeat(8_000) }),
    ],
  });

  // 8,000 ASCII characters are about 2,000 tokens, so one message fits in 3,000.
  const read = async (count: number): Promise<string> =>
    (await context?.toolContext.readEarlierMessages(
      count,
      new AbortController().signal,
      3_000,
    )) as string;
  const first = JSON.parse(await read(3)) as {
    messages: Array<{ ref: string; text: string }>;
    has_more: boolean;
  };
  const second = JSON.parse(await read(1)) as { messages: Array<{ text: string }> };
  const third = JSON.parse(await read(1)) as { messages: Array<{ text: string }> };

  expect(first.messages).toHaveLength(1);
  expect(first.messages[0]?.text).toBe("c".repeat(8_000));
  expect(first.has_more).toBe(true);
  expect(second.messages[0]?.text).toBe("b".repeat(8_000));
  expect(third.messages[0]?.text).toBe("a".repeat(8_000));
});

test("reports has_more and no stop_reason when the budget returns only part of the count", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("100000", new Date(NOW).toISOString())));

  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 100 }, (_, index) =>
      message(String(900 + index), undefined, {
        ...(index >= 40 && {
          author: { id: "other-bot", username: "other", bot: true },
        }),
      }),
    ),
  });
  const first = JSON.parse(
    (await context?.toolContext.readEarlierMessages(20, new AbortController().signal)) as string,
  ) as { messages: unknown[] };
  const second = JSON.parse(
    (await context?.toolContext.readEarlierMessages(20, new AbortController().signal)) as string,
  ) as { messages: unknown[] };
  expect(first.messages).toHaveLength(20);
  expect(second.messages).toHaveLength(20);

  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 20 }, (_, index) =>
      message(String(700 + index), new Date(NOW - 1_000).toISOString(), {
        content: "x".repeat(8_000),
      }),
    ),
  });
  const third = JSON.parse(
    (await context?.toolContext.readEarlierMessages(
      20,
      new AbortController().signal,
      10_000,
    )) as string,
  ) as { messages: unknown[]; has_more: boolean; stop_reason: string | null };

  expect(third.messages.length).toBeGreaterThan(0);
  expect(third.messages.length).toBeLessThan(20);
  expect(third.has_more).toBe(true);
  expect(third.stop_reason).toBeNull();
});

test("the reply target is already counted and does not appear twice while paging", async () => {
  const reader = new FakeReader();
  const target = message("800");
  reader.listResponses.push({ status: "ok", messages: [] });
  reader.fetchResponses.push({ status: "found", message: target });
  reader.listResponses.push({ status: "ok", messages: [target] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(
    input(
      message("1000", new Date(NOW).toISOString(), {
        message_reference: { channel_id: "channel", message_id: "800" },
      }),
    ),
  );

  const result = await context?.toolContext.readEarlierMessages(5, new AbortController().signal);
  const parsed = JSON.parse(result as string) as {
    messages: unknown[];
    has_more: boolean;
  };
  expect(context?.replyTarget?.ref).toBe("m1");
  expect(parsed.messages).toEqual([{ ref: "m1" }]);
  expect(parsed.has_more).toBe(false);
  expect(reader.listQueries[1]).toEqual({ before: "1000", limit: 100 });
  expect(parsed).not.toHaveProperty("note");
});

test("an empty result with nothing older says that it is not an error", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [message("999")] });
  reader.listResponses.push({ status: "ok", messages: [message("999")] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));

  const result = await context?.toolContext.readEarlierMessages(5, new AbortController().signal);
  const parsed = JSON.parse(result as string) as Record<string, unknown>;

  expect(parsed).toEqual({
    messages: [],
    has_more: false,
    stop_reason: null,
    note: NOTHING_OLDER_NOTE,
  });
  // The empty report is exempt from the result budget only while it stays fixed-size.
  expect(estimateToolResultTokens(result as string)).toBeLessThanOrEqual(
    FIXED_RESULT_TOKENS - CALL_ID_TOKEN_ALLOWANCE,
  );
});

test("an empty result without more history but with a stop reason carries no note", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [] });
  let allowed = true;
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build({
    ...input(message("1000", new Date(NOW).toISOString())),
    authorize: async () => allowed,
  });

  allowed = false;
  const result = await context?.toolContext.readEarlierMessages(5, new AbortController().signal);
  const parsed = JSON.parse(result as string) as Record<string, unknown>;

  expect(parsed).toEqual({ messages: [], has_more: false, stop_reason: "no_permission" });
});

test("the reply target's reference keeps its place in the chronological order", async () => {
  const reader = new FakeReader();
  const target = message("800", new Date(NOW - 2_000).toISOString());
  const older = message("700", new Date(NOW - 3_000).toISOString());
  const newer = message("900", new Date(NOW - 1_500).toISOString());
  reader.listResponses.push({ status: "ok", messages: [] });
  reader.fetchResponses.push({ status: "found", message: target });
  reader.listResponses.push({ status: "ok", messages: [newer, target, older] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(
    input(
      message("1000", new Date(NOW).toISOString(), {
        message_reference: { channel_id: "channel", message_id: "800" },
      }),
    ),
  );

  const parsed = JSON.parse(
    (await context?.toolContext.readEarlierMessages(5, new AbortController().signal)) as string,
  ) as { messages: Array<{ ref?: string; text?: string }> };

  expect(parsed.messages.map((entry) => entry.text ?? `ref:${entry.ref}`)).toEqual([
    "message-700",
    "ref:m1",
    "message-900",
  ]);
});

test("read_earlier_messages orders same-millisecond messages by id across pages", async () => {
  const reader = new FakeReader();
  const sameTime = new Date(NOW - 5_000).toISOString();
  const firstPage = [
    message("100", sameTime),
    ...Array.from({ length: 99 }, (_, index) =>
      message(String(101 + index), sameTime, {
        author: { id: "other-bot", username: "other-bot", bot: true },
      }),
    ),
  ];
  reader.listResponses.push({ status: "ok", messages: [] });
  reader.listResponses.push({ status: "ok", messages: firstPage });
  reader.listResponses.push({
    status: "ok",
    messages: [message("98", sameTime), message("99", sameTime)],
  });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));

  const parsed = JSON.parse(
    (await context?.toolContext.readEarlierMessages(2, new AbortController().signal)) as string,
  ) as { messages: Array<{ text: string }> };

  // 同じミリ秒なので、新しい方の 2 件は message ID で決まる。
  expect(parsed.messages.map((entry) => entry.text)).toEqual(["message-99", "message-100"]);
});

test("read_earlier_messages has no call or total-message cap", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 20 }, (_, index) => message(String(900 + index))),
  });
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 100 }, (_, index) => message(String(700 + index))),
  });
  reader.listResponses.push({
    status: "ok",
    messages: Array.from({ length: 30 }, (_, index) => message(String(600 + index))),
  });
  const authorize = mock(async () => true);
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build({
    ...input(message("1000", new Date(NOW).toISOString())),
    authorize,
  });

  authorize.mockClear();
  const results: Array<{ messages: unknown[]; stop_reason: string | null }> = [];
  for (const count of [100, 20, 5, 5]) {
    results.push(
      JSON.parse(
        (await context?.toolContext.readEarlierMessages(
          count,
          new AbortController().signal,
        )) as string,
      ) as { messages: unknown[]; stop_reason: string | null },
    );
  }

  expect(results.map((result) => result.messages.length)).toEqual([100, 20, 5, 5]);
  expect(results.every((result) => result.stop_reason === null)).toBe(true);
  expect(authorize).toHaveBeenCalledTimes(4);
});

test("read_earlier_messages reports no_permission on every unauthorized call", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [] });
  let allowBuild = true;
  const authorize = mock(async () => allowBuild);
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build({
    ...input(message("1000", new Date(NOW).toISOString())),
    authorize,
  });

  allowBuild = false;
  authorize.mockClear();
  const reasons: string[] = [];
  for (let call = 0; call < 4; call++) {
    const result = JSON.parse(
      (await context?.toolContext.readEarlierMessages(1, new AbortController().signal)) as string,
    ) as { stop_reason: string; has_more: boolean };
    reasons.push(result.stop_reason);
  }

  expect(reasons).toEqual(["no_permission", "no_permission", "no_permission", "no_permission"]);
  expect(authorize).toHaveBeenCalledTimes(4);
  expect(reader.listQueries).toHaveLength(1);
});

test("read_earlier_messages returns messages older than 24 hours", async () => {
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));
  reader.listResponses.push({
    status: "ok",
    messages: [
      message("800", new Date(NOW - 30 * 24 * 60 * 60 * 1000).toISOString()),
      message("900", new Date(NOW - 25 * 60 * 60 * 1000).toISOString()),
      message("901", new Date(NOW - 1 * 60 * 60 * 1000).toISOString()),
    ],
  });

  const parsed = JSON.parse(
    (await context?.toolContext.readEarlierMessages(5, new AbortController().signal)) as string,
  ) as { messages: Array<{ text: string }>; has_more: boolean; stop_reason: string | null };

  expect(parsed.messages.map((entry) => entry.text)).toEqual([
    "message-800",
    "message-900",
    "message-901",
  ]);
  expect(parsed.has_more).toBe(false);
  expect(parsed.stop_reason).toBeNull();
});

test("memoizes a deleted exchange across raw pages and reply-target lookup", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "900",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const missingPage: ReplyPage = { pageMsgId: "9999", triggerMsgId: "900", seq: 0 };
  const repository = records();
  repository.findByTrigger = mock((id: string) => (id === "900" ? replyRecord : null));
  repository.findByPage = mock((id: string) =>
    id === "900" || id === "9999" || (Number(id) >= 901 && Number(id) <= 913) ? replyRecord : null,
  );
  repository.listPages = mock(() => [missingPage]);
  reader.listResponses.push({
    status: "ok",
    messages: [
      message("900"),
      ...Array.from({ length: 13 }, (_, index) =>
        message(String(901 + index), new Date(NOW - 1_000).toISOString(), {
          author: { id: "bot", username: "bot", bot: true },
        }),
      ),
    ],
  });
  const service = new ConversationWindowService(reader, repository, () => NOW);
  const context = await service.build(
    input(
      message("1000", new Date(NOW).toISOString(), {
        message_reference: { channel_id: "channel", message_id: "900" },
      }),
    ),
  );

  expect(context?.messages).toEqual([]);
  expect(context?.replyTarget).toBeUndefined();
  expect(reader.fetchQueries).toEqual(["9999"]);
});

test("removes a trigger when reply-target lookup confirms its deletion", async () => {
  const reader = new FakeReader();
  const replyRecord: ReplyRecord = {
    triggerMsgId: "100",
    channelId: "channel",
    guildId: "guild",
    status: "pending",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByTrigger = mock((id: string) => (id === "100" ? replyRecord : null));
  repository.findByPage = mock((id: string) => (id === "101" ? replyRecord : null));
  repository.listPages = mock(() => [{ pageMsgId: "101", triggerMsgId: "100", seq: 0 }]);
  reader.listResponses.push({ status: "ok", messages: [message("100")] });
  reader.fetchResponses.push(
    { status: "failed", error: new Error("temporary failure") },
    { status: "not-found" },
  );

  const service = new ConversationWindowService(reader, repository, () => NOW);
  const context = await service.build(
    input(
      message("200", new Date(NOW).toISOString(), {
        message_reference: { channel_id: "channel", message_id: "101" },
      }),
    ),
  );

  expect(context?.messages).toEqual([]);
  expect(context?.replyTarget).toBeUndefined();
  expect(reader.fetchQueries).toEqual(["101", "101"]);
});

test("excludes an attachment exchange after the message re-fetch confirms deletion", async () => {
  const trigger = message("100", undefined, {
    attachments: [
      {
        id: "attachment",
        filename: "file.png",
        url: "https://cdn.discordapp.com/attachments/1/file.png",
        content_type: "image/png",
        size: 1,
      },
    ],
  });
  const page = message("101", undefined, {
    author: { id: "bot", username: "bot", bot: true },
    content: "",
  });
  const replyRecord: ReplyRecord = {
    triggerMsgId: "100",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByTrigger = mock((id: string) => (id === "100" ? replyRecord : null));
  repository.findByPage = mock((id: string) => (id === "101" ? replyRecord : null));
  repository.listPages = mock(() => [{ pageMsgId: "101", triggerMsgId: "100", seq: 0 }]);
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [trigger] });
  reader.fetchResponses.push({ status: "found", message: page });
  const service = new ConversationWindowService(reader, repository, () => NOW);
  const context = await service.build(input(message("102", new Date(NOW).toISOString())));

  reader.fetchResponses.push({ status: "not-found" });
  const attachmentResult = await context?.toolContext.viewAttachment(
    "m1",
    1,
    "model",
    new AbortController().signal,
  );
  reader.listResponses.push({ status: "ok", messages: [page] });
  const readResult = JSON.parse(
    (await context?.toolContext.readEarlierMessages(1, new AbortController().signal)) as string,
  ) as { messages: unknown[] };

  expect(attachmentResult).toBe('{"error":"attachment_unavailable"}');
  expect(readResult.messages).toEqual([]);
});

test("keeps an exchange when its pinned attachment is gone but the message remains", async () => {
  const trigger = message("100", undefined, {
    attachments: [
      {
        id: "attachment",
        filename: "file.png",
        url: "https://cdn.discordapp.com/attachments/1/file.png",
        content_type: "image/png",
        size: 1,
      },
    ],
  });
  const page = message("101", undefined, {
    author: { id: "bot", username: "bot", bot: true },
    content: "",
  });
  const replyRecord: ReplyRecord = {
    triggerMsgId: "100",
    channelId: "channel",
    guildId: "guild",
    status: "completed",
    pageCount: 1,
    finalizedAt: NOW - 1_000,
    settledAt: NOW - 1_000,
    createdAt: NOW - 2_000,
  };
  const repository = records();
  repository.findByTrigger = mock((id: string) => (id === "100" ? replyRecord : null));
  repository.findByPage = mock((id: string) => (id === "101" ? replyRecord : null));
  repository.listPages = mock(() => [{ pageMsgId: "101", triggerMsgId: "100", seq: 0 }]);
  const reader = new FakeReader();
  reader.listResponses.push({ status: "ok", messages: [trigger] });
  reader.fetchResponses.push({ status: "found", message: page });
  const service = new ConversationWindowService(reader, repository, () => NOW);
  const context = await service.build(input(message("102", new Date(NOW).toISOString())));

  reader.fetchResponses.push({ status: "found", message: { ...trigger, attachments: [] } });
  const attachmentResult = await context?.toolContext.viewAttachment(
    "m1",
    1,
    "model",
    new AbortController().signal,
  );
  reader.listResponses.push({ status: "ok", messages: [page] });
  const readResult = JSON.parse(
    (await context?.toolContext.readEarlierMessages(1, new AbortController().signal)) as string,
  ) as { messages: unknown[] };

  expect(attachmentResult).toBe('{"error":"attachment_unavailable"}');
  expect(readResult.messages).toHaveLength(1);
});

test("returns a split reply whose first page is older than 24 hours", async () => {
  const buildRead = async (oldPageTimestamp: string): Promise<{ messages: unknown[] }> => {
    const reader = new FakeReader();
    const replyRecord: ReplyRecord = {
      triggerMsgId: "900",
      channelId: "channel",
      guildId: "guild",
      status: "completed",
      pageCount: 2,
      finalizedAt: NOW - 1_000,
      settledAt: NOW - 1_000,
      createdAt: NOW - 2_000,
    };
    const repository = records();
    repository.findByPage = mock((id: string) => (id === "901" ? replyRecord : null));
    repository.findByTrigger = mock(() => null);
    repository.listPages = mock(() => [
      { pageMsgId: "800", triggerMsgId: "900", seq: 0 },
      { pageMsgId: "901", triggerMsgId: "900", seq: 1 },
    ]);
    const trigger = message("900", new Date(NOW - 60 * 60 * 1000).toISOString());
    const oldPage = message("800", oldPageTimestamp, {
      author: { id: "bot", username: "bot", bot: true },
    });
    const recentPage = message("901", new Date(NOW - 30 * 60 * 1000).toISOString(), {
      author: { id: "bot", username: "bot", bot: true },
    });
    reader.listResponses.push({ status: "ok", messages: [] });
    reader.listResponses.push({ status: "ok", messages: [recentPage] });
    reader.fetchResponses.push({ status: "found", message: trigger });
    reader.fetchResponses.push({ status: "found", message: oldPage });
    const service = new ConversationWindowService(reader, repository, () => NOW);
    const context = await service.build(input(message("1000", new Date(NOW).toISOString())));
    return JSON.parse(
      (await context?.toolContext.readEarlierMessages(1, new AbortController().signal)) as string,
    ) as { messages: unknown[] };
  };

  const dayOld = await buildRead(new Date(NOW - 25 * 60 * 60 * 1000).toISOString());
  const recent = await buildRead(new Date(NOW - 2 * 60 * 60 * 1000).toISOString());
  expect(dayOld.messages).toHaveLength(1);
  expect(recent.messages).toHaveLength(1);
});

test("aborting read_earlier_messages leaves its cursor, buffer, and shown set unchanged", async () => {
  const listQueries: Array<Record<string, string | number>> = [];
  let listCall = 0;
  let releaseDelayed: (() => void) | undefined;
  let delayed = true;
  const reader: IDiscordMessageReader = {
    list: mock(
      async (
        _channelId: string,
        query: { before?: string; after?: string; limit: number },
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageListResult> => {
        if (!budget.consume()) return { status: "failed", messages: [] };
        listQueries.push(query);
        listCall += 1;
        if (listCall === 1) return { status: "ok", messages: [] };
        if (delayed) {
          return new Promise((resolve) => {
            releaseDelayed = () => resolve({ status: "ok", messages: [message("900")] });
          });
        }
        return { status: "ok", messages: [message("900"), message("901")] };
      },
    ),
    fetch: mock(
      async (
        _channelId: string,
        _messageId: string,
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageFetchResult> => {
        if (!budget.consume())
          return { status: "failed", error: new Error("REST budget exhausted") };
        return { status: "not-found" };
      },
    ),
  };
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));
  const controller = new AbortController();
  const pending = context?.toolContext.readEarlierMessages(2, controller.signal);
  while (!releaseDelayed) await Bun.sleep(0);
  controller.abort();
  releaseDelayed();
  const aborted = JSON.parse((await pending) as string) as { stop_reason: string };

  delayed = false;
  const next = JSON.parse(
    (await context?.toolContext.readEarlierMessages(2, new AbortController().signal)) as string,
  ) as { messages: unknown[] };
  expect(aborted.stop_reason).toBe("fetch_failed");
  expect(listQueries).toHaveLength(3);
  expect(listQueries[2]).toEqual({ before: "1000", limit: 100 });
  expect(next.messages).toHaveLength(2);
});

test("a timed-out build cannot install a late window state", async () => {
  let releaseFirst: (() => void) | undefined;
  let listCall = 0;
  const reader: IDiscordMessageReader = {
    list: mock(
      async (
        _channelId: string,
        _query: { before?: string; after?: string; limit: number },
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageListResult> => {
        if (!budget.consume()) return { status: "failed", messages: [] };
        listCall += 1;
        if (listCall === 1) {
          return new Promise((resolve) => {
            releaseFirst = () => resolve({ status: "ok", messages: [message("900")] });
          });
        }
        return { status: "ok", messages: [] };
      },
    ),
    fetch: mock(async (): Promise<DiscordMessageFetchResult> => ({ status: "not-found" })),
  };
  const service = new ConversationWindowService(
    reader,
    records(),
    () => NOW,
    async () => true,
    5,
  );
  await onFakeClock(async () => {
    const first = service.build(input(message("1000", new Date(NOW).toISOString())));
    expect(await first).toBeNull();
    expect(listCall).toBe(1);
    releaseFirst?.();
    await Bun.sleep(20);
    const states = (service as unknown as { states: Map<string, unknown> }).states;
    expect(states.size).toBe(0);

    const second = await service.build(input(message("1001", new Date(NOW).toISOString())));
    expect(second).not.toBeNull();
  });
  expect(listCall).toBe(2);
  expect(reader.fetch).not.toHaveBeenCalled();
});

test("the authorization step is covered by the window-fetch deadline", async () => {
  let releaseAuthorize: (() => void) | undefined;
  const reader: IDiscordMessageReader = {
    list: mock(async (): Promise<DiscordMessageListResult> => ({ status: "ok", messages: [] })),
    fetch: mock(async (): Promise<DiscordMessageFetchResult> => ({ status: "not-found" })),
  };
  const service = new ConversationWindowService(
    reader,
    records(),
    () => NOW,
    async () => true,
    5,
  );
  const slowAuthorize = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      releaseAuthorize = () => resolve(true);
    });
  await onFakeClock(async () => {
    const result = await service.build({
      ...input(message("1000", new Date(NOW).toISOString())),
      authorize: slowAuthorize,
    });

    expect(result).toBeNull();
    expect(reader.list).not.toHaveBeenCalled();
    releaseAuthorize?.();
    await Bun.sleep(20);
  });
  const states = (service as unknown as { states: Map<string, unknown> }).states;
  expect(states.size).toBe(0);
});

test("a timeout during reply-target resolution cannot install a window state", async () => {
  let releaseTarget: (() => void) | undefined;
  const reader: IDiscordMessageReader = {
    list: mock(
      async (
        _channelId: string,
        _query: { before?: string; after?: string; limit: number },
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageListResult> => {
        if (!budget.consume()) return { status: "failed", messages: [] };
        return { status: "ok", messages: [message("900")] };
      },
    ),
    fetch: mock(
      async (
        _channelId: string,
        _messageId: string,
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageFetchResult> => {
        if (!budget.consume())
          return { status: "failed", error: new Error("REST budget exhausted") };
        return new Promise((resolve) => {
          releaseTarget = () => resolve({ status: "not-found" });
        });
      },
    ),
  };
  const service = new ConversationWindowService(
    reader,
    records(),
    () => NOW,
    async () => true,
    5,
  );
  const current = message("1000", new Date(NOW).toISOString(), {
    message_reference: { message_id: "800", channel_id: "channel" },
  });
  await onFakeClock(async () => {
    const first = service.build(input(current));
    expect(await first).toBeNull();
    expect(reader.fetch).toHaveBeenCalledTimes(1);
    releaseTarget?.();
    await Bun.sleep(20);
  });

  const states = (service as unknown as { states: Map<string, unknown> }).states;
  expect(states.size).toBe(0);
});

test("a newer build wins when an older build for the same channel resolves after it", async () => {
  const listQueries: Array<Record<string, string | number>> = [];
  const fetchQueries: string[] = [];
  let releaseOld: (() => void) | undefined;
  const reader: IDiscordMessageReader = {
    list: mock(
      async (
        _channelId: string,
        query: { before?: string; after?: string; limit: number },
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageListResult> => {
        if (!budget.consume()) return { status: "failed", messages: [] };
        listQueries.push(query);
        if (query.before === "199") {
          return new Promise((resolve) => {
            releaseOld = () =>
              resolve({
                status: "ok",
                messages: [message("100"), message("101"), message("102")],
              });
          });
        }
        return { status: "ok", messages: [message("900"), message("901")] };
      },
    ),
    fetch: mock(
      async (
        _channelId: string,
        id: string,
        budget: DiscordRestBudget,
      ): Promise<DiscordMessageFetchResult> => {
        if (!budget.consume())
          return { status: "failed", error: new Error("REST budget exhausted") };
        fetchQueries.push(id);
        return { status: "found", message: message(id) };
      },
    ),
  };
  const service = new ConversationWindowService(reader, records(), () => NOW);

  const older = service.build(input(message("199", new Date(NOW).toISOString())));
  while (!releaseOld) await Bun.sleep(0);
  const newer = await service.build(input(message("999", new Date(NOW).toISOString())));

  expect(newer?.windowStartMessageId).toBe("900");
  releaseOld?.();
  const olderResult = await older;
  expect(olderResult?.windowStartMessageId).toBe("100");

  const third = await service.build(input(message("1000", new Date(NOW).toISOString())));
  expect(third?.windowStartMessageId).toBe("900");
  expect(fetchQueries).toContain("900");
  expect(fetchQueries).not.toContain("100");
  expect(listQueries).toHaveLength(3);
});

test("sweeps stale channel states on access", async () => {
  let now = NOW;
  const reader = new FakeReader();
  reader.listResponses.push(
    { status: "ok", messages: [] },
    { status: "ok", messages: [] },
    { status: "ok", messages: [] },
  );
  const service = new ConversationWindowService(reader, records(), () => now);
  await service.build(input(message("1000", new Date(now).toISOString(), { channel_id: "one" })));
  await service.build(input(message("1001", new Date(now).toISOString(), { channel_id: "two" })));
  now += WINDOW_REBUILD_AFTER_MS + 1;
  await service.build(input(message("1002", new Date(now).toISOString(), { channel_id: "three" })));

  const states = (service as unknown as { states: Map<string, unknown> }).states;
  expect(states.size).toBe(1);
  expect(states.has("three")).toBe(true);

  reader.listResponses.push({ status: "ok", messages: [] });
  await service.build(input(message("1003", new Date(now).toISOString(), { channel_id: "one" })));

  expect(reader.fetchQueries).toEqual([]);
  expect(reader.listQueries.at(-1)).toEqual({ before: "1003", limit: 100 });
});

test("reactions read with the history reach the window and read_earlier_messages", async () => {
  const reader = new FakeReader();
  const reacted = (id: string): RawDiscordMessage =>
    message(id, undefined, { reactions: [{ count: 2, emoji: { id: null, name: "👍" } }] });
  reader.listResponses.push({ status: "ok", messages: [reacted("999")] });
  const service = new ConversationWindowService(reader, records(), () => NOW);
  const context = await service.build(input(message("1000", new Date(NOW).toISOString())));

  expect(context?.messages[0]?.reactions).toBe("[リアクション 👍 2]");

  reader.listResponses.push({ status: "ok", messages: [reacted("998"), reacted("999")] });
  const result = JSON.parse(
    (await context?.toolContext.readEarlierMessages(5, new AbortController().signal)) as string,
  ) as { messages: Array<{ reactions?: string }> };
  expect(result.messages.map((entry) => entry.reactions)).toEqual(["[リアクション 👍 2]"]);
});

test("leaves out a reply that was regenerated after the window began reading", async () => {
  for (const [settledAt, shown] of [
    [NOW - 1, 1],
    [NOW + 1, 0],
  ]) {
    const replyRecord: ReplyRecord = {
      triggerMsgId: "90",
      channelId: "channel",
      guildId: "guild",
      status: "completed",
      pageCount: 1,
      finalizedAt: NOW - 1_000,
      settledAt,
      createdAt: NOW - 2_000,
    };
    const repository = records();
    repository.findByTrigger = mock((id: string) => (id === "90" ? replyRecord : null));
    repository.findByPage = mock((id: string) => (id === "100" ? replyRecord : null));
    repository.listPages = mock(() => [{ pageMsgId: "100", triggerMsgId: "90", seq: 0 }]);
    const reader = new FakeReader();
    reader.listResponses.push({
      status: "ok",
      messages: [
        message("100", undefined, {
          author: { id: "bot", username: "bot", bot: true },
          content: "",
        }),
      ],
    });
    reader.fetchResponses.push({ status: "found", message: message("90") });
    const service = new ConversationWindowService(reader, repository, () => NOW);
    const context = await service.build(input(message("102", new Date(NOW + 5).toISOString())));
    expect(context?.messages).toHaveLength(shown);
  }
});
