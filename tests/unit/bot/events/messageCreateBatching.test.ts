import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { ChannelType, type Message, MessageType } from "discord.js";
import { createMessageCreateHandler } from "../../../../src/bot/events/messageCreate";
import { ReplyRecordRepository } from "../../../../src/db/repositories/replyRecord";
import { applyMigrations } from "../../../../src/db/schema";
import type { ITranscriptionClient } from "../../../../src/llm/openrouter";
import type { ChatUserInput, IChatService } from "../../../../src/services/chatService";
import type {
  BuildConversationWindowInput,
  ConversationWindowService,
} from "../../../../src/services/conversationWindow";
import { DiscordActionService } from "../../../../src/services/discordActionService";
import {
  BATCH_TYPING_LIMIT_MS,
  BATCH_WAIT_MS,
  MessageBatcher,
} from "../../../../src/services/messageBatcher";
import type { IModelService } from "../../../../src/services/modelService";
import type { IReactionGateService } from "../../../../src/services/reactionGateService";
import {
  type IReplyGateService,
  ReplyGateService,
} from "../../../../src/services/replyGateService";
import { ReplyRecordService } from "../../../../src/services/replyRecordService";
import type { GuildSettings } from "../../../../src/types";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockLLMClient,
  createMockMediaModels,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

const BOT_ID = "123";

interface MessageOptions {
  mentioned?: boolean;
  author?: string;
  attachments?: string[];
  /** A reply without a ping, so that it is no mention. */
  repliesTo?: { id: string; authorId: string };
}

