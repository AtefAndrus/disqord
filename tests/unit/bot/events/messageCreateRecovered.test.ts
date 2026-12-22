import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { type Message, MessageType } from "discord.js";
import { createMessageCreateHandler } from "../../../../src/bot/events/messageCreate";
import { deleteShellResults } from "../../../../src/bot/shellResultPublisher";
import { ReplyRecordRepository } from "../../../../src/db/repositories/replyRecord";
import { ReplyResultRepository } from "../../../../src/db/repositories/replyResult";
import { applyMigrations } from "../../../../src/db/schema";
import type { ShellRunRecord } from "../../../../src/llm/toolLoop";
import type { ChatUserInput, IChatService } from "../../../../src/services/chatService";
import type {
  BuildConversationWindowInput,
  ConversationWindowService,
} from "../../../../src/services/conversationWindow";
import { DiscordActionService } from "../../../../src/services/discordActionService";
import type { IModelService } from "../../../../src/services/modelService";
import type { IReactionGateService } from "../../../../src/services/reactionGateService";
import type { IReplyGateService } from "../../../../src/services/replyGateService";
import { ReplyRecordService } from "../../../../src/services/replyRecordService";
import type { GuildSettings } from "../../../../src/types";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

const LATE_NOTE = "Bot の停止中に届いた発言への返答";
const POSTED_AT = Date.UTC(2026, 11, 22, 3, 0, 0);

