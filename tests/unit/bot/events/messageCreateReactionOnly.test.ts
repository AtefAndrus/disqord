import { describe, expect, mock, spyOn, test } from "bun:test";
import { Collection, type Message, MessageType, StickerFormatType } from "discord.js";
import { createMessageCreateHandler } from "../../../../src/bot/events/messageCreate";
import type { IChatService } from "../../../../src/services/chatService";
import type { ConversationWindowService } from "../../../../src/services/conversationWindow";
import type { IModelService } from "../../../../src/services/modelService";
import type { IReactionGateService } from "../../../../src/services/reactionGateService";
import type { IReplyRecordService } from "../../../../src/services/replyRecordService";
import { normalizeHumanMessage } from "../../../../src/utils/discordMessageNormalizer";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

function records(): IReplyRecordService {
  return {
    deletePendingWithoutPages: mock(async () => true),
    createPending: mock(async () => true),
    appendPage: mock(async () => ({ recorded: true, finalized: false })),
    removePage: mock(async () => true),
    finalize: mock(async () => true),
    findByTrigger: mock(() => null),
    findByPage: mock(() => null),
    reopenLatest: mock(async () => false),
    findLatestReply: mock(() => null),
    strict: { findByTrigger: () => null, findLatestReply: () => null, listPages: () => [] },
    listPages: mock(() => []),
    saveGenerations: mock(async () => true),
    listGenerations: mock(() => []),
    markPendingFailed: mock(async () => 0),
    deleteByGuild: mock(async () => 0),
    deleteByChannel: mock(async () => 0),
    deleteGuildsNotIn: mock(async () => 0),
  };
}

const GENERATION = {
  status: "final",
  text: "答え",
  finishReason: "stop",
  history: [],
  generations: [],
};

function setup(
  options: {
    emoji?: string | null;
    settings?: Record<string, unknown>;
    imageCapable?: boolean;
    message?: Record<string, unknown>;
    closing?: () => boolean;
    addReaction?: () => Promise<string>;
    /** The bot's last message in the conversation window. */
    botMessage?: string;
    windowUnavailable?: boolean;
    /** Extra fields of the conversation window, such as how it found the reply target. */
    window?: Record<string, unknown>;
  } = {},
) {
  const page = { id: "page", edit: mock(async () => {}), delete: mock(async () => {}) };
  const send = mock(async () => page);
  const react = mock(options.addReaction ?? (async () => '{"ok":true}'));
  const message = {
    id: "trigger",
    content: "<@123> ありがとう",
    type: MessageType.Default,
    channel: { id: "channel", send, isThread: () => false },
    mentions: { has: mock(() => true), repliedUser: null },
    author: { id: "user", username: "user", bot: false },
    member: null,
    client: { user: { id: "123", username: "bot" } },
    guild: {
      id: "guild",
      members: { me: null },
      emojis: {
        cache: new Map([
          ["1", { name: "kusa", available: true }],
          ["2", { name: "gone", available: false }],
        ]),
      },
    },
    attachments: { values: () => [], size: 0 },
    poll: null,
    reply: mock(async () => {}),
    ...options.message,
  } as unknown as Message;
  const generateChatResponse = mock(async () => GENERATION);
  const chatService = {
    cancelRequest: () => false,
    get isClosing() {
      return options.closing?.() ?? false;
    },
    generateChatResponse,
  } as unknown as IChatService;
  const replyRecordService = records();
  const judge = mock<IReactionGateService["judge"]>(async () =>
    options.emoji === undefined ? "👍" : options.emoji,
  );
  const conversationWindow = {
    build: mock(async () => ({
      messages: [
        {
          id: "1",
          channelId: "channel",
          kind: "assistant",
          author: "assistant",
          time: "",
          timestampMs: 0,
          text: options.botMessage ?? "回答です。",
          attachments: [],
          exchangeId: "0",
          ref: "m1",
        },
      ],
      sessionId: "session",
      windowStartMessageId: "1",
      toolContext: { resolveMessageRef: () => undefined },
      ...options.window,
    })),
  } as unknown as ConversationWindowService;
  const handler = createMessageCreateHandler(
    chatService,
    {
      ...createMockSettingsService(),
      getGuildSettings: mock(async () =>
        createMockGuildSettings({
          historyEnabled: true,
          discordToolsEnabled: true,
          ...options.settings,
        }),
      ),
    },
    {
      getModelName: mock(async () => "model"),
      isMultimodalCapable: mock(async () => options.imageCapable ?? true),
    } as unknown as IModelService,
    createMockApiKeyService(),
    {
      replyRecordService,
      reactionGate: { judge },
      ...(!options.windowUnavailable && { conversationWindow }),
    },
  );
  return { handler, message, send, page, generateChatResponse, replyRecordService, judge, react };
}