describe("consecutive messages of one person", () => {
  let database: Database;
  let records: ReplyRecordRepository;
  let pages = 0;

  beforeEach(() => {
    jest.useFakeTimers();
    database = new Database(":memory:");
    applyMigrations(database);
    records = new ReplyRecordRepository(database);
    for (const level of ["info", "warn"] as const)
      spyOn(console, level).mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    mock.restore();
    database.close();
  });

  function setup(
    options: {
      settings?: Partial<GuildSettings>;
      replyDeletion?: { isDeleted: (id: string) => boolean };
      gate?: IReplyGateService;
      decision?: "reply" | "silent";
      /** The window cannot be built. */
      noWindow?: boolean;
      /** Messages the window leaves out. */
      outsideWindow?: string[];
    } = {},
  ) {
    let now = 0;
    const settings = createMockGuildSettings({
      historyEnabled: true,
      replyGateEnabled: true,
      autoReplyChannels: ["channel"],
      ...options.settings,
    });
    const posted: { id: string; author: string; text: string }[] = [];
    const createPage = (): Record<string, unknown> => ({
      id: `page-${++pages}`,
      edit: mock(async () => {}),
      delete: mock(async () => {}),
    });
    const send = mock(async () => createPage());
    const reply = mock(async (_payload: unknown) => createPage());
    const generate = mock(async (_guildId: string, _input: ChatUserInput, _requestId: string) => ({
      status: "final",
      text: "答え",
      finishReason: "stop",
      history: [],
      generations: [],
    }));
    const judge = mock<IReplyGateService["judge"]>(async () => options.decision ?? "reply");
    const judgeReaction = mock<IReactionGateService["judge"]>(async () => null);
    const build = mock(async (input: BuildConversationWindowInput) => {
      if (options.noWindow) return null;
      const entry = (id: string, author: string, text: string): Record<string, unknown> => ({
        id,
        channelId: "channel",
        kind: author === "assistant" ? "assistant" : "user",
        author,
        time: "",
        timestampMs: 0,
        text,
        attachments: [],
        exchangeId: id,
        ref: `m${id}`,
      });
      return {
        messages: [
          entry("1", "assistant", "前の回答"),
          ...posted
            .filter(({ id }) => id !== input.current.id && !options.outsideWindow?.includes(id))
            .map(({ id, author, text }) => entry(id, author, text)),
        ],
        ...(input.current.message_reference?.message_id === "1" && { replyTargetRef: "m1" }),
        sessionId: "session",
        windowStartMessageId: "1",
        toolContext: { resolveMessageRef: () => undefined },
      };
    });
    let transcribed = 0;
    const transcribe = mock<ITranscriptionClient["transcribe"]>(async () => ({
      text: `録音 ${++transcribed}`,
      seconds: 1,
      cost: 0.001,
    }));
    const batcher = new MessageBatcher(() => now);
    const api = createMockApiKeyService(Object.assign(createMockLLMClient(), { transcribe }));
    const capable = mock(async () => true);
    const handler = createMessageCreateHandler(
      {
        isClosing: false,
        cancelRequest: () => false,
        closingSignal: new AbortController().signal,
        generateChatResponse: generate,
      } as unknown as IChatService,
      { ...createMockSettingsService(), getGuildSettings: mock(async () => ({ ...settings })) },
      {
        getModelName: mock(async () => "model"),
        isMultimodalCapable: capable,
      } as unknown as IModelService,
      api,
      {
        replyRecordService: new ReplyRecordService(records),
        conversationWindow: { build } as unknown as ConversationWindowService,
        replyGate: options.gate ?? { judge, wasSilenced: () => false, wasAnswered: () => false },
        reactionGate: { judge: judgeReaction },
        batcher,
        replyDeletion: options.replyDeletion && {
          ...options.replyDeletion,
          deleteReply: mock(async (): Promise<void> => {}),
        },
        mediaModels: createMockMediaModels(),
      },
    );

    const flush = async (): Promise<void> => {
      for (let i = 0; i < 200; i++) await Promise.resolve();
    };
    const message = (id: string, content: string, extra: MessageOptions = {}): Message => {
      const author = extra.author ?? "user";
      return {
        id,
        content: extra.mentioned ? `<@${BOT_ID}> ${content}`.trim() : content,
        createdTimestamp: 0,
        type: extra.repliesTo ? MessageType.Reply : MessageType.Default,
        reference: extra.repliesTo
          ? { channelId: "channel", messageId: extra.repliesTo.id }
          : undefined,
        channel: {
          id: "channel",
          type: ChannelType.GuildText,
          send,
          isThread: () => false,
          permissionsFor: () => ({ has: () => true }),
        },
        channelId: "channel",
        mentions: {
          has: () => extra.mentioned === true,
          repliedUser: extra.repliesTo ? { id: extra.repliesTo.authorId } : null,
        },
        author: { id: author, username: author, bot: false },
        member: null,
        client: { user: { id: BOT_ID, username: "bot" } },
        guild: {
          id: "guild",
          members: { me: null },
          emojis: { cache: new Map(), fetch: async () => new Map() },
        },
        attachments: new Map(
          (extra.attachments ?? []).map((name) => [
            name,
            {
              id: name,
              name,
              url: `https://${name.endsWith(".ogg") ? "cdn.discordapp.com/attachments" : "cdn.test"}/${name}`,
              contentType: name.endsWith(".ogg")
                ? "audio/ogg"
                : name.endsWith(".zip")
                  ? "application/zip"
                  : "image/png",
              size: 1,
            },
          ]),
        ),
        poll: null,
        reply,
      } as unknown as Message;
    };
    /** Hands an event to the bot without waiting for its reply. */
    const receive = async (item: Message): Promise<void> => {
      void handler(item);
      await flush();
    };
    const post = async (id: string, content: string, extra?: MessageOptions): Promise<Message> => {
      const item = message(id, content, extra);
      posted.push({ id, author: item.author.id, text: content });
      await receive(item);
      return item;
    };
    const wait = async (ms = BATCH_WAIT_MS): Promise<void> => {
      now += ms;
      jest.advanceTimersByTime(ms);
      await flush();
    };
    const state = (): Record<string, unknown> => judge.mock.calls.at(-1)?.[0].state ?? {};
    const input = (): ChatUserInput => generate.mock.calls.at(-1)?.[1] as ChatUserInput;
    return {
      batcher,
      capable,
      api,
      build,
      flush,
      generate,
      handler,
      input,
      judge,
      judgeReaction,
      message,
      post,
      receive,
      reply,
      send,
      createPage,
      settings,
      state,
      transcribe,
      wait,
    };
  }

  test.each(["10", "11"])("restarts when %s disappears during model preparation", async (id) => {
    let deleted = false;
    const bot = setup({
      settings: { historyEnabled: false },
      replyDeletion: { isDeleted: (candidate) => deleted && candidate === id },
    });
    const page = bot.createPage();
    bot.send.mockImplementationOnce(async () => page);
    const generate = bot.generate.getMockImplementation();
    if (!generate) throw new Error("Missing mock implementation");
    const sent: string[] = [];
    bot.generate.mockImplementation(async (guild, input, request) => {
      deleted = true;
      if (!input.cancelBeforeFirstRequest?.()) sent.push(input.text);
      return generate(guild, input, request);
    });
    await bot.post("10", "一");
    await bot.post("11", "二");
    await bot.wait();
    expect(sent).toEqual(id === "10" ? ["二"] : ["一"]);
    expect(bot.input().text).toBe(id === "10" ? "二" : "一");
    expect(page.delete).toHaveBeenCalledTimes(1);
  });

  test.each([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ] as const)("rechecks after a file disappears (gated %p, throws %p)", async (gated, throws) => {
    let deleted = false;
    const bot = setup({
      settings: { historyEnabled: false },
      replyDeletion: { isDeleted: (id) => deleted && id === "11" },
    });
    await bot.post("10", "質問");
    bot.capable.mockImplementationOnce(async () => {
      deleted = true;
      if (throws) throw new Error("lookup failed");
      return false;
    });
    const item = bot.message("11", "画像", { attachments: ["bad.png"], mentioned: !gated });
    await bot.receive(item);
    await bot.wait();
    expect(bot.reply).not.toHaveBeenCalled();
    expect(bot.judge.mock.calls.some(([input]) => input.messageId === "11")).toBe(gated);
    expect(bot.generate.mock.calls[0]?.[2]).toBe("10");
  });

  test("discards a silent verdict when the first message disappears", async () => {
    let deleted = false;
    const decideNoul = mock(async () => {
      deleted = true;
      return { noul: 0, cost: 0, model: "test" };
    });
    const gate = new ReplyGateService({ decideNoul }, 0.3);
    const bot = setup({ gate, replyDeletion: { isDeleted: (id) => deleted && id === "10" } });
    const client = bot.api.clientFor({ key: "test-default", source: "default" });
    Object.assign(client, { decideNoul });
    bot.api.clientFor = () => client;
    await bot.post("10", "一");
    await bot.post("11", "二");
    await bot.wait();
    expect(decideNoul).toHaveBeenCalledTimes(2);
    expect(gate.wasSilenced("11")).toBe(true);
  });

  test.each([true, false])(
    "only a deletion restarts preparation (user stop %p)",
    async (stoppedByUser) => {
      let deleted = false;
      const bot = setup({ replyDeletion: { isDeleted: (id) => deleted && id === "10" } });
      bot.generate.mockImplementationOnce(async () => {
        deleted = true;
        return {
          status: "cancelled",
          stoppedByUser,
          text: "",
          finishReason: "stop",
          history: [],
          generations: [],
        };
      });
      await bot.post("10", "一");
      await bot.post("11", "二");
      await bot.wait();
      expect(bot.generate).toHaveBeenCalledTimes(stoppedByUser ? 1 : 2);
      if (!stoppedByUser) expect(bot.input().text).toBe("二");
    },
  );

  test("drops history deleted while posting the first page for a single message", async () => {
    let deleted = false;
    const bot = setup({ replyDeletion: { isDeleted: (id) => deleted && id === "1" } });
    bot.send.mockImplementationOnce(async () => {
      deleted = true;
      return bot.createPage();
    });
    await bot.post("10", "質問", { repliesTo: { id: "1", authorId: BOT_ID } });
    await bot.wait();
    expect(bot.input().conversation?.messages).toEqual([]);
    expect(bot.input().conversation?.replyTargetRef).toBeUndefined();
  });

  test("drops an earlier message deleted while posting the first page", async () => {
    let deleted = false;
    const bot = setup({
      settings: { historyEnabled: false },
      replyDeletion: { isDeleted: (id) => deleted && id === "10" },
    });
    const page = bot.createPage();
    bot.send.mockImplementationOnce(async () => {
      deleted = true;
      return page;
    });
    await bot.post("10", "一");
    await bot.post("11", "二");
    await bot.wait();
    expect(bot.input().text).toBe("二");
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(bot.send).toHaveBeenCalledTimes(2);
    expect(page.delete).toHaveBeenCalledTimes(1);
  });

  test("a deleted mention leaves the waiting message to be answered", async () => {
    const bot = setup({ replyDeletion: { isDeleted: (id): boolean => id === "11" } });
    await bot.post("10", "前半");
    await bot.post("11", "後半", { mentioned: true });
    expect(bot.generate).not.toHaveBeenCalled();
    await bot.wait();
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(bot.input().text).toBe("前半");
    expect(records.findByTrigger("10")?.status).toBe("completed");
  });

  test("a deleted first message stays out of the next batch", async () => {
    const bot = setup({
      noWindow: true,
      replyDeletion: { isDeleted: (id): boolean => id === "10" },
    });
    await bot.post("10", "前半");
    await bot.post("11", "後半");
    await bot.wait();
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(bot.input().text).toBe("後半");
  });

  test("are judged and answered once, from the last one", async () => {
    const bot = setup();
    await bot.post("10", "ちょっと聞きたいんだけど");
    await bot.wait(1_000);
    await bot.post("11", "Python で CSV を読むには？");
    await bot.wait(BATCH_WAIT_MS - 1);
    expect(bot.judge).not.toHaveBeenCalled();
    expect(records.findByTrigger("11")).toBeNull();
    await bot.wait(1);
    expect(bot.judge).toHaveBeenCalledTimes(1);
    expect(bot.judge.mock.calls[0]?.[0].messageId).toBe("11");
    expect(bot.state()).toMatchObject({
      recent_messages: ["bot: 前の回答"],
      new_message: "user (@user): ちょっと聞きたいんだけど\nPython で CSV を読むには？",
    });
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(records.findByTrigger("11")?.status).toBe("completed");
    expect(records.findByTrigger("10")).toBeNull();
  });

  test("reach the model once each: from the window, or before the last one's text", async () => {
    const shown = setup();
    await shown.post("10", "前半");
    await shown.post("11", "後半");
    await shown.wait();
    expect(shown.input().text).toBe("後半");
    expect(shown.input().conversation?.messages.map(({ text }) => text)).toContain("前半");

    const partly = setup({ outsideWindow: ["20"] });
    await partly.post("20", "一");
    await partly.post("21", "二");
    await partly.post("22", "三");
    await partly.wait();
    expect(partly.input().text).toBe("一\n三");
  });

  test("name the attachments of an earlier one that the window does not hold", async () => {
    const bot = setup({ noWindow: true });
    await bot.post("10", "これ", { attachments: ["cat.png"] });
    await bot.post("11", "何の種類？");
    await bot.wait();
    expect(bot.state().new_message).toBe("user (@user): これ\n何の種類？ [画像 cat.png]");
    expect(bot.input().text).toBe("これ\n[添付ファイルあり、内容は未取得: cat.png]\n何の種類？");
  });

  describe("with recordings", () => {
    const originalFetch = globalThis.fetch;
    const settings = { transcriptionEnabled: true };
    const heard = (name: string, number: number): string =>
      `[音声 "${name}.ogg"の文字起こし]\n録音 ${number}`;

    beforeEach(() => {
      globalThis.fetch = mock(
        async () => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/ogg" } }),
      ) as unknown as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    test("transcribes with the guild key after the paying mention disappears", async () => {
      let deleted = false;
      const bot = setup({ settings, replyDeletion: { isDeleted: (id) => deleted && id === "11" } });
      bot.api.resolveForMention = () => ({ key: "personal", source: "user" });
      const guildClient = bot.api.clientFor({ key: "test-default", source: "default" });
      const personalClient = Object.assign(createMockLLMClient(), {
        transcribe: mock(async () => ({ text: "personal", seconds: 1, cost: 0.001 })),
      });
      bot.api.clientFor = (payer) =>
        payer.source === "user" ? (personalClient as unknown as typeof guildClient) : guildClient;
      bot.send.mockImplementationOnce(async () => {
        deleted = true;
        return bot.createPage();
      });
      await bot.post("10", "聞いて", { attachments: ["a.ogg"] });
      await bot.post("11", "消す", { mentioned: true });
      await bot.wait();
      expect(bot.transcribe).toHaveBeenCalledTimes(1);
      expect(bot.input().text).toBe(`聞いて\n${heard("a", 1)}`);
    });

    test("keeps the cost and transcript when the last message disappears", async () => {
      let deleted = false;
      const bot = setup({ settings, replyDeletion: { isDeleted: (id) => deleted && id === "11" } });
      bot.judge.mockImplementationOnce(async () => {
        deleted = true;
        return "reply";
      });
      await bot.post("10", "聞いて", { attachments: ["a.ogg"] });
      await bot.post("11", "消す", { attachments: ["b.ogg"] });
      await bot.wait();
      expect(bot.input().text).toBe(`聞いて\n${heard("a", 1)}`);
      expect(bot.transcribe).toHaveBeenCalledTimes(2);
      expect(bot.input().transcription?.usage).toEqual({ seconds: 2, cost: 0.002 });
    });

    test("the gate reads each transcript with its message, and the model each of them once", async () => {
      const bot = setup({ settings });
      await bot.post("10", "これ聞いて", { attachments: ["a.ogg"] });
      await bot.post("11", "", { attachments: ["b.ogg"] });
      await bot.wait();
      expect(bot.transcribe).toHaveBeenCalledTimes(2);
      expect(bot.state().new_message).toContain(`これ聞いて\n${heard("a", 1)}\n${heard("b", 2)}`);
      expect(bot.input().text).toBe(`${heard("a", 1)}\n${heard("b", 2)}`);
    });

    test("one that the window leaves out is sent with its text", async () => {
      const bot = setup({ settings, outsideWindow: ["10"] });
      await bot.post("10", "これ聞いて", { attachments: ["a.ogg", "cat.png"] });
      await bot.post("11", "どう思う？");
      await bot.wait();
      expect(bot.input().text).toBe(
        `これ聞いて\n${heard("a", 1)}\n[添付ファイルあり、内容は未取得: cat.png]\nどう思う？`,
      );
    });

    test("one beside a file nobody can open is transcribed in an earlier message only", async () => {
      const attachments = ["a.ogg", "b.zip"];
      const earlier = setup({ settings });
      await earlier.post("10", "これ聞いて", { attachments });
      await earlier.post("11", "どう思う？");
      await earlier.wait();
      expect(earlier.input().text).toBe(`${heard("a", 1)}\nどう思う？`);

      const last = setup({ settings });
      await last.post("20", "これ聞いて");
      await last.post("21", "どう思う？", { attachments });
      await last.wait();
      expect(last.transcribe).not.toHaveBeenCalled();
      expect(last.generate).not.toHaveBeenCalled();
    });

    test.each([true, false])(
      "checks deletion before reporting failed transcription (deleted %s)",
      async (remove) => {
        let deleted = false;
        const bot = setup({
          settings,
          replyDeletion: { isDeleted: (id) => deleted && id === "10" },
        });
        bot.transcribe.mockImplementationOnce(async () => {
          throw new Error("lost");
        });
        bot.capable.mockImplementationOnce(async () => {
          deleted = remove;
          return true;
        });
        await bot.post("10", "録音", { attachments: ["a.ogg"] });
        await bot.post("11", "質問", { attachments: ["cat.png"] });
        await bot.wait();
        expect(bot.transcribe).toHaveBeenCalledTimes(1);
        expect(bot.capable).toHaveBeenCalled();
        if (remove) {
          expect(bot.reply).not.toHaveBeenCalled();
          expect(bot.input().text).toBe("質問");
        } else {
          expect(JSON.stringify(bot.reply.mock.calls)).toContain("文字起こしに失敗");
          expect(bot.generate).not.toHaveBeenCalled();
        }
      },
    );

    test("one that fails is reported instead of answered around", async () => {
      const bot = setup({ settings });
      bot.transcribe.mockImplementationOnce(async () => {
        throw new Error("lost");
      });
      await bot.post("10", "これ聞いて", { attachments: ["a.ogg"] });
      await bot.post("11", "", { attachments: ["b.ogg"] });
      await bot.wait();
      expect(bot.transcribe).toHaveBeenCalledTimes(1);
      expect(bot.generate).not.toHaveBeenCalled();
      expect(JSON.stringify(bot.reply.mock.calls)).toContain("文字起こしに失敗");
    });
  });

  test("wait for as long as their author is typing, up to the limit", async () => {
    const bot = setup();
    await bot.post("10", "ちょっと聞きたいんだけど");
    bot.batcher.typing("channel", "user");
    await bot.wait(BATCH_TYPING_LIMIT_MS - 1);
    expect(bot.judge).not.toHaveBeenCalled();
    await bot.wait(1);
    expect(bot.judge).toHaveBeenCalledTimes(1);
  });

  test("are batched in an automatic channel without the judgment too", async () => {
    const bot = setup({ settings: { replyGateEnabled: false } });
    await bot.post("10", "前半");
    await bot.post("11", "後半");
    await bot.wait();
    expect(bot.judge).not.toHaveBeenCalled();
    expect(bot.generate).toHaveBeenCalledTimes(1);
  });

  test("with history off, are joined for the judgment and for the reply", async () => {
    const bot = setup({ settings: { historyEnabled: false } });
    await bot.post("10", "前半");
    await bot.post("11", "後半");
    await bot.wait();
    expect(bot.state().new_message).toBe("user (@user): 前半\n後半");
    expect(bot.input().text).toBe("前半\n後半");
    expect(bot.input().conversation).toBeUndefined();
  });

  test("with history off, a message with an attachment ends the batch and is its last one", async () => {
    const bot = setup({ settings: { historyEnabled: false } });
    await bot.post("10", "この画像を訳して");
    await bot.post("11", "", { attachments: ["menu.png"] });
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(bot.input().text).toBe("この画像を訳して");
    expect(bot.input().parts).toHaveLength(1);
    await bot.post("12", "ありがとう");
    await bot.wait();
    expect(bot.state().new_message).toBe("user (@user): ありがとう");
  });

  test("send the text before a last one that has none, not a made-up request", async () => {
    const bot = setup();
    await bot.post("10", "この画像を訳して");
    await bot.post("11", "", { attachments: ["menu.png"] });
    await bot.wait();
    expect(bot.input().text).toBe("この画像を訳して");
  });

  test("a mention takes over what waits and is not held back", async () => {
    const bot = setup({ settings: { historyEnabled: false } });
    await bot.post("10", "ちょっと聞きたいんだけど");
    await bot.post("11", "Python で CSV を読むには？", { mentioned: true });
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(bot.generate.mock.calls[0]?.[2]).toBe("11");
    expect(bot.input().text).toBe("ちょっと聞きたいんだけど\nPython で CSV を読むには？");
    expect(bot.input().autoReply).toBeUndefined();
    await bot.wait(BATCH_TYPING_LIMIT_MS);
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(bot.judge).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "regenerating a batch's reply answers its last message at once (mention: %p)",
    async (mentioned) => {
      const bot = setup();
      await bot.post("10", "CSV の話");
      const last = await bot.post("11", "Python で読むには？", { mentioned });
      await bot.wait();
      expect(bot.generate).toHaveBeenCalledTimes(1);
      await bot.post("12", "別の話");
      const page = { id: "page", edit: mock(async () => {}) } as unknown as Message;
      void bot.handler(last, undefined, {
        pages: [page],
        byAuthor: true,
        begin: async () => true,
        notify: async () => {},
      });
      await bot.flush();
      expect(bot.generate).toHaveBeenCalledTimes(2);
      expect(bot.generate.mock.calls[1]?.[2]).toBe("11");
      expect(bot.input().text).toBe("Python で読むには？");
      await bot.wait();
      expect(bot.generate).toHaveBeenCalledTimes(3);
      expect(bot.input().text).toBe("別の話");
    },
  );

  test("a mention with a GIF link takes over before it waits for the embed", async () => {
    const embed = Promise.withResolvers<void>();
    const sleep = spyOn(Bun, "sleep").mockImplementation(() => embed.promise);
    const bot = setup({ settings: { historyEnabled: false } });
    await bot.post("10", "これ見て");
    const mention = await bot.post("11", "https://tenor.com/view/x", { mentioned: true });
    await bot.receive(mention);
    expect(sleep).toHaveBeenCalledTimes(1);
    await bot.wait();
    expect(bot.generate).not.toHaveBeenCalled();
    embed.resolve();
    await bot.wait();
    expect(bot.judge).not.toHaveBeenCalled();
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(bot.generate.mock.calls[0]?.[2]).toBe("11");
    expect(bot.input().text).toBe("これ見て\nhttps://tenor.com/view/x");
  });

  test("a mention with nothing else is refused at once and leaves the batch waiting", async () => {
    const bot = setup();
    await bot.post("10", "Python で CSV を読むには？");
    await bot.post("11", "", { mentioned: true });
    const [refusal] = bot.reply.mock.calls[0] as [{ components: { toJSON: () => unknown }[] }];
    expect(JSON.stringify(refusal.components[0]?.toJSON())).toContain(
      "メッセージを入力してください。",
    );
    expect(bot.generate).not.toHaveBeenCalled();
    await bot.wait();
    expect(bot.judge.mock.calls[0]?.[0].messageId).toBe("10");
  });

  test("another person's mention leaves the batch alone", async () => {
    const bot = setup({ settings: { historyEnabled: false } });
    await bot.post("10", "前半");
    await bot.post("11", "別の質問", { mentioned: true, author: "other" });
    expect(bot.input().text).toBe("別の質問");
    await bot.wait();
    expect(bot.judge.mock.calls[0]?.[0].messageId).toBe("10");
  });

  test("are not judged again when their events arrive again", async () => {
    const bot = setup({ decision: "silent" });
    const first = await bot.post("10", "前半");
    const last = await bot.post("11", "後半");
    for (let round = 0; round < 2; round++) {
      await bot.receive(first);
      await bot.receive(last);
      await bot.wait();
      expect(bot.judge).toHaveBeenCalledTimes(1);
    }
    expect(bot.state().new_message).toBe("user (@user): 前半\n後半");
  });

  test("are not recovered one by one while this process has them", async () => {
    const bot = setup();
    const first = await bot.post("10", "前半");
    await bot.handler(first, (input) => records.claimRecovered(input));
    expect(bot.judge).not.toHaveBeenCalled();
    await bot.wait();
    expect(bot.judge).toHaveBeenCalledTimes(1);
  });

  test("stay together when a mention that was already answered arrives again", async () => {
    const bot = setup({ settings: { historyEnabled: false } });
    const mention = await bot.post("10", "おすすめの本は？", { mentioned: true });
    await bot.post("11", "Python で CSV を読むには？");
    await bot.receive(mention);
    await bot.wait();
    expect(bot.generate.mock.calls.map(([, , requestId]) => requestId)).toEqual(["10", "11"]);
    expect(bot.input().text).toBe("Python で CSV を読むには？");
  });

  test("are not joined by a recovered message whose own event arrives late", async () => {
    const bot = setup({ settings: { historyEnabled: false } });
    const recovered = bot.message("10", "おすすめの本は？");
    await bot.handler(recovered, (input) => records.claimRecovered(input));
    await bot.post("11", "Python で CSV を読むには？");
    await bot.receive(recovered);
    await bot.wait();
    expect(bot.judge.mock.calls.map(([{ messageId }]) => messageId)).toEqual(["10", "11"]);
    expect(bot.input().text).toBe("Python で CSV を読むには？");
  });

  test("keep the earlier ones when an edit makes the last one a mention", async () => {
    const bot = setup({ settings: { historyEnabled: false } });
    await bot.post("10", "Python で CSV を読むには？");
    const last = await bot.post("11", "急ぎ");
    Object.assign(last, bot.message("11", "急ぎです", { mentioned: true }));
    await bot.wait();
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(bot.input().text).toBe("Python で CSV を読むには？\n急ぎです");
  });

  test("keep an earlier image when an edit leaves the last one with only a mention", async () => {
    const bot = setup();
    await bot.post("10", "", { attachments: ["cat.png"] });
    const last = await bot.post("11", "何の種類？");
    Object.assign(last, bot.message("11", "", { mentioned: true }));
    await bot.wait();
    expect(bot.reply).not.toHaveBeenCalled();
    expect(bot.input().text).toBe("[添付ファイルあり、内容は未取得: cat.png]");
  });

  test("keep the earlier ones when an edit leaves the last one with only a mention", async () => {
    const bot = setup({ settings: { historyEnabled: false } });
    await bot.post("10", "Python で CSV を読むには？");
    const last = await bot.post("11", "急ぎ");
    Object.assign(last, bot.message("11", "", { mentioned: true }));
    await bot.wait();
    expect(bot.reply).not.toHaveBeenCalled();
    expect(bot.judge).not.toHaveBeenCalled();
    expect(bot.input().text).toBe("Python で CSV を読むには？");
  });

  test.each([true, false])(
    "are answered from the one before when an edit empties the last one (reply gate %p)",
    async (replyGateEnabled) => {
      const bot = setup({ settings: { replyGateEnabled } });
      await bot.post("10", "Python で CSV を読むには？");
      const last = await bot.post("11", "", { attachments: ["cat.png"] });
      last.attachments.clear();
      await bot.wait();
      expect(bot.generate.mock.calls.map(([, , requestId]) => requestId)).toEqual(["10"]);
      expect(bot.input().text).toBe("Python で CSV を読むには？");
    },
  );

  test("are answered without a deleted one, from the one before when it was the last", async () => {
    for (const [deleted, requestId, text] of [
      ["10", "12", "二\n三"],
      ["12", "11", "一\n二"],
    ] as const) {
      const bot = setup({ settings: { historyEnabled: false } });
      await bot.post("10", "一");
      await bot.post("11", "二");
      await bot.post("12", "三");
      bot.batcher.delete([deleted]);
      await bot.wait();
      expect(bot.state().new_message).toBe(`user (@user): ${text}`);
      expect(bot.generate).toHaveBeenCalledTimes(1);
      expect(bot.generate.mock.calls[0]?.[2]).toBe(requestId);
      expect(bot.input().text).toBe(text);
    }
  });

  test("get no reply when all of them are deleted", async () => {
    const bot = setup();
    await bot.post("10", "前半");
    await bot.post("11", "後半");
    bot.batcher.delete(["10", "11"]);
    await bot.wait();
    expect(bot.judge).not.toHaveBeenCalled();
    expect(bot.generate).not.toHaveBeenCalled();
  });

  test("send the attachments of the earlier ones when history is turned off during the wait", async () => {
    const bot = setup();
    await bot.post("10", "これ", { attachments: ["cat.png"] });
    await bot.post("11", "何の種類？");
    bot.settings.historyEnabled = false;
    await bot.wait();
    expect(bot.input().text).toBe("これ\n何の種類？");
    expect(bot.input().parts).toEqual([
      { type: "image_url", image_url: { url: "https://cdn.test/cat.png" } },
    ]);
  });

  test("a recovered message is not held back", async () => {
    const bot = setup();
    await bot.handler(bot.message("10", "おすすめの本は？"), (input) =>
      records.claimRecovered(input),
    );
    expect(bot.judge).toHaveBeenCalledTimes(1);
  });

  test("leave no record when shutdown drops them, so that the next start can answer", async () => {
    const bot = setup();
    await bot.post("10", "前半");
    bot.batcher.close();
    await bot.wait();
    expect(bot.judge).not.toHaveBeenCalled();
    expect(records.isRecoverable("10")).toBe(true);
  });

  test("follow the settings as they are when the wait ends", async () => {
    const bot = setup();
    await bot.post("10", "前半");
    bot.settings.autoReplyChannels = [];
    await bot.wait();
    expect(bot.judge).not.toHaveBeenCalled();
    expect(bot.generate).not.toHaveBeenCalled();
  });

  test("stay a reply to the bot when an earlier one is", async () => {
    const withWindow = setup();
    await withWindow.post("10", "それって", { repliesTo: { id: "1", authorId: BOT_ID } });
    await withWindow.post("11", "いつから？");
    await withWindow.wait();
    expect(withWindow.build.mock.calls[0]?.[0].current.message_reference?.message_id).toBe("1");
    expect(withWindow.state().reply_target).toBe("bot: 前の回答");

    const without = setup({ settings: { historyEnabled: false } });
    await without.post("20", "それって", { repliesTo: { id: "1", authorId: BOT_ID } });
    await without.post("21", "いつから？");
    await without.wait();
    expect(without.state().is_reply_to_bot).toBe(true);
  });

  describe("and the reaction gate", () => {
    const settings = { discordToolsEnabled: true };

    test.each([true, false])(
      "drops a deleted reply target before reaction judgment (deleted %s)",
      async (remove) => {
        let deleted = false;
        const bot = setup({
          settings,
          replyDeletion: { isDeleted: (id) => deleted && id === "1" },
        });
        bot.judge.mockImplementationOnce(async () => {
          deleted = remove;
          return "reply";
        });
        await bot.post("10", "了解", { repliesTo: { id: "1", authorId: BOT_ID } });
        await bot.wait();
        expect(bot.judgeReaction).toHaveBeenCalledTimes(remove ? 0 : 1);
        expect(bot.input().conversation?.replyTargetRef).toBe(remove ? undefined : "m1");
        if (remove) expect(bot.input().conversation?.messages).toEqual([]);
      },
    );

    test("a deletion during judgment moves the reaction judgment to the survivor", async () => {
      let deleted = false;
      const bot = setup({ settings, replyDeletion: { isDeleted: (id) => deleted && id === "11" } });
      bot.judge.mockImplementationOnce(async () => {
        deleted = true;
        return "reply";
      });
      await bot.post("10", "なるほど");
      await bot.post("11", "ありがとう");
      await bot.wait();
      expect(bot.judgeReaction.mock.calls[0]?.[0].state.new_message).toBe("user (@user): なるほど");
      expect(bot.generate.mock.calls[0]?.[2]).toBe("10");
    });

    test("judges the joined text", async () => {
      const bot = setup({ settings });
      await bot.post("10", "なるほど");
      await bot.post("11", "ありがとう");
      await bot.wait();
      expect(bot.judgeReaction.mock.calls[0]?.[0].state.new_message).toBe(
        "user (@user): なるほど\nありがとう",
      );
    });

    test("is not asked when the joined text is too long before it is cut", async () => {
      const bot = setup({ settings });
      await bot.post("10", "あ".repeat(400));
      await bot.post("11", "よろしく");
      await bot.wait();
      expect(bot.generate).toHaveBeenCalledTimes(1);
      expect(bot.judgeReaction).not.toHaveBeenCalled();
    });

    test("is not asked when an earlier one has an attachment", async () => {
      const bot = setup({ settings });
      await bot.post("10", "これ", { attachments: ["cat.png"] });
      await bot.post("11", "よろしく");
      await bot.wait();
      expect(bot.generate).toHaveBeenCalledTimes(1);
      expect(bot.judgeReaction).not.toHaveBeenCalled();
    });

    test("leaves what waits alone when a mention it answered arrives again", async () => {
      spyOn(DiscordActionService.prototype, "addReaction").mockImplementation(
        async () => '{"ok":true}',
      );
      const bot = setup({ settings });
      bot.judgeReaction.mockImplementationOnce(async () => "👍");
      const mention = await bot.post("10", "ありがとう", { mentioned: true });
      expect(bot.generate).not.toHaveBeenCalled();
      expect(records.findByTrigger("10")).toBeNull();
      await bot.post("11", "Python で CSV を読むには？");
      await bot.receive(mention);
      await bot.wait();
      expect(bot.generate.mock.calls.map(([, , requestId]) => requestId)).toEqual(["11"]);
    });
  });
});