describe("a message recovered after the bot was down", () => {
  let database: Database;
  let records: ReplyRecordRepository;
  let info: ReturnType<typeof spyOn>;

  beforeEach(() => {
    database = new Database(":memory:");
    applyMigrations(database);
    records = new ReplyRecordRepository(database);
    info = spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    info.mockRestore();
    database.close();
  });

  function setup(
    options: {
      message?: Record<string, unknown>;
      mentioned?: boolean;
      settings?: Partial<GuildSettings>;
      decision?: "reply" | "silent";
      emoji?: string;
      payer?: null;
      closing?: boolean;
      /** Shutdown begins while the conversation window is being built. */
      closesDuringWindow?: boolean;
      stopped?: boolean;
      shellRuns?: ShellRunRecord;
      /** The answer is not finished before this resolves. */
      hold?: Promise<void>;
    } = {},
  ) {
    const edits: string[] = [];
    const page = {
      id: "page",
      edit: mock(async (payload: unknown) => {
        edits.push(JSON.stringify(payload));
      }),
      delete: mock(async () => {}),
    };
    const send = mock(async () => page);
    const reply = mock(async (_payload: unknown) => page);
    const message = {
      id: "trigger",
      content: options.mentioned === false ? "おすすめの本は？" : "<@123> おすすめの本は？",
      createdTimestamp: POSTED_AT,
      type: MessageType.Default,
      channel: { id: "channel", send, isThread: () => false },
      channelId: "channel",
      mentions: { has: mock(() => options.mentioned !== false), repliedUser: null },
      author: { id: "user", username: "user", bot: false },
      member: null,
      client: { user: { id: "123", username: "bot" } },
      guild: {
        id: "guild",
        members: { me: null },
        emojis: { cache: new Map(), fetch: async () => new Map() },
      },
      attachments: { values: () => [], size: 0 },
      poll: null,
      reply,
      ...options.message,
    } as unknown as Message;
    const chat = {
      isClosing: options.closing ?? false,
      closingSignal: new AbortController().signal,
    };
    const generate = mock(async (_guildId: string, _input: ChatUserInput) => {
      await options.hold;
      return {
        status: options.stopped ? "cancelled" : "final",
        text: "答え",
        finishReason: "stop",
        history: [],
        generations: [],
        shellRuns: options.shellRuns,
      };
    });
    const judge = mock<IReplyGateService["judge"]>(async () => options.decision ?? "reply");
    const build = mock(async (_input: BuildConversationWindowInput) => {
      if (options.closesDuringWindow) chat.isClosing = true;
      return {
        messages: [
          {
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
          },
        ],
        sessionId: "session",
        windowStartMessageId: "1",
        toolContext: { resolveMessageRef: () => undefined },
      };
    });
    const apiKeys = createMockApiKeyService();
    if (options.payer === null) {
      apiKeys.resolveForMention = mock(() => null);
      apiKeys.resolveForGuild = mock(() => null);
    }
    const handler = createMessageCreateHandler(
      Object.assign(chat, { generateChatResponse: generate }) as unknown as IChatService,
      {
        ...createMockSettingsService(),
        getGuildSettings: mock(async () =>
          createMockGuildSettings({
            historyEnabled: true,
            replyGateEnabled: true,
            autoReplyChannels: ["channel"],
            showLlmDetails: false,
            ...options.settings,
          }),
        ),
      },
      {
        getModelName: mock(async () => "model"),
        isMultimodalCapable: mock(async () => true),
      } as unknown as IModelService,
      apiKeys,
      {
        replyRecordService: new ReplyRecordService(records),
        replyResults: new ReplyResultRepository(database),
        conversationWindow: { build } as unknown as ConversationWindowService,
        replyGate: { judge, wasSilenced: () => false, wasAnswered: () => false },
        reactionGate: {
          judge: mock<IReactionGateService["judge"]>(async () => options.emoji ?? null),
        },
      },
    );
    const recover = (): Promise<void> => handler(message, (input) => records.claimRecovered(input));
    return { handler, message, recover, send, reply, generate, judge, build, edits };
  }

  /** What the next start does before it recovers anything. */
  function restart(): void {
    records.markPendingFailed();
  }

  test("is answered as a reply, with the note, a detached window, and its posting time", async () => {
    const fixture = setup();
    await fixture.recover();
    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.reply).toHaveBeenCalledTimes(1);
    expect(fixture.reply.mock.calls[0]?.[0]).toMatchObject({
      allowedMentions: { parse: [], repliedUser: false },
    });
    expect(fixture.edits.at(-1)).toContain(LATE_NOTE);
    expect(fixture.build.mock.calls[0]?.[0].detached).toBe(true);
    expect(fixture.generate.mock.calls[0]?.[1].missedAt).toBe(POSTED_AT);
    expect(records.findByTrigger("trigger")?.status).toBe("completed");
    expect(records.listPages("trigger")).toHaveLength(1);
  });

  test("is followed by the results of its shell runs, which go when it is deleted", async () => {
    const send = mock(async () => ({ id: "result" }));
    const deleteMessage = mock(async (_id: string) => {});
    const fixture = setup({
      message: {
        channel: {
          id: "channel",
          send,
          isThread: () => false,
          messages: { fetch: mock(async () => ({})), delete: deleteMessage },
        },
      },
      shellRuns: {
        containerId: "run",
        items: [
          {
            type: "openrouter:shell",
            status: "completed",
            container_id: "run",
            action: { commands: ["date"] },
            output: [{ stdout: "ok", stderr: "", outcome: { type: "exit", exit_code: 0 } }],
          },
        ],
        unreadableCount: 0,
        omittedCount: 0,
        aborted: false,
      },
    });
    const results = new ReplyResultRepository(database);
    await fixture.recover();
    expect(send).toHaveBeenCalledTimes(1);
    expect(results.list("trigger")).toEqual(["result"]);
    expect(records.listPages("trigger")).toHaveLength(1);
    expect(deleteMessage).not.toHaveBeenCalled();
    await deleteShellResults(fixture.message.id, results, () => fixture.message.channel.messages);
    expect(deleteMessage.mock.calls).toEqual([["result"]]);
  });

  test("differs from the same message arriving normally", async () => {
    const fixture = setup();
    await fixture.handler(fixture.message);
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.reply).not.toHaveBeenCalled();
    expect(fixture.edits.at(-1)).not.toContain(LATE_NOTE);
    expect(fixture.build.mock.calls[0]?.[0].detached).toBeUndefined();
    expect(fixture.generate.mock.calls[0]?.[1].missedAt).toBeUndefined();
  });

  test.each(["normal", "recovered"])(
    "is left alone while the %s path is still answering it, and afterwards",
    async (first) => {
      const hold = Promise.withResolvers<void>();
      const fixture = setup({ hold: hold.promise });
      const normal = (): Promise<void> => fixture.handler(fixture.message);
      const [winner, loser] =
        first === "normal" ? [normal, fixture.recover] : [fixture.recover, normal];
      const answering = winner();
      for (let turn = 0; turn < 50 && fixture.generate.mock.calls.length === 0; turn++)
        await Bun.sleep(0);
      expect(records.findByTrigger("trigger")?.status).toBe("pending");
      // Not awaited before the release: a second answer would wait for it as well.
      const second = loser();
      await Bun.sleep(5);
      expect(fixture.generate).toHaveBeenCalledTimes(1);
      hold.resolve();
      await Promise.all([answering, second]);
      await loser();
      expect(fixture.generate).toHaveBeenCalledTimes(1);
      expect(records.findByTrigger("trigger")?.status).toBe("completed");
      expect(records.listPages("trigger")).toHaveLength(1);
    },
  );

  test("keeps the note when it is stopped", async () => {
    const recovered = setup({ stopped: true });
    await recovered.recover();
    expect(recovered.edits.at(-1)).toContain("🛑 Stopped");
    expect(recovered.edits.at(-1)).toContain(LATE_NOTE);

    records.deleteByGuild("guild");
    const normal = setup({ stopped: true });
    await normal.handler(normal.message);
    expect(normal.edits.at(-1)).toContain("🛑 Stopped");
    expect(normal.edits.at(-1)).not.toContain(LATE_NOTE);
  });

  test("the paid gate is not asked once shutdown has begun", async () => {
    const recovered = setup({ mentioned: false, closesDuringWindow: true });
    await recovered.recover();
    expect(recovered.build).toHaveBeenCalledTimes(1);
    expect(recovered.judge).not.toHaveBeenCalled();
    expect(recovered.generate).not.toHaveBeenCalled();

    records.deleteByGuild("guild");
    const normal = setup({ mentioned: false, closesDuringWindow: true });
    await normal.handler(normal.message);
    expect(normal.judge).not.toHaveBeenCalled();
    restart();
    expect(records.isRecoverable("trigger")).toBe(true);
  });

  test("is judged once across restarts when the gate keeps it silent", async () => {
    const fixture = setup({ mentioned: false, decision: "silent" });
    for (let start = 0; start < 3; start++) {
      restart();
      await fixture.recover();
    }
    expect(fixture.judge).toHaveBeenCalledTimes(1);
    expect(fixture.generate).not.toHaveBeenCalled();
    expect(records.findByTrigger("trigger")).toMatchObject({ status: "failed", pageCount: 0 });
  });

  test("keeps its record after a reaction-only answer", async () => {
    const react = spyOn(DiscordActionService.prototype, "addReaction").mockImplementation(
      async () => '{"ok":true}',
    );
    const fixture = setup({ emoji: "👍", settings: { discordToolsEnabled: true } });
    await fixture.recover();
    expect(react).toHaveBeenCalledTimes(1);
    expect(fixture.generate).not.toHaveBeenCalled();
    expect(records.isRecoverable("trigger")).toBe(false);
    react.mockRestore();
  });

  test.each([
    ["a mention without text", { message: { content: "<@123>" } }],
    ["a mention nobody pays for", { payer: null }],
  ])("%s gets no late refusal and takes no record", async (_name, options) => {
    const fixture = setup(options);
    await fixture.recover();
    expect(fixture.reply).not.toHaveBeenCalled();
    expect(fixture.generate).not.toHaveBeenCalled();
    expect(records.findByTrigger("trigger")).toBeNull();
  });

  test("an unusable attachment gets no late refusal and is not tried again", async () => {
    const attachments = new Map([
      ["1", { id: "1", name: "a.zip", url: "", contentType: "application/zip", size: 1 }],
    ]);
    const fixture = setup({ message: { attachments } });
    await fixture.recover();
    expect(fixture.reply).not.toHaveBeenCalled();
    expect(records.findByTrigger("trigger")).toMatchObject({ status: "failed", pageCount: 0 });
  });

  test("is not started once shutdown has begun, and stays available to the next start", async () => {
    const fixture = setup({ closing: true });
    await fixture.recover();
    expect(fixture.generate).not.toHaveBeenCalled();
    restart();
    expect(records.isRecoverable("trigger")).toBe(true);
  });

  test("is not answered when its record cannot be written", async () => {
    const fixture = setup();
    await expect(
      fixture.handler(fixture.message, () => {
        throw new Error("database is locked");
      }),
    ).rejects.toThrow("database is locked");
    expect(fixture.generate).not.toHaveBeenCalled();
    expect(fixture.reply).not.toHaveBeenCalled();
  });
});
