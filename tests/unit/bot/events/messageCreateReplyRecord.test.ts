import { describe, expect, mock, spyOn, test } from "bun:test";
import { type Message, MessageType } from "discord.js";
import {
  createDeleteOwnMessage,
  createMessageCreateHandler,
} from "../../../../src/bot/events/messageCreate";
import type { IChatService } from "../../../../src/services/chatService";
import type { IModelService } from "../../../../src/services/modelService";
import type { IReplyRecordService } from "../../../../src/services/replyRecordService";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

function createReplyRecordService(events: string[]): IReplyRecordService {
  return {
    deletePendingWithoutPages: mock(async () => true),
    createPending: mock(async () => true),
    appendPage: mock(async () => ({ recorded: true, finalized: false })),
    removePage: mock(async () => {
      events.push("record-remove");
      return true;
    }),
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

describe("message create reply-record funnel", () => {
  test.each(["completed", "stopped", "failed", "throw", "empty", "duplicate"] as const)(
    "records replies with history disabled (%s)",
    async (outcome) => {
      const events: string[] = [];
      const page = {
        id: "page",
        edit: mock(async () => {}),
        delete: mock(async () => {}),
      };
      const channel = { id: "channel", isThread: () => false, send: mock(async () => page) };
      const message = {
        id: "trigger",
        content: "<@bot> request",
        type: MessageType.Default,
        channel,
        mentions: { has: mock(() => true) },
        author: { id: "user", username: "user", bot: false },
        member: null,
        client: { user: { id: "bot" } },
        guild: { id: "guild", members: { me: null } },
        attachments: { values: () => [] },
        reply: mock(async () => {}),
      } as unknown as Message;
      const settingsService = {
        ...createMockSettingsService(),
        getGuildSettings: mock(async () => createMockGuildSettings({ historyEnabled: false })),
      };
      const modelService = { getModelName: mock(async () => "model") } as unknown as IModelService;
      const generateChatResponse = mock(async () => {
        if (outcome === "throw") throw new Error("generation threw before returning a result");
        const generations =
          outcome === "empty"
            ? []
            : [
                { id: "generation-1", serverTools: false, keySource: "default" as const },
                { id: "generation-2", serverTools: true, keySource: "default" as const },
              ];
        if (outcome === "stopped")
          return { status: "cancelled" as const, history: [], generations };
        if (outcome === "failed")
          return {
            status: "error" as const,
            error: new Error("generation failed"),
            history: [],
            generations,
          };
        return {
          status: "final" as const,
          text: "answer",
          finishReason: "stop" as const,
          history: [],
          generations,
        };
      });
      const chatService = { isClosing: false, generateChatResponse } as unknown as IChatService;
      const replyRecordService = {
        ...createReplyRecordService(events),
        finalize: mock(async () => {
          events.push("finalize");
          return true;
        }),
        saveGenerations: mock(async () => {
          events.push("save");
          return true;
        }),
      };
      if (outcome === "duplicate") {
        replyRecordService.createPending = mock(async () => false);
        replyRecordService.findByTrigger = mock(() => ({
          triggerMsgId: "trigger",
          channelId: "channel",
          guildId: "guild",
          status: "completed",
          pageCount: 1,
          createdAt: 1,
          finalizedAt: 2,
          settledAt: 2,
        })) as IReplyRecordService["findByTrigger"];
      }

      await createMessageCreateHandler(
        chatService,
        settingsService,
        modelService,
        createMockApiKeyService(),
        {
          replyRecordService,
        },
      )(message);

      expect(replyRecordService.createPending).toHaveBeenCalledWith(
        expect.objectContaining({ triggerMsgId: "trigger" }),
      );
      if (outcome === "duplicate") {
        expect(generateChatResponse).not.toHaveBeenCalled();
        expect(channel.send).not.toHaveBeenCalled();
      } else {
        const status = outcome === "throw" ? "failed" : outcome === "empty" ? "completed" : outcome;
        expect(replyRecordService.finalize).toHaveBeenCalledWith(
          "trigger",
          status,
          expect.any(Number),
          "test-model:fixture",
        );
        if (outcome === "throw" || outcome === "empty") {
          expect(replyRecordService.saveGenerations).not.toHaveBeenCalled();
        } else {
          expect(replyRecordService.saveGenerations).toHaveBeenCalledWith("trigger", [
            { id: "generation-1", serverTools: false, keySource: "default" as const },
            { id: "generation-2", serverTools: true, keySource: "default" as const },
          ]);
          expect(events.slice(-2)).toEqual(["finalize", "save"]);
        }
      }
    },
  );

  test.each([
    { finalized: true, deleted: true },
    { finalized: false, deleted: false },
  ])(
    "deletes an unrecorded page only when the record was finalized (finalized: $finalized)",
    async ({ finalized, deleted }) => {
      const page = { id: "page", edit: mock(async () => {}), delete: mock(async () => {}) };
      const channel = { id: "channel", isThread: () => false, send: mock(async () => page) };
      const message = {
        id: "trigger",
        content: "<@bot> request",
        type: MessageType.Default,
        channel,
        mentions: { has: mock(() => true) },
        author: { id: "user", username: "user", bot: false },
        member: null,
        client: { user: { id: "bot" } },
        guild: { id: "guild", members: { me: null } },
        attachments: { values: () => [] },
        reply: mock(async () => {}),
      } as unknown as Message;
      const settingsService = {
        ...createMockSettingsService(),
        getGuildSettings: mock(async () => createMockGuildSettings({ historyEnabled: false })),
      };
      const modelService = { getModelName: mock(async () => "model") } as unknown as IModelService;
      const chatService = {
        isClosing: false,
        generateChatResponse: mock(async () => ({
          status: "final" as const,
          text: "answer",
          finishReason: "stop" as const,
          history: [],
          generations: [],
        })),
      } as unknown as IChatService;
      const replyRecordService = {
        ...createReplyRecordService([]),
        appendPage: mock(async () => ({ recorded: false, finalized })),
      };

      await createMessageCreateHandler(
        chatService,
        settingsService,
        modelService,
        createMockApiKeyService(),
        { replyRecordService },
      )(message);

      expect(channel.send).toHaveBeenCalledTimes(1);
      if (deleted) expect(page.delete).toHaveBeenCalled();
      else expect(page.delete).not.toHaveBeenCalled();
    },
  );

  test("removes a page record before deleting the Discord message", async () => {
    const events: string[] = [];
    const botMessage = {
      id: "page-1",
      delete: mock(async () => {
        events.push("discord-delete");
      }),
      edit: mock(async () => {}),
    } as unknown as Message;

    await createDeleteOwnMessage(
      createReplyRecordService(events),
      "trigger",
      "model",
      0,
    )(botMessage);

    expect(events).toEqual(["record-remove", "discord-delete"]);
  });

  test("neutralizes instead of deleting when page-record removal fails", async () => {
    const warnLines: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(((line: string) => {
      warnLines.push(line);
    }) as typeof console.warn);
    try {
      const botMessage = {
        id: "page-1",
        delete: mock(async () => {}),
        edit: mock(async () => {}),
      } as unknown as Message;
      const replyRecordService = createReplyRecordService([]);
      replyRecordService.removePage = mock(async () => {
        throw new Error("record failure with message content");
      });

      await createDeleteOwnMessage(replyRecordService, "trigger", "model", 0)(botMessage);

      expect(botMessage.delete).not.toHaveBeenCalled();
      expect(botMessage.edit).toHaveBeenCalledTimes(1);
      expect(warnLines.join("\n")).toContain('"error":"Error"');
      expect(warnLines.join("\n")).not.toContain("record failure with message content");
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("finalizes with rendered pages when a middle page registration fails", async () => {
    const pageMessages = ["page-1", "page-2", "page-3"].map((id) => ({
      id,
      edit: mock(async () => {}),
      delete: mock(async () => {}),
    }));
    const channel = {
      id: "channel",
      isThread: () => false,
      send: mock(async () => pageMessages.shift() ?? pageMessages[0]),
    };
    const message = {
      id: "trigger",
      content: "<@bot> request",
      type: MessageType.Default,
      channel,
      mentions: { has: mock(() => true) },
      author: { id: "user", username: "user", bot: false },
      member: null,
      client: { user: { id: "bot" } },
      guild: { id: "guild", members: { me: null } },
      attachments: { values: () => [] },
      reply: mock(async () => {}),
    } as unknown as Message;
    const settingsService = {
      ...createMockSettingsService(),
      getGuildSettings: mock(async () =>
        createMockGuildSettings({
          guildId: "guild",
          defaultModel: "model",
          freeModelsOnly: false,
          showLlmDetails: false,
          autoReplyChannels: [],
          allowedChannels: null,
          webSearchEnabled: false,
          reasoningDisplayEnabled: false,
          twitterExpandEnabled: true,
          historyEnabled: true,
          createdAt: "now",
          updatedAt: "now",
        }),
      ),
    };
    const modelService = {
      getModelName: mock(async () => "model"),
    } as unknown as IModelService;
    const renderedText = "x".repeat(9_000);
    const chatService = {
      cancelAll: mock(() => {}),
      isClosing: false,
      generateChatResponse: mock(
        async (
          _guildId: string,
          _input: unknown,
          _requestId: string,
          updater: { beginTurn(): void; stageContent(text: string): Promise<void> },
        ) => {
          updater.beginTurn();
          await updater.stageContent(renderedText);
          return {
            status: "final" as const,
            text: renderedText,
            finishReason: "stop" as const,
            history: [],
            model: "answered/model",
            provider: "provider",
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          };
        },
      ),
    } as unknown as IChatService;
    let appendCount = 0;
    const replyRecordService = {
      ...createReplyRecordService([]),
      appendPage: mock(async () => {
        appendCount += 1;
        return { recorded: appendCount !== 2, finalized: false };
      }),
      finalize: mock(async () => true),
    } satisfies IReplyRecordService;

    await createMessageCreateHandler(
      chatService,
      settingsService,
      modelService,
      createMockApiKeyService(),
      {
        replyRecordService,
      },
    )(message);

    expect(replyRecordService.finalize).toHaveBeenCalledWith(
      "trigger",
      "completed",
      3,
      "answered/model",
    );
  });

  test("does not leak reply text into logs when fatal cleanup fails", async () => {
    const secretText = `secret-${crypto.randomUUID()}`;
    const warnLines: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(((line: string) => {
      warnLines.push(line);
    }) as typeof console.warn);
    try {
      class FakeDiscordApiError extends Error {
        requestBody = {
          json: { components: [{ type: 17, components: [{ type: 10, content: secretText }] }] },
        };

        constructor() {
          super("Invalid Form Body");
          this.name = "DiscordAPIError[50035]";
        }
      }
      const pageMessage = {
        id: "page-1",
        edit: mock(async () => {
          throw new FakeDiscordApiError();
        }),
        delete: mock(async () => {}),
      };
      const channel = { id: "channel", isThread: () => false, send: mock(async () => pageMessage) };
      const message = {
        id: "trigger",
        content: "<@bot> request",
        type: MessageType.Default,
        channel,
        mentions: { has: mock(() => true) },
        author: { id: "user", username: "user", bot: false },
        member: null,
        client: { user: { id: "bot" } },
        guild: { id: "guild", members: { me: null } },
        attachments: { values: () => [] },
        reply: mock(async () => {}),
      } as unknown as Message;
      const settingsService = {
        ...createMockSettingsService(),
        getGuildSettings: mock(async () =>
          createMockGuildSettings({
            guildId: "guild",
            defaultModel: "model",
            freeModelsOnly: false,
            showLlmDetails: false,
            autoReplyChannels: [],
            allowedChannels: null,
            webSearchEnabled: false,
            reasoningDisplayEnabled: false,
            twitterExpandEnabled: true,
            historyEnabled: false,
            createdAt: "now",
            updatedAt: "now",
          }),
        ),
      };
      const modelService = { getModelName: mock(async () => "model") } as unknown as IModelService;
      const chatService = {
        cancelAll: mock(() => {}),
        isClosing: false,
        generateChatResponse: mock(
          async (
            _guildId: string,
            _input: unknown,
            _requestId: string,
            updater: { beginTurn(): void; stageContent(text: string): Promise<void> },
          ) => {
            updater.beginTurn();
            await updater.stageContent(secretText);
            throw new Error("boom");
          },
        ),
      } as unknown as IChatService;

      await createMessageCreateHandler(
        chatService,
        settingsService,
        modelService,
        createMockApiKeyService(),
        {},
      )(message);

      const combined = warnLines.join("\n");
      expect(combined).toContain("Failed to clean up a bot message");
      expect(combined).not.toContain(secretText);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
