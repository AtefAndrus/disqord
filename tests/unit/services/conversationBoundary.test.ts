import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ConversationBoundaryRepository } from "../../../src/db/repositories/conversationBoundary";
import { ReplyRecordRepository } from "../../../src/db/repositories/replyRecord";
import { applyMigrations } from "../../../src/db/schema";
import { estimateToolResultTokens } from "../../../src/llm/contextBudget";
import {
  type BuildConversationWindowInput,
  CONVERSATION_REST_LIMIT,
  type ConversationWindowContext,
  ConversationWindowService,
  type ReadEarlierMessageResult,
  TOOL_REST_LIMIT,
  WINDOW_REBUILD_AFTER_MS,
  WINDOW_SHRUNK_MESSAGE_LIMIT,
} from "../../../src/services/conversationWindow";
import type { IDiscordMessageReader } from "../../../src/services/discordMessageReader";
import type { RawDiscordMessage } from "../../../src/utils/discordMessageNormalizer";

const NOW = Date.parse("2026-12-10T00:00:00.000Z");
const CHANNEL = "channel";

function message(id: number, fields: Partial<RawDiscordMessage> = {}): RawDiscordMessage {
  return {
    id: String(id),
    channel_id: CHANNEL,
    guild_id: "guild",
    timestamp: new Date(NOW - (10_000 - id)).toISOString(),
    author: { id: "user", username: "user" },
    content: `message-${id}`,
    ...fields,
  };
}

function botPoll(id: number, trigger: number): RawDiscordMessage {
  return message(id, {
    content: "",
    author: { id: "bot", username: "bot", bot: true },
    poll: {
      question: { text: "Which topic?" },
      answers: [{ answer_id: 1, poll_media: { text: "First" } }],
      allow_multiselect: false,
    },
    type: 19,
    message_reference: { message_id: String(trigger) },
  });
}

function pollResult(id: number, poll: RawDiscordMessage): RawDiscordMessage {
  return message(id, {
    author: poll.author,
    type: 46,
    message_reference: { message_id: poll.id },
    embeds: [
      {
        type: "poll_result",
        fields: [
          { name: "poll_question_text", value: "Which topic?" },
          { name: "total_votes", value: "0" },
        ],
      },
    ],
  });
}

function current(id: number, fields?: Partial<RawDiscordMessage>): BuildConversationWindowInput {
  return {
    current: message(id, fields),
    userId: "user",
    guildId: "guild",
    botUserId: "bot",
    botUser: {},
    channel: {},
    historyEnabled: true,
    authorize: async () => true,
  };
}

function setup(
  db: Database,
  now: () => number = () => NOW,
): {
  boundaries: ConversationBoundaryRepository;
  records: ReplyRecordRepository;
  service: ConversationWindowService;
  messages: Map<string, RawDiscordMessage>;
  fetches: string[];
  hideFromWindow: Set<string>;
  failFetch: Set<string>;
  place: (id: number, present?: boolean) => void;
  addReply: (trigger: number, ...pages: number[]) => void;
} {
  applyMigrations(db);
  const boundaries = new ConversationBoundaryRepository(db);
  const records = new ReplyRecordRepository(db);
  const messages = new Map<string, RawDiscordMessage>();
  const hideFromWindow = new Set<string>();
  const failFetch = new Set<string>();
  const fetches: string[] = [];
  const reader: IDiscordMessageReader = {
    list: async (_channel, { before, after, limit }, budget) => {
      if (!budget.consume()) return { status: "failed", messages: [] };
      const sorted = [...messages.values()]
        .filter(
          ({ id }) =>
            (before ? Number(id) < Number(before) : Number(id) > Number(after)) &&
            (budget.limit === TOOL_REST_LIMIT || !hideFromWindow.has(id)),
        )
        .sort((a, b) => Number(a.id) - Number(b.id));
      return { status: "ok", messages: before ? sorted.slice(-limit) : sorted.slice(0, limit) };
    },
    fetch: async (_channel, id, budget) => {
      if (!budget.consume()) return { status: "failed", error: new Error("budget exhausted") };
      fetches.push(id);
      if (failFetch.has(id)) return { status: "failed", error: new Error("temporary failure") };
      const item = messages.get(id);
      return item ? { status: "found", message: item } : { status: "not-found" };
    },
  };
  const place = (id: number, present = true): void => {
    boundaries.create({
      messageId: String(id),
      channelId: CHANNEL,
      guildId: "guild",
      createdBy: "user",
      createdAt: Date.parse(message(id).timestamp),
    });
    if (present) messages.set(String(id), message(id));
  };
  const addReply = (trigger: number, ...pages: number[]): void => {
    const triggerMsgId = String(trigger);
    records.createPending({ triggerMsgId, channelId: CHANNEL, guildId: "guild" });
    for (const page of pages) {
      const reply = message(page, {
        author: { id: "bot", username: "bot", bot: true },
        components: [{ type: 17, components: [{ type: 10, content: `reply-${page}` }] }],
      });
      messages.set(reply.id, reply);
      records.appendPage(triggerMsgId, reply.id);
    }
    records.finalize(
      triggerMsgId,
      "completed",
      pages.length,
      Date.parse(message(Math.max(...pages)).timestamp),
    );
  };
  return {
    boundaries,
    records,
    messages,
    fetches,
    hideFromWindow,
    failFetch,
    place,
    addReply,
    service: new ConversationWindowService(
      reader,
      records,
      now,
      undefined,
      undefined,
      undefined,
      boundaries,
    ),
  };
}