// DiscordActionService talks to Discord, so the reaction is stubbed where it is called.
async function withReaction<T>(react: () => Promise<string>, run: () => Promise<T>): Promise<T> {
  const module = await import("../../../../src/services/discordActionService");
  const spy = spyOn(module.DiscordActionService.prototype, "addReaction").mockImplementation(react);
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

describe("a message the reaction gate answers with an emoji", () => {
  test("reacts, posts nothing, calls no model, deletes the record, and logs who paid", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    const fixture = setup();
    await withReaction(fixture.react, () => fixture.handler(fixture.message));
    expect(fixture.react).toHaveBeenCalledTimes(1);
    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.generateChatResponse).not.toHaveBeenCalled();
    expect(fixture.replyRecordService.deletePendingWithoutPages).toHaveBeenCalledWith("trigger");
    expect(fixture.replyRecordService.finalize).not.toHaveBeenCalled();
    const line = info.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.includes("Reaction-only reply"));
    expect(line).toContain('"emoji":"👍"');
    expect(line).toContain('"keySource":"default"');
    info.mockRestore();
  });

  test("a regeneration of the same message is answered in text without asking the gate", async () => {
    const fixture = setup();
    await fixture.handler(fixture.message, undefined, {
      pages: [fixture.page as unknown as Message],
      byAuthor: true,
      begin: async () => true,
      notify: async () => {},
    });
    expect(fixture.judge).not.toHaveBeenCalled();
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
  });

  test("passes the mention in the state and the guild's usable custom emoji", async () => {
    const fixture = setup({ emoji: null });
    await fixture.handler(fixture.message);
    const [input] = fixture.judge.mock.calls[0] as Parameters<IReactionGateService["judge"]>;
    expect(JSON.stringify(input.state)).toContain("@bot ありがとう");
    expect(input.customEmoji).toEqual(["kusa"]);
  });

  test("considers a reaction-only reply to thanks with an inline custom emoji", async () => {
    const fixture = setup({
      imageCapable: false,
      message: { content: "<@123> ありがとう <:pray:123>" },
    });
    await withReaction(fixture.react, () => fixture.handler(fixture.message));
    expect(fixture.judge).toHaveBeenCalledTimes(1);
    expect(fixture.judge.mock.calls[0]?.[0].state.new_message).toBe(
      "user (@user): @bot ありがとう :pray:",
    );
    expect(fixture.react).toHaveBeenCalledTimes(1);
    expect(fixture.generateChatResponse).not.toHaveBeenCalled();
  });

  test("describes earlier expressions in the reaction judgment state", async () => {
    const replyTarget = normalizeHumanMessage({
      id: "2",
      channel_id: "channel",
      author: { id: "user", username: "user" },
      timestamp: "2026-12-01T00:00:00Z",
      content: "<:pray:123>",
      sticker_items: [{ id: "4", name: "wave", format_type: StickerFormatType.Lottie }],
      embeds: [{ type: "gifv", provider: { name: "Klipy" } }],
    });
    const fixture = setup({ emoji: null, window: { replyTarget } });
    await fixture.handler(fixture.message);
    expect(fixture.judge.mock.calls[0]?.[0].state.reply_target).toBe(
      'user (@user): :pray: [スタンプ "wave"] [GIF "Klipy"] [絵文字 "pray"]',
    );
  });

  test("hands over the end of a long bot message, which the judgment state would cut off", async () => {
    const fixture = setup({ emoji: null, botMessage: `${"あ".repeat(500)}書きましょうか？` });
    await fixture.handler(fixture.message);
    const [input] = fixture.judge.mock.calls[0] as Parameters<IReactionGateService["judge"]>;
    expect(String(input.state.last_bot_message_end).endsWith("書きましょうか？")).toBe(true);
  });

  test("a record that cannot be deleted is finalized as failed", async () => {
    const fixture = setup();
    fixture.replyRecordService.deletePendingWithoutPages = mock(async () => false);
    await withReaction(fixture.react, () => fixture.handler(fixture.message));
    expect(fixture.replyRecordService.finalize).toHaveBeenCalledWith("trigger", "failed", 0);
  });

  test("the same message arriving again is not processed", async () => {
    const fixture = setup();
    await withReaction(fixture.react, async () => {
      await fixture.handler(fixture.message);
      await fixture.handler(fixture.message);
    });
    expect(fixture.judge).toHaveBeenCalledTimes(1);
    expect(fixture.generateChatResponse).not.toHaveBeenCalled();
  });

  test("the first one ending while the repeated event waits on createPending stops it too", async () => {
    let finish = (): void => {};
    const reacting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const fixture = setup({
      addReaction: async () => {
        await reacting;
        return '{"ok":true}';
      },
    });
    await withReaction(fixture.react, async () => {
      const first = fixture.handler(fixture.message);
      await Bun.sleep(1);
      // createPending saw the first one's record; by the time it returns, the record is gone.
      fixture.replyRecordService.createPending = mock(async () => {
        finish();
        await first;
        return false;
      });
      await fixture.handler(fixture.message);
    });
    expect(fixture.judge).toHaveBeenCalledTimes(1);
    expect(fixture.react).toHaveBeenCalledTimes(1);
    expect(fixture.generateChatResponse).not.toHaveBeenCalled();
    expect(fixture.send).not.toHaveBeenCalled();
  });

  test("a repeated event past the first checks when the first one ends is stopped next to createPending", async () => {
    const fixture = setup();
    let exists = false;
    fixture.replyRecordService.createPending = mock(async () => {
      if (exists) return false;
      exists = true;
      return true;
    });
    fixture.replyRecordService.findByTrigger = mock(() =>
      exists ? ({ triggerMsgId: "trigger" } as never) : null,
    );
    fixture.replyRecordService.deletePendingWithoutPages = mock(async () => {
      exists = false;
      return true;
    });
    await withReaction(fixture.react, async () => {
      const settings = fixture.handler(fixture.message);
      const second = fixture.handler(fixture.message);
      await Promise.all([settings, second]);
      await fixture.handler(fixture.message);
    });
    expect(fixture.generateChatResponse).not.toHaveBeenCalled();
    expect(fixture.react).toHaveBeenCalledTimes(1);
  });
});