async function read(
  context: ConversationWindowContext | null,
  count: number,
  budget?: number,
): Promise<ReadEarlierMessageResult> {
  if (!context) throw new Error("expected a conversation window");
  const result = await context.toolContext.readEarlierMessages(
    count,
    new AbortController().signal,
    budget,
  );
  if (typeof result !== "string") throw new Error("expected a text tool result");
  return JSON.parse(result) as ReadEarlierMessageResult;
}

test("scopes boundaries to the channel and orders snowflakes across digit lengths", () => {
  using db = new Database(":memory:");
  const { boundaries, place } = setup(db);
  place(999);
  place(1000);
  boundaries.create({
    messageId: "1001",
    guildId: "other",
    channelId: "thread",
    createdBy: "moderator",
    createdAt: NOW,
  });
  applyMigrations(db);
  expect(boundaries.listBefore(CHANNEL, "1002").map(({ messageId }) => messageId)).toEqual([
    "1000",
    "999",
  ]);
  expect(boundaries.listBefore(CHANNEL, "1000").map(({ messageId }) => messageId)).toEqual(["999"]);
  expect(boundaries.deleteGuildsNotIn(["guild"])).toBe(1);
  expect(boundaries.findByMessage("1001")).toBeNull();
  expect(boundaries.deleteByChannel(CHANNEL)).toBe(2);
  expect(boundaries.listBefore(CHANNEL, "1002")).toEqual([]);
});

test("keeps a late reply out after the window starts at a message newer than the boundary", async () => {
  using db = new Database(":memory:");
  const { messages, service, place, addReply } = setup(db);
  messages.set("900", message(900));
  place(910);
  messages.set("920", message(920));
  addReply(900, 925, 926);

  const first = await service.build(current(930));
  expect(first?.messages.map(({ id }) => id)).toEqual(["920"]);
  expect(first?.windowStartMessageId).toBe("920");
  messages.set("930", message(930));

  const extended = await service.build(current(940));
  expect(extended?.sessionId).toBe(first?.sessionId);
  expect(extended?.messages.map(({ id }) => id)).toEqual(["920", "930"]);
});

test.each(["window starts after the reply", "window is empty"])(
  "reads the reply only with its pre-boundary request when the %s",
  async (variant) => {
    using db = new Database(":memory:");
    const { messages, service, place, addReply } = setup(db);
    messages.set("900", message(900));
    place(910);
    addReply(900, 920, 925);
    const hasWindow = variant === "window starts after the reply";
    if (hasWindow) messages.set("940", message(940));
    const context = await service.build(current(950));
    expect(context?.windowStartMessageId).toBe(hasWindow ? "940" : "950");
    const result = await read(context, 1);
    expect(result.messages).toMatchObject([
      { text: "message-900", boundary_ref: "b1" },
      { text: "reply-920\nreply-925", boundary_ref: "b1" },
    ]);
    expect(result.boundaries).toEqual([
      { ref: "b1", message_id: "910", time: message(910).timestamp },
    ]);
    expect(result.has_more).toBe(false);
  },
);

test.each([
  ["after the notice", 940],
  ["between the poll and notice", 923],
  ["before the poll", 915],
  ["at the current message in an empty window", 950],
] as const)(
  "reads a poll and its notice with the pre-boundary request when the window starts %s",
  async (_variant, start) => {
    using db = new Database(":memory:");
    const { messages, service, place } = setup(db);
    messages.set("900", message(900));
    place(910);
    const poll = botPoll(920, 900);
    messages.set(poll.id, poll);
    messages.set("925", pollResult(925, poll));
    if (start !== 950) messages.set(String(start), message(start));

    const context = await service.build(current(950));
    expect(context?.windowStartMessageId).toBe(String(start));
    const result = await read(context, 1);
    expect(result.messages).toMatchObject([
      { text: "message-900", boundary_ref: "b1" },
      { poll: expect.stringContaining("Which topic?"), boundary_ref: "b1" },
      { text: expect.stringContaining('投票の締め切り "Which topic?"'), boundary_ref: "b1" },
    ]);
    expect(result.boundaries).toEqual([
      { ref: "b1", message_id: "910", time: message(910).timestamp },
    ]);
    expect(result.has_more).toBe(false);
  },
);

test.each([915, 940])(
  "groups a human poll's later closing notice with the poll when the window starts at %i",
  async (start) => {
    using db = new Database(":memory:");
    const { messages, service, place } = setup(db);
    const poll = message(900, {
      poll: {
        question: { text: "Which topic?" },
        answers: [{ answer_id: 1, poll_media: { text: "First" } }],
      },
    });
    messages.set(poll.id, poll);
    place(910);
    messages.set(String(start), message(start));
    messages.set("925", pollResult(925, poll));

    const context = await service.build(current(950));
    expect(context?.messages.map(({ id }) => id)).toEqual([String(start)]);
    expect(context?.windowStartMessageId).toBe(String(start));
    const result = await read(context, 1);
    expect(result.messages).toMatchObject([
      { kind: "user", poll: expect.stringContaining("Which topic?"), boundary_ref: "b1" },
      {
        kind: "user",
        text: expect.stringContaining('投票の締め切り "Which topic?"'),
        boundary_ref: "b1",
      },
    ]);
    expect(result.boundaries).toEqual([
      { ref: "b1", message_id: "910", time: message(910).timestamp },
    ]);
    expect(result.has_more).toBe(false);
  },
);

test("keeps the boundary when the message limit moves the window start forward", async () => {
  using db = new Database(":memory:");
  const { messages, service, place } = setup(db);
  place(910);
  for (let id = 920; id <= 920 + WINDOW_SHRUNK_MESSAGE_LIMIT; id++) {
    messages.set(String(id), message(id));
  }

  const context = await service.build(current(950));
  expect(context?.messages).toHaveLength(WINDOW_SHRUNK_MESSAGE_LIMIT);
  expect(context?.windowStartMessageId).toBe("921");
  expect(context?.boundary).toEqual({
    messageId: "910",
    createdAt: Date.parse(message(910).timestamp),
  });
});

test("reads both sides of the boundary after a long pause leaves the rebuilt window empty", async () => {
  using db = new Database(":memory:");
  let now = NOW;
  const { messages, service, place } = setup(db, () => now);
  messages.set("900", message(900));
  place(910);
  messages.set("920", message(920));
  const first = await service.build(current(930));
  expect(first?.messages.map(({ id }) => id)).toEqual(["920"]);

  now += WINDOW_REBUILD_AFTER_MS + 1;
  const context = await service.build(current(940, { timestamp: new Date(now).toISOString() }));
  expect(context?.sessionId).not.toBe(first?.sessionId);
  expect(context?.messages).toEqual([]);
  const earlier = await read(context, 2);
  expect(earlier.messages).toMatchObject([
    { text: "message-900", boundary_ref: "b1" },
    { text: "message-920" },
  ]);
  expect(earlier.messages[1]?.boundary_ref).toBeUndefined();
  expect(earlier.boundaries).toEqual([
    { ref: "b1", message_id: "910", time: message(910).timestamp },
  ]);
  expect(context?.windowStartMessageId).toBe("940");
});

test("keeps a message reachable by tool when extending shrinks an oversized window to empty", async () => {
  using db = new Database(":memory:");
  const { messages, service, place } = setup(db);
  place(910);
  const first = await service.build(current(920));
  expect(first?.messages).toEqual([]);
  const content = "x".repeat(36_000);
  messages.set("930", message(930, { content }));

  const context = await service.build(current(940));
  expect(context?.messages).toEqual([]);
  expect(context?.windowStartMessageId).toBe("940");
  const earlier = await read(context, 1);
  expect(earlier.messages).toMatchObject([{ text: content }]);
  expect(earlier.boundaries).toBeUndefined();
});