describe("falling back to a text reply", () => {
  test("when the gate says text", async () => {
    const fixture = setup({ emoji: null });
    await fixture.handler(fixture.message);
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
    expect(fixture.replyRecordService.finalize).toHaveBeenCalledWith(
      "trigger",
      "completed",
      1,
      "test-model:fixture",
    );
    expect(fixture.replyRecordService.deletePendingWithoutPages).not.toHaveBeenCalled();
  });

  test.each([
    ["a refused reaction", async () => '{"ok":false,"reason":"missing_permission","who":"bot"}'],
    [
      "a reaction that throws",
      async () => {
        throw new Error("network");
      },
    ],
  ])("after %s", async (_name, addReaction) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const fixture = setup({ addReaction });
    await withReaction(fixture.react, () => fixture.handler(fixture.message));
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.replyRecordService.deletePendingWithoutPages).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("messages the gate is not asked about", () => {
  test.each([
    ["Discord tools off", { settings: { discordToolsEnabled: false } }],
    ["a free-only guild", { settings: { freeModelsOnly: true } }],
    [
      "a sticker",
      {
        message: {
          stickers: new Collection([
            ["4", { id: "4", name: "wave", format: StickerFormatType.Lottie }],
          ]),
        },
      },
    ],
    [
      "a GIF embed",
      { message: { embeds: [{ toJSON: () => ({ type: "gifv", provider: { name: "Klipy" } }) }] } },
    ],
    [
      "a poll",
      {
        message: {
          poll: {
            question: { text: "q" },
            answers: new Map(),
            expiresTimestamp: null,
            allowMultiselect: false,
          },
        },
      },
    ],
    ["more than the judgment state keeps", { message: { content: `<@123> ${"あ".repeat(401)}` } }],
    [
      "under the limit until the mention reads as the bot's name",
      { message: { content: `<@123> ${"あ".repeat(396)}` } },
    ],
    [
      "a reply whose target the window could not read",
      { message: { reference: { messageId: "gone", channelId: "channel" } } },
    ],
  ])("%s", async (_name, options) => {
    const fixture = setup(options);
    await fixture.handler(fixture.message);
    expect(fixture.judge).not.toHaveBeenCalled();
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
  });

  test("an attachment", async () => {
    const fixture = setup({
      message: {
        content: "<@123> これ",
        attachments: {
          size: 1,
          values: () => [{ id: "a", name: "a.png", url: "u", contentType: "image/png", size: 1 }],
        },
      },
    });
    await fixture.handler(fixture.message);
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
    expect(fixture.judge).not.toHaveBeenCalled();
  });

  test("with history off, the gate is not asked: an offer it answers cannot be told apart", async () => {
    const fixture = setup({ settings: { historyEnabled: false } });
    await fixture.handler(fixture.message);
    expect(fixture.judge).not.toHaveBeenCalled();
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
  });

  test("with the window on but unavailable, the gate is not asked", async () => {
    const fixture = setup({ windowUnavailable: true });
    await fixture.handler(fixture.message);
    expect(fixture.judge).not.toHaveBeenCalled();
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
  });

  const chatter = (count: number, text: string): unknown[] =>
    Array.from({ length: count }, (_, index) => ({
      id: String(index + 2),
      channelId: "channel",
      kind: "user",
      author: "someone",
      time: "",
      timestampMs: index + 1,
      text,
      attachments: [],
      exchangeId: String(index + 2),
    }));
  const botMessage = {
    id: "1",
    channelId: "channel",
    kind: "assistant",
    author: "assistant",
    time: "",
    timestampMs: 0,
    text: "回答です。",
    attachments: [],
    exchangeId: "0",
    ref: "m1",
  };

  test.each([
    ["more messages than the state keeps", chatter(20, "雑談")],
    ["more text than the state keeps", chatter(8, "あ".repeat(400))],
  ])("the bot's last message pushed out of the state by %s", async (_name, others) => {
    const fixture = setup({ window: { messages: [botMessage, ...others] } });
    await fixture.handler(fixture.message);
    expect(fixture.judge).not.toHaveBeenCalled();
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
  });

  test("no bot message in the conversation", async () => {
    const fixture = setup({ window: { messages: chatter(3, "雑談") } });
    await fixture.handler(fixture.message);
    expect(fixture.judge).not.toHaveBeenCalled();
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
  });

  test("the bot's last message still in the state is asked about", async () => {
    const fixture = setup({
      emoji: null,
      window: { messages: [botMessage, ...chatter(19, "雑談")] },
    });
    await fixture.handler(fixture.message);
    expect(fixture.judge).toHaveBeenCalledTimes(1);
  });

  test("a message the judgment state keeps whole is asked about", async () => {
    // "@bot " and 395 characters are exactly the 400 the state keeps.
    const fixture = setup({ emoji: null, message: { content: `<@123> ${"あ".repeat(395)}` } });
    await fixture.handler(fixture.message);
    expect(fixture.judge).toHaveBeenCalledTimes(1);
    const [input] = fixture.judge.mock.calls[0] as Parameters<IReactionGateService["judge"]>;
    expect(String(input.state.new_message)).not.toContain("…");
  });

  test.each([
    ["in the window", { replyTargetRef: "m1" }],
    [
      "outside it",
      {
        replyTarget: {
          id: "2",
          kind: "assistant",
          author: "assistant",
          text: "書きましょうか？",
          attachments: [],
        },
      },
    ],
  ])("a reply whose target was read %s is asked about", async (_name, window) => {
    const fixture = setup({
      emoji: null,
      window,
      message: { reference: { messageId: "2", channelId: "channel" } },
    });
    await fixture.handler(fixture.message);
    expect(fixture.judge).toHaveBeenCalledTimes(1);
  });

  test("once shutdown has begun, a chosen emoji is not added", async () => {
    let closing = false;
    const fixture = setup({ closing: () => closing });
    fixture.judge.mockImplementation(async () => {
      closing = true;
      return "👍";
    });
    await withReaction(fixture.react, () => fixture.handler(fixture.message));
    expect(fixture.judge).toHaveBeenCalledTimes(1);
    expect(fixture.react).not.toHaveBeenCalled();
    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.generateChatResponse).not.toHaveBeenCalled();
  });

  test("shutdown beginning while a reaction fails posts no page", async () => {
    let closing = false;
    const fixture = setup({
      closing: () => closing,
      addReaction: async () => {
        closing = true;
        return '{"ok":false,"reason":"failed"}';
      },
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    await withReaction(fixture.react, () => fixture.handler(fixture.message));
    warn.mockRestore();
    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.generateChatResponse).not.toHaveBeenCalled();
  });

  test("a reaction that outlasts its timeout falls back to text", async () => {
    const fixture = setup({ addReaction: () => new Promise<string>(() => {}) });
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
      AbortSignal.abort(new Error("timeout")),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await withReaction(fixture.react, () => fixture.handler(fixture.message));
    } finally {
      timeout.mockRestore();
      warn.mockRestore();
    }
    expect(fixture.generateChatResponse).toHaveBeenCalledTimes(1);
  });
});