test("omits bot polls and notices for pre-boundary requests from the automatic window", async () => {
  using db = new Database(":memory:");
  const { messages, service, place } = setup(db);
  messages.set("900", message(900));
  place(910);
  messages.set("920", message(920));
  const poll = botPoll(930, 900);
  messages.set("930", poll);
  messages.set("940", botPoll(940, 920));
  messages.set("950", pollResult(950, poll));

  const context = await service.build(current(960, { message_reference: { message_id: "930" } }));
  expect(context?.messages.map(({ id }) => id)).toEqual(["920", "940"]);
  expect(context?.replyTarget?.id).toBe("930");
});

test.each(["remove row", "delete message"])(
  "%s rebuilds the window and restores the earlier side",
  async (operation) => {
    using db = new Database(":memory:");
    const { boundaries, messages, service, place } = setup(db);
    messages.set("900", message(900));
    place(910);
    messages.set("920", message(920));
    const before = await service.build(current(930));
    if (operation === "remove row") {
      boundaries.deleteByMessage("910");
      messages.delete("910");
    } else {
      messages.delete("910");
    }

    const after = await service.build(current(940));
    expect(before?.messages.map(({ id }) => id)).toEqual(["920"]);
    expect(after?.messages.map(({ id }) => id)).toEqual(["900", "920"]);
    expect(after?.sessionId).not.toBe(before?.sessionId);
    expect(after?.boundary).toBeUndefined();
    expect(boundaries.findByMessage("910")).toBeNull();
  },
);

test("a train of deleted boundaries yields no history and leaves the prior window intact", async () => {
  using db = new Database(":memory:");
  const { boundaries, messages, service, place } = setup(db);
  messages.set("900", message(900));
  place(910);
  messages.set("920", message(920));
  const window = await service.build(current(930));
  for (let i = 0; i < CONVERSATION_REST_LIMIT; i++) place(940 + i, false);

  expect(await service.build(current(990))).toBeNull();
  expect(boundaries.listBefore(CHANNEL, "990").map(({ messageId }) => messageId)).toEqual(["910"]);
  const next = await service.build(current(995));
  expect(next?.sessionId).toBe(window?.sessionId);
  expect(next?.messages.map(({ id }) => id)).toEqual(["920"]);
});

test("an unverifiable boundary stays in force and later boundaries never apply to an earlier trigger", async () => {
  using db = new Database(":memory:");
  const { boundaries, messages, service, place, fetches, failFetch } = setup(db);
  messages.set("900", message(900));
  place(910);
  messages.set("920", message(920));
  place(950);
  failFetch.add("910");

  const context = await service.build(current(940));
  expect(fetches).toEqual(["910"]);
  expect(context?.boundary?.messageId).toBe("910");
  expect(context?.messages.map(({ id }) => id)).toEqual(["920"]);
  expect(boundaries.findByMessage("910")).not.toBeNull();
});

test("explicit reply targets before the boundary retain human attachments and all bot pages", async () => {
  using db = new Database(":memory:");
  const { messages, service, place, addReply } = setup(db);
  messages.set(
    "900",
    message(900, {
      attachments: [
        {
          id: "photo",
          filename: "photo.png",
          url: "https://cdn.discordapp.com/photo.png",
          size: 20,
        },
      ],
    }),
  );
  addReply(900, 905, 906);
  place(910);

  const human = await service.build(current(930, { message_reference: { message_id: "900" } }));
  const bot = await service.build(current(940, { message_reference: { message_id: "906" } }));
  expect(human?.messages).toEqual([]);
  expect(human?.replyTarget?.attachments.map(({ filename }) => filename)).toEqual(["photo.png"]);
  expect(bot?.messages).toEqual([]);
  expect(bot?.replyTarget?.pageIds).toEqual(["905", "906"]);
});

test("tags messages from different boundaries and reuses those tags when reading only buffered messages", async () => {
  using db = new Database(":memory:");
  const { messages, service, place, fetches } = setup(db);
  for (const id of [901, 902, 912, 913]) messages.set(String(id), message(id));
  place(910);
  place(920);
  const context = await service.build(current(950));
  expect(context?.messages).toEqual([]);
  expect(context?.windowStartMessageId).toBe("950");

  const first = await read(context, 3);
  const markerByRef = new Map(
    first.boundaries?.map((boundary) => [boundary.ref, boundary.message_id]),
  );
  expect(
    first.messages.map((entry) => [
      "text" in entry && entry.text,
      markerByRef.get(entry.boundary_ref ?? ""),
    ]),
  ).toEqual([
    ["message-902", "910"],
    ["message-912", "920"],
    ["message-913", "920"],
  ]);
  expect(first.boundaries?.every(({ time }) => Number.isFinite(Date.parse(time)))).toBe(true);
  const second = await read(context, 1);
  expect(second.boundaries).toEqual(
    first.boundaries?.filter(({ message_id }) => message_id === "910"),
  );
  expect(second.messages[0]?.boundary_ref).toBe(first.messages[0]?.boundary_ref);
  expect(fetches).toEqual(["920", "910"]);
});

test("discards a deleted older boundary and falls back to the next verified boundary", async () => {
  using db = new Database(":memory:");
  const { boundaries, messages, service, place, fetches } = setup(db);
  messages.set("905", message(905));
  place(910, false);
  place(920);
  const result = await read(await service.build(current(950)), 1);
  expect(result.boundaries).toEqual([
    { ref: "b1", message_id: "920", time: message(920).timestamp },
  ]);
  expect(result.messages[0]?.boundary_ref).toBe("b1");
  expect(boundaries.findByMessage("910")).toBeNull();
  expect(fetches).toEqual(["920", "910"]);
});

test("reports REST exhaustion instead of emitting a message whose boundary could not be resolved", async () => {
  using db = new Database(":memory:");
  const { messages, service, place, fetches } = setup(db);
  messages.set("900", message(900));
  for (let id = 901; id < 901 + TOOL_REST_LIMIT; id++) place(id, false);
  place(950);
  const context = await service.build(current(990));
  const first = await read(context, 1);

  expect(first).toEqual({ messages: [], has_more: true, stop_reason: "rest_budget_exhausted" });
  expect(fetches).toHaveLength(TOOL_REST_LIMIT);
  expect(await read(context, 1)).toEqual(first);
  expect(fetches).toHaveLength(TOOL_REST_LIMIT);
});

test("recovers an unseen late reply from its record and returns it directly after its trigger", async () => {
  using db = new Database(":memory:");
  const { messages, service, place, addReply, hideFromWindow, fetches } = setup(db);
  for (const id of [900, 905, 930]) messages.set(String(id), message(id));
  place(920);
  addReply(900, 935, 936);
  hideFromWindow.add("935");
  hideFromWindow.add("936");
  const context = await service.build(current(950));
  expect(context?.messages.map(({ id }) => id)).toEqual(["930"]);
  expect(fetches).toEqual(["920"]);

  const result = await read(context, 2);
  expect(result.messages.map((entry) => ("text" in entry ? entry.text : undefined))).toEqual([
    "message-900",
    "reply-935\nreply-936",
    "message-905",
  ]);
  expect(result.boundaries).toEqual([
    { ref: "b1", message_id: "920", time: message(920).timestamp },
  ]);
  expect(result.messages.map(({ boundary_ref }) => boundary_ref)).toEqual(["b1", "b1", "b1"]);
  expect(fetches).toEqual(["920", "935", "936"]);
  expect(await read(context, 2)).toMatchObject({
    messages: [],
    has_more: false,
    stop_reason: null,
  });
});

test("stops when there is budget for a message but not its boundary metadata", async () => {
  using db = new Database(":memory:");
  const { messages, service, place, boundaries } = setup(db);
  messages.set(
    "905",
    message(905, {
      content: "before",
      author: { id: "user", username: "会話履歴確認用" },
      timestamp: new Date(NOW - 60 * 60 * 1000).toISOString(),
    }),
  );
  place(920);
  const withBoundary = await service.build(current(950));
  const frame = estimateToolResultTokens(
    '{"messages":[],"has_more":true,"stop_reason":"result_budget_exhausted"}',
  );
  const stop = await read(withBoundary, 1, frame + 64);
  expect(stop).toEqual({ messages: [], has_more: true, stop_reason: "result_budget_exhausted" });
  expect((await read(withBoundary, 1)).stop_reason).toBe("result_budget_exhausted");

  boundaries.deleteByMessage("920");
  messages.delete("920");
  const unrestricted = await service.build(current(950));
  expect((await read(unrestricted, 1, frame + 64)).messages).toMatchObject([{ text: "before" }]);
});
