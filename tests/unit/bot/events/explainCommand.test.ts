import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  ComponentType,
  DiscordAPIError,
  InteractionContextType,
  type InteractionEditReplyOptions,
  type InteractionReplyOptions,
  type MessageContextMenuCommandInteraction,
  MessageFlags,
  MessageReferenceType,
  MessageType,
  PermissionFlagsBits,
  PermissionsBitField,
  RESTJSONErrorCodes,
  Routes,
} from "discord.js";
import {
  EXPLAIN_BACKGROUND_PROMPT,
  EXPLAIN_SYSTEM_PROMPT,
} from "../../../../src/bot/commands/explain";
import { commandDefinitions } from "../../../../src/bot/commands/index";
import {
  handleExplainCommand,
  type IExplainConversation,
  InteractionReplyDestination,
} from "../../../../src/bot/events/explainCommand";
import {
  type CommandHandlers,
  createInteractionCreateHandler,
} from "../../../../src/bot/events/interactionCreate";
import { updateFinalMessages } from "../../../../src/bot/events/streamingUpdater";
import { AppError } from "../../../../src/errors";
import type { ITranscriptionClient } from "../../../../src/llm/openrouter";
import { MAX_PDF_BYTES } from "../../../../src/services/attachmentParser";
import type { IChatService } from "../../../../src/services/chatService";
import { ConversationWindowService } from "../../../../src/services/conversationWindow";
import type { ICronService } from "../../../../src/services/cronService";
import { DiscordMessageReader } from "../../../../src/services/discordMessageReader";
import type { IModelService } from "../../../../src/services/modelService";
import type { GuildSettings } from "../../../../src/types";
import {
  buildErrorContainer,
  REASONING_COMPONENT_ID,
  SEARCH_LINKS_COMPONENT_ID,
  SHELL_RUN_COMPONENT_ID,
} from "../../../../src/utils/chatContainerBuilder";
import { createInFlightTracker, type IInFlightTracker } from "../../../../src/utils/inFlight";
import { logger } from "../../../../src/utils/logger";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockMediaModels,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

const NOW = Date.UTC(2026, 0, 1);
const DEADLINE = 13 * 60_000;
const SOURCE_ROUTE = Routes.channelMessage("channel", "target");
const REPLY_ROUTE = Routes.channelMessage("channel", "quoted");
const IMAGE = "https://cdn.discordapp.com/attachments/channel/id/image.png";
const PDF = "https://cdn.discordapp.com/attachments/channel/id/test.pdf";
const READ_HISTORY = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;
const STOP_TEXT = "解説が制限時間に達しました。";
const REPLY_UNAVAILABLE = "返信先のメッセージは取得できませんでした。";
const PARTIAL = "受信済みの解説。";
const LONG_TEXT = "用語の解説。".repeat(850);

const originalFetch = globalThis.fetch;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function discordError(code: number, message: string, status: number): DiscordAPIError {
  return new DiscordAPIError(
    { code, message },
    code,
    status,
    "PATCH",
    "https://discord.com/api/v10/webhooks/123/test-interaction-token/messages/@original",
    { body: undefined, files: undefined },
  );
}

type Generation = Awaited<ReturnType<IChatService["generateChatResponse"]>>;
function finalResult(text = PARTIAL): Generation {
  return { status: "final", text, history: [], generations: [], finishReason: "stop" };
}

function fixture(
  message: object = { type: MessageType.Default, content: "API について" },
  settings: Partial<GuildSettings> = {},
  conversation?: IExplainConversation,
) {
  const visible = new Map<string, string>();
  const reply = mock(async (_options: InteractionReplyOptions) => {});
  const deferReply = mock(async (_options: { flags: MessageFlags }) => {});
  const editReply = mock(async (options: InteractionEditReplyOptions) => {
    visible.set("@original", JSON.stringify(options));
  });
  let followups = 0;
  const followUp = mock(async (options: InteractionReplyOptions) => {
    const id = `page-${++followups}`;
    visible.set(id, JSON.stringify(options));
    return { id };
  });
  const writeFollowup = mock(async (page: string, options: InteractionEditReplyOptions) => {
    visible.set(page, JSON.stringify(options));
  });
  const deleteMessage = mock(async (page: string) => {
    visible.delete(page);
  });
  const channelSend = mock();
  const permissions: Record<string, bigint> = { person: READ_HISTORY, bot: READ_HISTORY };
  const fetchChannel = mock(async (_channelId: string): Promise<unknown> => null);
  const channel = {
    send: channelSend,
    isThread: () => false,
    permissionsFor: (subject: { id: string }) => new PermissionsBitField(permissions[subject.id]),
    messages: { cache: new Map<string, { content: string }>() },
  };
  const get = mock(async (_route: string, _options?: { signal: AbortSignal }) => message);
  const interaction = {
    guildId: "guild",
    id: "request",
    channelId: "channel",
    targetId: "target",
    createdTimestamp: NOW,
    user: { id: "person" },
    member: { id: "person" },
    channel,
    client: { user: { id: "bot" }, rest: { get }, channels: { fetch: fetchChannel } },
    deferReply,
    reply,
    editReply,
    followUp,
    webhook: { editMessage: writeFollowup, deleteMessage },
    get targetMessage(): never {
      throw new Error("The cached target must not be used");
    },
  } as unknown as MessageContextMenuCommandInteraction;
  const settingsService = {
    ...createMockSettingsService(),
    getGuildSettings: mock(async () => createMockGuildSettings({ guildId: "guild", ...settings })),
  };
  const getModelName = mock(async (): Promise<string | null> => "Fixture");
  const isMultimodalCapable = mock(async (): Promise<boolean | null> => true);
  const modelService = { getModelName, isMultimodalCapable } as unknown as IModelService;
  const apiKeyService = createMockApiKeyService();
  const generate = mock<IChatService["generateChatResponse"]>(
    async (_guild, _input, _id, updater) => {
      await updater.stageContent(PARTIAL);
      return finalResult();
    },
  );
  const closing = new AbortController();
  const cancelAll = mock(() => {});
  const chatService = {
    generateChatResponse: generate,
    cancelRequest: mock(() => true),
    cancelAll,
    get isClosing(): boolean {
      return cancelAll.mock.calls.length > 0;
    },
    closingSignal: closing.signal,
  } satisfies IChatService;
  return {
    interaction,
    settingsService,
    channel,
    permissions,
    fetchChannel,
    apiKeyService,
    chatService,
    closing,
    run: () =>
      handleExplainCommand(
        interaction,
        settingsService,
        modelService,
        chatService,
        apiKeyService,
        "perplexity",
        createMockMediaModels(),
        conversation,
      ),
    dispatch(tracker: IInFlightTracker): Promise<void> {
      const handler = createInteractionCreateHandler(
        {} as CommandHandlers,
        settingsService,
        modelService,
        chatService,
        "perplexity",
        {} as ICronService,
        undefined,
        apiKeyService,
        tracker,
        conversation,
        undefined,
        undefined,
        undefined,
        undefined,
        createMockMediaModels(),
      );
      return handler(
        Object.assign(interaction, {
          commandName: "解説する",
          isAutocomplete: () => false,
          isButton: () => false,
          isChatInputCommand: () => false,
          isStringSelectMenu: () => false,
          isChannelSelectMenu: () => false,
          isRoleSelectMenu: () => false,
          isModalSubmit: () => false,
          isMessageContextMenuCommand: () => true,
        }),
      );
    },
    get,
    deferReply,
    reply,
    editReply,
    followUp,
    writeFollowup,
    deleteMessage,
    channelSend,
    getModelName,
    isMultimodalCapable,
    generate,
    visible,
  };
}

function useDeadline(): () => void {
  const schedule = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  spyOn(globalThis, "setTimeout").mockImplementation(
    new Proxy(schedule, {
      apply(target, thisArgument, args) {
        const [handler, delay, ...rest] = args as [TimerHandler, number, ...unknown[]];
        if (delay === DEADLINE && typeof handler === "function") expire = () => handler(...rest);
        return Reflect.apply(target, thisArgument, args);
      },
    }),
  );
  return () => {
    if (!expire) throw new Error("The deadline was not scheduled");
    setSystemTime(NOW + DEADLINE);
    expire();
  };
}

afterEach(() => {
  mock.restore();
  setSystemTime();
  globalThis.fetch = originalFetch;
});

describe("解説する", () => {
  test("registers a guild-installed message command without a default member permission", () => {
    expect(commandDefinitions.find(({ name }) => name === "解説する")?.toJSON()).toMatchObject({
      name: "解説する",
      type: ApplicationCommandType.Message,
      contexts: [InteractionContextType.Guild],
      integration_types: [ApplicationIntegrationType.GuildInstall],
      default_member_permissions: undefined,
    });
  });

  test("collects raw text and uploaded media, and uses the invoking user's payer", async () => {
    setSystemTime(NOW);
    const fetchPdf = mock(
      async () => new Response("%PDF-test", { headers: { "Content-Type": "application/pdf" } }),
    );
    globalThis.fetch = fetchPdf as unknown as typeof fetch;
    const f = fixture(
      {
        type: MessageType.Default,
        content: "対象本文",
        attachments: [
          { id: "1", filename: "image.png", url: IMAGE, content_type: "image/png", size: 4 },
        ],
        components: [
          {
            type: ComponentType.Container,
            components: [
              { type: ComponentType.TextDisplay, content: "コンテナの本文" },
              {
                type: ComponentType.Section,
                components: [{ type: ComponentType.TextDisplay, content: "セクションの本文" }],
                accessory: {
                  type: ComponentType.Thumbnail,
                  media: {
                    attachment_id: "2",
                    url: `${IMAGE}?thumbnail`,
                    content_type: "image/png",
                  },
                },
              },
              {
                type: ComponentType.MediaGallery,
                items: [
                  {
                    media: {
                      attachment_id: "3",
                      url: `${IMAGE}?gallery`,
                      content_type: "image/png",
                    },
                  },
                  {
                    media: { url: "https://external.example/image.png", content_type: "image/png" },
                  },
                  {
                    media: {
                      attachment_id: "2",
                      url: `${IMAGE}?duplicate`,
                      content_type: "image/png",
                    },
                  },
                ],
              },
              {
                type: ComponentType.File,
                name: "test.pdf",
                size: 9,
                file: { attachment_id: "4", url: PDF, content_type: "application/pdf" },
              },
              {
                type: ComponentType.ActionRow,
                components: [{ type: ComponentType.Button, label: "button-label" }],
              },
            ],
          },
        ],
        embeds: [
          {
            title: "見出し",
            description: "説明",
            footer: { text: "フッター" },
            fields: [{ name: "項目", value: "値" }],
            image: { url: "https://external.example/embed.png" },
          },
        ],
      },
      { historyEnabled: true },
    );

    await f.run();

    expect(f.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(f.get.mock.calls).toEqual([[SOURCE_ROUTE]]);
    expect(f.deferReply.mock.invocationCallOrder[0]).toBeLessThan(
      f.get.mock.invocationCallOrder[0],
    );
    expect(f.apiKeyService.resolveForMention).toHaveBeenCalledWith("person", "guild");
    const [guild, input, requestId, , ctx] = f.generate.mock.calls[0];
    expect([guild, requestId, ctx]).toEqual([
      "guild",
      "request",
      expect.objectContaining({
        channelId: "channel",
        userId: "person",
        payer: { key: "test-default", source: "default" },
      }),
    ]);
    expect(input).toEqual({
      text: "対象メッセージ\n対象本文\nコンテナの本文\nセクションの本文\n見出し\n説明\n項目\n値\nフッター",
      parts: [
        { type: "image_url", image_url: { url: IMAGE } },
        { type: "image_url", image_url: { url: `${IMAGE}?thumbnail` } },
        { type: "image_url", image_url: { url: `${IMAGE}?gallery` } },
        {
          type: "file",
          file: {
            filename: "test.pdf",
            file_data: `data:application/pdf;base64,${btoa("%PDF-test")}`,
          },
        },
      ],
      systemPrompt: EXPLAIN_SYSTEM_PROMPT,
    });
    expect(f.isMultimodalCapable).toHaveBeenCalledWith("test-model:fixture", "image");
    expect(fetchPdf).toHaveBeenCalledTimes(1);
    expect(f.visible.get("@original")).toContain(PARTIAL);
    expect(f.visible.get("@original")).not.toContain("stop_response_request");
    expect(f.editReply.mock.calls[0][0].flags).toBe(MessageFlags.IsComponentsV2);
    expect(JSON.stringify(f.editReply.mock.calls[0])).toContain("stop_response_request");
    expect(f.channelSend).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    "uses only the forwarded snapshot even when its V2 field is omitted (%s)",
    async (hasComponents) => {
      setSystemTime(NOW);
      const f = fixture({
        type: MessageType.Reply,
        content: "",
        message_reference: {
          type: MessageReferenceType.Forward,
          channel_id: "other",
          message_id: "source",
        },
        message_snapshots: [
          {
            message: {
              content: "転送時の本文",
              ...(hasComponents && {
                components: [{ type: ComponentType.TextDisplay, content: "転送時の V2" }],
              }),
              attachments: [
                { id: "1", filename: "image.png", url: IMAGE, content_type: "image/png", size: 4 },
              ],
            },
          },
        ],
      });

      await f.run();

      expect(f.get.mock.calls).toEqual([[SOURCE_ROUTE]]);
      const [, input] = f.generate.mock.calls[0];
      expect(input.text).toBe(
        `転送されたメッセージ\n転送時の本文${hasComponents ? "\n転送時の V2" : ""}`,
      );
      expect(input.parts).toEqual([{ type: "image_url", image_url: { url: IMAGE } }]);
    },
  );

  test.each([MessageReferenceType.Default, undefined])(
    "looks up one reply with reference type %s and uses only its text",
    async (type) => {
      setSystemTime(NOW);
      const f = fixture({
        type: MessageType.Reply,
        content: "対象",
        message_reference: { message_id: "quoted", type },
      });
      f.get.mockImplementation(async (route) =>
        route === SOURCE_ROUTE
          ? {
              type: MessageType.Reply,
              content: "対象",
              message_reference: { message_id: "quoted", type },
            }
          : {
              content: "返信先の本文",
              embeds: [{ fields: [{ name: "返信先の項目", value: "値" }] }],
              attachments: [
                { id: "1", filename: "image.png", url: IMAGE, content_type: "image/png" },
              ],
              message_reference: { message_id: "older" },
            },
      );

      await f.run();

      expect(f.get.mock.calls.map(([route]) => route)).toEqual([SOURCE_ROUTE, REPLY_ROUTE]);
      expect(f.get.mock.calls[1][1]?.signal).toBeInstanceOf(AbortSignal);
      expect(f.generate.mock.calls[0][1]).toMatchObject({
        text: "対象メッセージ\n対象\n\n返信先\n返信先の本文\n返信先の項目\n値",
        parts: [],
      });
    },
  );

  test.each([
    [
      "10008 Unknown Message",
      discordError(RESTJSONErrorCodes.UnknownMessage, "Unknown Message", 404),
    ],
    [
      "50013 Missing Permissions",
      discordError(RESTJSONErrorCodes.MissingPermissions, "Missing Permissions", 403),
    ],
    ["50001 Missing Access", discordError(RESTJSONErrorCodes.MissingAccess, "Missing Access", 403)],
    ["timeout", null],
  ] as const)(
    "continues without the cached reply when REST fails (%s)",
    async (_failure, error) => {
      setSystemTime(NOW);
      const cachedReply = { content: "キャッシュに残った返信先の本文" };
      const reply = {
        type: MessageType.Reply,
        content: "対象",
        message_reference: { message_id: "quoted" },
        referenced_message: cachedReply,
      };
      const f = fixture(reply);
      f.channel.messages.cache.set("quoted", cachedReply);
      const fetchReference = mock(async () => cachedReply);
      Object.defineProperty(f.interaction, "targetMessage", {
        value: { channel: f.channel, fetchReference },
      });
      const controller = new AbortController();
      if (!error) {
        spyOn(AbortSignal, "timeout").mockImplementation(() => controller.signal);
      }
      f.get.mockImplementation(async (route) => {
        if (route === SOURCE_ROUTE) return reply;
        if (error) throw error;
        queueMicrotask(() => controller.abort());
        return new Promise(() => {});
      });

      await f.run();

      expect(f.get.mock.calls.map(([route]) => route)).toEqual([SOURCE_ROUTE, REPLY_ROUTE]);
      expect(fetchReference).not.toHaveBeenCalled();
      expect(f.generate.mock.calls[0][1].text).toBe("対象メッセージ\n対象");
      expect(f.visible.get("@original")).toContain(REPLY_UNAVAILABLE);
    },
  );

  test.each([
    [
      discordError(RESTJSONErrorCodes.UnknownInteraction, "Unknown Interaction", 404),
      "Discord rejected the explanation defer",
    ],
    [new Error("ECONNRESET"), "Explanation defer was not confirmed"],
  ])("stops after defer fails (%s)", async (error, expectedLog) => {
    setSystemTime(NOW);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const f = fixture();
    f.deferReply.mockRejectedValueOnce(error);

    await f.run();

    expect(warn.mock.calls[0][0]).toContain(expectedLog);
    expect(f.get).not.toHaveBeenCalled();
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.editReply).not.toHaveBeenCalled();
    expect(f.followUp).not.toHaveBeenCalled();
  });

  test.each([
    [
      discordError(RESTJSONErrorCodes.MissingAccess, "Missing Access", 403),
      "Bot にメッセージを読む権限がありません。",
    ],
    [
      discordError(RESTJSONErrorCodes.MissingPermissions, "Missing Permissions", 403),
      "Bot にメッセージを読む権限がありません。",
    ],
    [
      discordError(RESTJSONErrorCodes.UnknownMessage, "Unknown Message", 404),
      "メッセージが見つかりません。",
    ],
    [new Error("ECONNRESET"), "メッセージの取得に失敗しました。"],
  ])(
    "returns a specific ephemeral V2 error when the target REST lookup fails (%s)",
    async (error, reason) => {
      setSystemTime(NOW);
      const f = fixture();
      f.get.mockRejectedValueOnce(error);

      await f.run();

      expect(f.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      expect(f.generate).not.toHaveBeenCalled();
      expect(f.editReply.mock.calls[0][0].flags).toBe(MessageFlags.IsComponentsV2);
      expect(f.visible.get("@original")).toContain("対象のメッセージを読めませんでした。");
      expect(f.visible.get("@original")).toContain(reason);
      expect(f.followUp).not.toHaveBeenCalled();
      expect(f.channelSend).not.toHaveBeenCalled();
    },
  );

  test.each([
    [{ content: "" }, true, "解説できる内容がありません"],
    [
      { attachments: [{ filename: "file.gz", content_type: "application/gzip" }] },
      true,
      "解説できる内容がありません",
    ],
    [
      { attachments: [{ filename: "image.png", content_type: "image/png", url: IMAGE, size: 4 }] },
      false,
      "モデル非対応",
    ],
  ] as const)(
    "reports empty or unsupported input (%s)",
    async (message, supportsImage, expected) => {
      setSystemTime(NOW);
      const f = fixture(message);
      f.isMultimodalCapable.mockResolvedValueOnce(supportsImage);

      await f.run();

      expect(f.visible.get("@original")).toContain(expected);
      expect(f.generate).not.toHaveBeenCalled();
      expect(f.followUp).not.toHaveBeenCalled();
    },
  );

  describe("the reasoning above a reply, as a spoiler sent before the Collapsible", () => {
    const replyOf = (id: string): object => ({
      type: MessageType.Default,
      content: "",
      author: { id, bot: true },
      components: [
        {
          type: ComponentType.Container,
          components: [
            { type: ComponentType.TextDisplay, id: REASONING_COMPONENT_ID, content: "||推論||" },
            { type: ComponentType.TextDisplay, content: "回答" },
          ],
        },
      ],
    });
    const { author: _author, ...withoutAuthor } = replyOf("bot") as { author: object };

    test.each([
      ["left out of the bot's own reply", replyOf("bot"), "対象メッセージ\n回答"],
      ["kept in another bot's message", replyOf("other"), "対象メッセージ\n||推論||\n回答"],
      [
        "kept in a forwarded message, which names no author",
        {
          type: MessageType.Default,
          content: "",
          author: { id: "bot" },
          message_reference: { type: MessageReferenceType.Forward },
          message_snapshots: [{ message: withoutAuthor }],
        },
        "転送されたメッセージ\n||推論||\n回答",
      ],
    ])("is %s", async (_name, target, text) => {
      setSystemTime(NOW);
      const f = fixture(target);
      await f.run();
      expect(f.generate.mock.calls[0]?.[1]?.text).toBe(text);
    });

    test("is left out of the bot's own reply that the target answers", async () => {
      setSystemTime(NOW);
      const f = fixture();
      f.get.mockImplementation(async (route) =>
        route.endsWith("/target")
          ? { type: MessageType.Reply, content: "質問", message_reference: { message_id: "1" } }
          : replyOf("bot"),
      );
      await f.run();
      expect(f.generate.mock.calls[0]?.[1]?.text).toBe("対象メッセージ\n質問\n\n返信先\n回答");
    });
  });

  describe("what a reply of the bot shows closed", () => {
    const collapsible = (id: number, label: string, content: string, description?: string) => ({
      type: ComponentType.Collapsible,
      id,
      items: [
        {
          label,
          ...(description && { description }),
          components: [{ type: ComponentType.TextDisplay, content }],
        },
      ],
    });
    const links = collapsible(
      SEARCH_LINKS_COMPONENT_ID,
      "検索結果 1 件",
      "- [a](<https://a.test/>)",
    );
    const shell = collapsible(SHELL_RUN_COMPONENT_ID, "コード実行 1: 成功", "出力", "省略あり");
    const reasoning = collapsible(REASONING_COMPONENT_ID, "推論", "secret");
    const container = (...components: object[]) => ({
      components: [{ type: ComponentType.Container, components }],
    });
    const own = { type: MessageType.Default, content: "", author: { id: "bot", bot: true } };

    test.each([
      [
        "the search links",
        { ...own, ...container({ type: ComponentType.TextDisplay, content: "回答" }, links) },
        "対象メッセージ\n回答\n検索結果 1 件\n- [a](<https://a.test/>)",
      ],
      [
        "a code execution",
        { ...own, ...container(shell) },
        "対象メッセージ\nコード実行 1: 成功\n省略あり\n出力",
      ],
      [
        "both when forwarded, still without the reasoning",
        {
          type: MessageType.Default,
          content: "",
          author: { id: "user" },
          message_reference: { type: MessageReferenceType.Forward },
          message_snapshots: [{ message: { content: "", ...container(reasoning, links, shell) } }],
        },
        "転送されたメッセージ\n検索結果 1 件\n- [a](<https://a.test/>)\nコード実行 1: 成功\n省略あり\n出力",
      ],
    ])("reaches the model: %s", async (_name, target, text) => {
      setSystemTime(NOW);
      const f = fixture(target);
      await f.run();
      expect(f.generate.mock.calls[0]?.[1]?.text).toBe(text);
    });
  });

  test("explains the bot's visible answer alongside its reasoning.md file", async () => {
    setSystemTime(NOW);
    const f = fixture({
      content: "",
      author: { id: "bot", bot: true },
      flags: MessageFlags.IsComponentsV2,
      components: [
        {
          type: ComponentType.Container,
          components: [
            {
              type: ComponentType.Collapsible,
              id: REASONING_COMPONENT_ID,
              items: [
                {
                  label: "推論",
                  components: [
                    { type: ComponentType.TextDisplay, content: "secret" },
                    {
                      type: ComponentType.File,
                      name: "reasoning.md",
                      size: 100,
                      file: {
                        attachment_id: "reasoning",
                        url: "https://cdn.discordapp.com/attachments/channel/id/reasoning.md",
                        content_type: "text/markdown",
                      },
                    },
                  ],
                },
              ],
            },
            { type: ComponentType.TextDisplay, content: "Bot の回答本文" },
          ],
        },
      ],
    });

    await f.run();

    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.generate.mock.calls[0][1]).toMatchObject({
      text: "対象メッセージ\nBot の回答本文",
      parts: [],
    });
    expect(f.visible.get("@original")).toContain(PARTIAL);
  });

  describe("a video", () => {
    const clip = {
      id: "video",
      filename: "clip.mp4",
      url: "https://cdn.discordapp.com/attachments/1/clip.mp4",
      content_type: "video/mp4",
      size: 1,
    };
    const useDownload = () => {
      setSystemTime(NOW);
      globalThis.fetch = mock(
        async () => new Response(new Uint8Array([1]), { headers: { "content-type": "video/mp4" } }),
      ) as unknown as typeof fetch;
    };

    test("is passed to the model, from an attachment or a media gallery", async () => {
      useDownload();
      const f = fixture({
        content: "",
        attachments: [clip],
        components: [
          {
            type: ComponentType.MediaGallery,
            items: [
              { media: { attachment_id: "gallery", url: clip.url, content_type: "video/mp4" } },
            ],
          },
        ],
      });
      await f.run();
      const part = { type: "video_url", video_url: { url: "data:video/mp4;base64,AQ==" } };
      expect(f.generate.mock.calls[0]?.[1]?.parts).toEqual([part, part] as never);
      expect(f.isMultimodalCapable.mock.calls as unknown[]).toEqual([
        ["test-model:fixture", "video"],
      ]);
    });

    test("ends the explanation when the model takes no video", async () => {
      useDownload();
      const f = fixture({ content: "本文", attachments: [clip] });
      f.isMultimodalCapable.mockResolvedValueOnce(false);
      await f.run();
      expect(f.visible.get("@original")).toContain("動画入力に対応していません");
      expect(f.generate).not.toHaveBeenCalled();
    });
  });

  test("continues with text and images when unsupported video, text, or untyped files are attached", async () => {
    setSystemTime(NOW);
    const f = fixture({
      content: "対象メッセージの本文",
      attachments: [
        {
          id: "video",
          filename: "video.avi",
          url: "https://cdn.discordapp.com/video.avi",
          content_type: "video/x-msvideo",
        },
        {
          id: "text",
          filename: "notes.txt",
          url: "https://cdn.discordapp.com/notes.txt",
          content_type: "text/plain",
        },
        { id: "untyped", filename: "untyped", url: "https://cdn.discordapp.com/untyped" },
        { id: "image", filename: "image.png", url: IMAGE, content_type: "image/png", size: 4 },
      ],
      components: [
        {
          type: ComponentType.MediaGallery,
          items: [
            {
              media: {
                attachment_id: "gallery-video",
                url: "https://cdn.discordapp.com/gallery.avi",
                content_type: "video/x-msvideo",
              },
            },
            {
              media: {
                attachment_id: "gallery-untyped",
                url: "https://cdn.discordapp.com/gallery",
              },
            },
          ],
        },
      ],
    });

    await f.run();

    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.generate.mock.calls[0][1]).toMatchObject({
      text: "対象メッセージ\n対象メッセージの本文",
      parts: [{ type: "image_url", image_url: { url: IMAGE } }],
    });
    expect(f.visible.get("@original")).toContain(PARTIAL);
  });

  describe("a voice message", () => {
    const voice = {
      type: MessageType.Default,
      content: "",
      attachments: [
        {
          id: "voice",
          filename: "voice-message.ogg",
          url: "https://cdn.discordapp.com/attachments/1/voice-message.ogg",
          content_type: "audio/ogg",
          size: 3,
          duration_secs: 12.4,
          waveform: "AAAA",
        },
      ],
    };
    function withTranscriber(
      transcribe: ITranscriptionClient["transcribe"],
      settings: Partial<GuildSettings> = { transcriptionEnabled: true },
    ) {
      setSystemTime(NOW);
      globalThis.fetch = mock(
        async () => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/ogg" } }),
      ) as unknown as typeof fetch;
      const f = fixture(voice, settings);
      const spy = mock(transcribe);
      f.apiKeyService.clientFor = mock(() => ({ transcribe: spy }) as never);
      return { ...f, transcribe: spy };
    }

    test("is explained from its transcript, with the cost going to the reply", async () => {
      const f = withTranscriber(async () => ({ text: "用語の質問", seconds: 12, cost: 0.001 }));
      await f.run();
      const input = f.generate.mock.calls[0]?.[1];
      expect(input?.text).toBe("[音声メッセージ 13 秒の文字起こし]\n用語の質問");
      expect(input?.transcription?.usage).toEqual({ seconds: 12, cost: 0.001 });
    });

    test("is left out where transcription is off", async () => {
      const f = withTranscriber(async () => ({ text: "x" }), {});
      await f.run();
      expect(f.transcribe).not.toHaveBeenCalled();
      expect(f.visible.get("@original")).toContain("解説できる内容がありません");
    });

    test("ends the explanation when it cannot be transcribed", async () => {
      const f = withTranscriber(async () => {
        throw new Error("lost");
      });
      await f.run();
      expect(f.generate).not.toHaveBeenCalled();
      expect(f.visible.get("@original")).toContain("添付ファイルエラー");
    });

    test("stops being transcribed at the deadline, which is what stays shown", async () => {
      const expire = useDeadline();
      const started = deferred<AbortSignal | undefined>();
      const f = withTranscriber(
        (_request, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason));
            started.resolve(signal);
          }),
      );
      const running = f.run();
      const signal = await started.promise;
      expire();
      expect(signal?.aborted).toBe(true);
      await running;
      expect(f.generate).not.toHaveBeenCalled();
      expect(f.visible.get("@original")).toContain("解説が制限時間に達しました。");
    });
  });

  test("a shutdown stops the transcription and shows the restart, not a failure", async () => {
    setSystemTime(NOW);
    globalThis.fetch = mock(
      async () => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/ogg" } }),
    ) as unknown as typeof fetch;
    const recording = (id: string) => ({
      id,
      filename: `${id}.ogg`,
      url: `https://cdn.discordapp.com/attachments/1/${id}.ogg`,
      content_type: "audio/ogg",
      size: 1,
    });
    const f = fixture(
      { type: MessageType.Default, content: "", attachments: [recording("a"), recording("b")] },
      { transcriptionEnabled: true },
    );
    f.chatService.cancelAll.mockImplementation(() => f.closing.abort());
    let upload: AbortSignal | undefined;
    const transcribe = mock<ITranscriptionClient["transcribe"]>(async (_request, signal) => {
      f.chatService.cancelAll();
      upload = signal;
      return { text: "heard" };
    });
    f.apiKeyService.clientFor = mock(() => ({ transcribe }) as never);
    f.generate.mockImplementation(async () => ({
      status: "cancelled",
      history: [],
      generations: [],
    }));
    await f.run();
    expect(upload?.aborted).toBe(true);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(f.visible.get("@original")).toContain("Stopped by restart");
    expect(f.visible.get("@original")).not.toContain("添付ファイルエラー");
  });

  test.each([
    [MAX_PDF_BYTES + 1, "PDF と動画のサイズ上限"],
    [100, "ファイルの取得に失敗しました"],
  ])("reports a PDF processing failure for a %i byte file", async (size, reason) => {
    setSystemTime(NOW);
    const download = mock(async () => new Response(null, { status: 404 }));
    globalThis.fetch = download as unknown as typeof fetch;
    const f = fixture({
      content: "説明する本文",
      attachments: [
        { id: "pdf", filename: "test.pdf", url: PDF, content_type: "application/pdf", size },
      ],
    });

    await f.run();

    expect(f.visible.get("@original")).toContain("添付ファイルエラー");
    expect(f.visible.get("@original")).toContain(reason);
    expect(f.generate).not.toHaveBeenCalled();
  });

  test("rejects channels outside the allowlist and reports an unavailable payer", async () => {
    setSystemTime(NOW);
    const blocked = fixture(undefined, { allowedChannels: ["different"] });
    await blocked.run();
    expect(blocked.visible.get("@original")).toContain("このチャンネルでは解説を利用できません");
    expect(blocked.get).not.toHaveBeenCalled();
    expect(blocked.generate).not.toHaveBeenCalled();

    const noKey = fixture();
    spyOn(noKey.apiKeyService, "resolveForMention").mockReturnValue(null);
    await noKey.run();
    expect(noKey.visible.get("@original")).toContain("/account");
    expect(noKey.generate).not.toHaveBeenCalled();
  });

  test("uses the allowed parent of a thread missing from the interaction cache", async () => {
    setSystemTime(NOW);
    const f = fixture(undefined, { allowedChannels: ["parent"] });
    Object.defineProperty(f.interaction, "channel", { value: null });
    f.fetchChannel.mockResolvedValueOnce({ isThread: () => true, parentId: "parent" });

    await f.run();

    expect(f.fetchChannel).toHaveBeenCalledWith("channel");
    expect(f.get).toHaveBeenCalledWith(SOURCE_ROUTE);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.visible.get("@original")).toContain(PARTIAL);
  });

  test.each(["user", "guild"] as const)(
    "resolves explanation settings using the %s payer and cached thread parent",
    async (source) => {
      setSystemTime(NOW);
      const f = fixture();
      Object.assign(f.channel, { isThread: () => true, parentId: "thread-parent" });
      spyOn(f.apiKeyService, "resolveForMention").mockReturnValue({ key: "fixture", source });
      const resolve = spyOn(f.settingsService, "resolveSettings");

      await f.run();

      expect(resolve).toHaveBeenCalledWith(
        expect.anything(),
        {
          channelId: "channel",
          parentChannelId: "thread-parent",
          userId: "person",
          keySource: source,
        },
        expect.anything(),
      );
      expect(f.fetchChannel).not.toHaveBeenCalled();
      expect(f.generate).toHaveBeenCalledTimes(1);
    },
  );

  test("fetches an uncached thread even when the channel needs no parent for authorization", async () => {
    setSystemTime(NOW);
    const f = fixture();
    Object.defineProperty(f.interaction, "channel", { value: null });
    f.fetchChannel.mockResolvedValueOnce({ isThread: () => true, parentId: "fetched-parent" });
    const resolve = spyOn(f.settingsService, "resolveSettings");

    await f.run();

    expect(f.fetchChannel).toHaveBeenCalledWith("channel");
    expect(resolve).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ parentChannelId: "fetched-parent" }),
      expect.anything(),
    );
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  test("continues without a parent when fetching the uncached channel fails", async () => {
    setSystemTime(NOW);
    const f = fixture();
    Object.defineProperty(f.interaction, "channel", { value: null });
    f.fetchChannel.mockRejectedValueOnce(new Error("channel unavailable"));
    const resolve = spyOn(f.settingsService, "resolveSettings");

    await f.run();

    expect(f.fetchChannel).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ parentChannelId: undefined }),
      expect.anything(),
    );
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  test("replaces a placeholder with the error page if generation produced no text", async () => {
    setSystemTime(NOW);
    const f = fixture();
    f.generate.mockResolvedValueOnce({
      status: "error",
      error: new AppError("provider error", "モデルに接続できませんでした"),
      history: [],
      generations: [],
    });

    await f.run();

    expect(f.editReply).toHaveBeenCalledTimes(2);
    expect(f.visible.get("@original")).toContain("モデルに接続できませんでした");
    expect(f.visible.get("@original")).not.toContain("stop_response_request");
    expect(f.followUp).not.toHaveBeenCalled();
    expect(f.deleteMessage).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    "shows LLM usage only when the server setting is enabled (%s)",
    async (showLlmDetails) => {
      setSystemTime(NOW);
      const f = fixture(undefined, { showLlmDetails });
      f.generate.mockImplementationOnce(async (_guild, _input, _id, updater) => {
        await updater.stageContent(PARTIAL);
        return {
          ...finalResult(),
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        };
      });

      await f.run();

      expect(f.visible.get("@original")?.includes("Tokens: 10+5=15")).toBe(showLlmDetails);
    },
  );

  test("preserves multiple partial pages and sends an ephemeral V2 error after them", async () => {
    setSystemTime(NOW);
    const f = fixture();
    f.generate.mockImplementationOnce(async (_guild, _input, _id, updater) => {
      setSystemTime(NOW + 2_100);
      await updater.stageContent(LONG_TEXT);
      return {
        status: "error",
        error: new AppError("provider error", "モデルに接続できませんでした"),
        history: [],
        generations: [],
      };
    });

    await f.run();

    const followups = Array.from(f.visible.values()).slice(1);
    expect(followups.length).toBeGreaterThan(1);
    expect(followups.at(-1)).toContain("モデルに接続できませんでした");
    expect(f.visible.get("page-1")).toContain("用語の解説");
    expect(Array.from(f.visible.values()).join("\n")).not.toContain("stop_response_request");
    expect(f.followUp.mock.calls.at(-1)?.[0].flags).toEqual([
      MessageFlags.Ephemeral,
      MessageFlags.IsComponentsV2,
    ]);
    expect(f.writeFollowup.mock.calls[0][0]).toBe("page-1");
    expect(f.channelSend).not.toHaveBeenCalled();
  });

  test("handles an expired token during error reporting without trying a public response", async () => {
    setSystemTime(NOW);
    const f = fixture();
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    f.get.mockRejectedValueOnce(new Error("reading the source failed"));
    f.editReply.mockRejectedValueOnce(discordError(10015, "Unknown Webhook", 404));

    await expect(f.run()).resolves.toBeUndefined();

    expect(warning.mock.calls[0][0]).toContain("Failed to show the explanation error");
    expect(warning.mock.calls[0][0]).not.toContain("test-interaction-token");
    expect(f.editReply).toHaveBeenCalledTimes(1);
    expect(f.followUp).not.toHaveBeenCalled();
    expect(f.channelSend).not.toHaveBeenCalled();
  });

  test("cancellation after streaming rewrites the correct followups and removes their buttons", async () => {
    setSystemTime(NOW);
    const f = fixture();
    f.generate.mockImplementationOnce(async (_guild, _input, _id, updater) => {
      setSystemTime(NOW + 2_100);
      await updater.stageContent(LONG_TEXT);
      return { status: "cancelled", history: [], generations: [] };
    });

    await f.run();

    expect(f.followUp).toHaveBeenCalled();
    const lastStreamed = f.followUp.mock.calls.at(-1)?.[0];
    expect(lastStreamed?.flags).toEqual([MessageFlags.Ephemeral, MessageFlags.IsComponentsV2]);
    expect(JSON.stringify(lastStreamed)).toContain("stop_response_request");
    expect(f.writeFollowup.mock.calls[0][0]).toBe("page-1");
    const remaining = Array.from(f.visible.values()).join("\n");
    expect(remaining).toContain("Stopped");
    expect(remaining).not.toContain("stop_response_request");
    expect(f.channelSend).not.toHaveBeenCalled();
  });
});

describe("対象より前の会話", () => {
  const TARGET_TIME = NOW - 3 * 24 * 60 * 60_000;
  const TARGET = {
    ...rawMessage("500", "それは無理そう", TARGET_TIME),
    type: MessageType.Reply,
    message_reference: { type: MessageReferenceType.Default, message_id: "quoted" },
  };
  const TEXT = "対象メッセージ\nそれは無理そう\n\n返信先\n返信先の本文";
  const WITHOUT_BACKGROUND = { text: TEXT, parts: [], systemPrompt: EXPLAIN_SYSTEM_PROMPT };

  function rawMessage(id: string, content: string, time: number, bot = false) {
    return {
      id,
      channel_id: "channel",
      type: MessageType.Default,
      content,
      timestamp: new Date(time).toISOString(),
      author: { id: `user-${id}`, username: `name-${id}`, bot },
      attachments: [] as object[],
      components: [],
      embeds: [],
    };
  }

  const LISTED = [
    rawMessage("100", "古すぎる発言", TARGET_TIME - 31 * 60_000),
    rawMessage("200", "別の Bot の発言", TARGET_TIME - 3 * 60_000, true),
    {
      ...rawMessage("300", "k8s の HPA を\n入れたい", TARGET_TIME - 2 * 60_000),
      attachments: [
        { id: "1", filename: "graph.png", url: IMAGE, content_type: "image/png", size: 4 },
      ],
    },
  ];

  function conversationFixture(listed: object[] = LISTED, historyEnabled = true) {
    const list = mock(async (_route: string, _options?: object): Promise<unknown> => listed);
    const records = {
      findByTrigger: () => null,
      findByPage: () => null,
      listPages: () => [],
    } as unknown as ConstructorParameters<typeof ConversationWindowService>[1];
    const window = new ConversationWindowService(
      new DiscordMessageReader({ get: list }),
      records,
      () => NOW,
    );
    const build = spyOn(window, "build");
    const f = fixture(TARGET, { historyEnabled }, { window });
    f.get.mockImplementation(async (route) =>
      route === REPLY_ROUTE ? { content: "返信先の本文" } : TARGET,
    );
    return { ...f, list, build };
  }

  test("is sent as background, apart from the target and the message it replies to", async () => {
    setSystemTime(NOW);
    const f = conversationFixture();

    await f.run();

    expect(f.generate.mock.calls[0][1]).toEqual({
      text: TEXT,
      parts: [],
      systemPrompt: EXPLAIN_SYSTEM_PROMPT,
      background: {
        text: '対象メッセージより前の会話\n{"author":"name-300 (@name-300)","text":"k8s の HPA を\\n入れたい","attachments":["graph.png"]}',
        instruction: EXPLAIN_BACKGROUND_PROMPT,
      },
    });
    expect(f.list.mock.calls.map(([route]) => route)).toEqual([Routes.channelMessages("channel")]);
    expect(f.list.mock.calls[0][1]).toMatchObject({ query: { before: "500", limit: 100 } });
    expect(f.visible.get("@original")).toContain(PARTIAL);
  });

  test("is not read when the server turned the conversation history off", async () => {
    setSystemTime(NOW);
    const f = conversationFixture(LISTED, false);

    await f.run();

    expect(f.build).not.toHaveBeenCalled();
    expect(f.generate.mock.calls[0][1]).toEqual(WITHOUT_BACKGROUND);
  });

  test.each(["person", "bot"])("is not read when %s lacks the history permission", async (id) => {
    setSystemTime(NOW);
    const f = conversationFixture();
    f.permissions[id] = PermissionFlagsBits.ViewChannel;

    await f.run();

    expect(f.list).not.toHaveBeenCalled();
    expect(f.generate.mock.calls[0][1]).toEqual(WITHOUT_BACKGROUND);
    expect(f.visible.get("@original")).toContain(PARTIAL);
  });

  test.each(["nothing before it", "a failed list", "a throwing build"])(
    "leaves the explanation to the target's own materials with %s",
    async (cause) => {
      setSystemTime(NOW);
      spyOn(console, "warn").mockImplementation(() => {});
      const f = conversationFixture(cause === "nothing before it" ? [] : LISTED);
      if (cause === "a failed list") f.list.mockRejectedValueOnce(new Error("ECONNRESET"));
      if (cause === "a throwing build") f.build.mockRejectedValueOnce(new Error("unexpected"));

      await f.run();

      expect(f.build).toHaveBeenCalledTimes(1);
      expect(f.generate.mock.calls[0][1]).toEqual(WITHOUT_BACKGROUND);
      expect(f.visible.get("@original")).toContain(PARTIAL);
    },
  );

  test.each([true, false])(
    "checks the permissions of a channel missing from the interaction cache (allowed: %p)",
    async (allowed) => {
      setSystemTime(NOW);
      const f = conversationFixture();
      if (!allowed) f.permissions.person = PermissionFlagsBits.ViewChannel;
      Object.defineProperty(f.interaction, "channel", { value: null });
      f.fetchChannel.mockResolvedValueOnce(f.channel);

      await f.run();

      expect(f.fetchChannel).toHaveBeenCalledWith("channel");
      expect(f.list).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(f.generate.mock.calls[0][1].background !== undefined).toBe(allowed);
    },
  );

  test("reaches the explanation through the interaction handler", async () => {
    setSystemTime(NOW);
    const f = conversationFixture();

    await f.dispatch(createInFlightTracker());

    expect(f.generate.mock.calls[0][1].background?.text).toContain("HPA");
  });
});

test("a new explanation during shutdown receives an ephemeral restart notice", async () => {
  setSystemTime(NOW);
  const f = fixture();
  f.chatService.cancelAll();

  await f.dispatch(createInFlightTracker());

  expect(f.reply).toHaveBeenCalledTimes(1);
  const [payload] = f.reply.mock.calls[0];
  expect(payload.flags).toBe(MessageFlags.Ephemeral | MessageFlags.IsComponentsV2);
  expect(JSON.stringify(payload)).toContain("再起動中");
  expect(f.deferReply).not.toHaveBeenCalled();
  expect(f.get).not.toHaveBeenCalled();
  expect(f.generate).not.toHaveBeenCalled();
});

test("shutdown drains the tracked explanation after the restart-stopped edit completes", async () => {
  setSystemTime(NOW);
  const f = fixture();
  const generation = deferred<Generation>();
  f.generate.mockReturnValueOnce(generation.promise);
  const restartWrite = deferred<void>();
  f.editReply
    .mockImplementationOnce(async (payload) => {
      f.visible.set("@original", JSON.stringify(payload));
    })
    .mockImplementationOnce(async (payload) => {
      await restartWrite.promise;
      f.visible.set("@original", JSON.stringify(payload));
    });
  f.chatService.cancelAll.mockImplementation(() => {
    generation.resolve({ status: "cancelled", history: [], generations: [] });
  });
  const tracker = createInFlightTracker();
  const track = spyOn(tracker, "track");
  const interaction = f.dispatch(tracker);
  await flush();
  expect(f.generate).toHaveBeenCalledTimes(1);

  f.chatService.cancelAll();
  let drained = false;
  const draining = tracker.drain(1_000).then((count) => {
    drained = true;
    return count;
  });
  try {
    await flush();
    expect(track).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.editReply.mock.calls[1])).toContain("Stopped by restart");
    expect(drained).toBe(false);
    expect(f.visible.get("@original")).toContain("stop_response_request");
  } finally {
    restartWrite.resolve();
    await interaction;
    await draining;
  }
  expect(await draining).toBe(0);
  expect(f.visible.get("@original")).toContain("Stopped by restart");
  expect(f.visible.get("@original")).not.toContain("stop_response_request");
});

describe("解説の締め切り", () => {
  test("settles while model information is pending and never starts generation after it arrives", async () => {
    setSystemTime(NOW);
    const expire = useDeadline();
    const f = fixture();
    const model = deferred<string>();
    f.getModelName.mockReturnValueOnce(model.promise);
    const running = f.run();
    await flush();
    expect(f.getModelName).toHaveBeenCalled();

    expire();
    await running;
    await flush();
    expect(f.visible.get("@original")).toContain(STOP_TEXT);
    expect(f.visible.get("@original")).toContain("Stopped (time limit)");

    model.resolve("Fixture");
    await flush();
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.editReply).toHaveBeenCalledTimes(1);
    expect(f.chatService.cancelRequest).toHaveBeenCalledTimes(1);
  });

  test("waits in the display queue behind an in-flight original edit", async () => {
    setSystemTime(NOW);
    const expire = useDeadline();
    const f = fixture();
    const edit = deferred<void>();
    f.editReply.mockImplementationOnce(async (payload) => {
      await edit.promise;
      f.visible.set("@original", JSON.stringify(payload));
    });
    const running = f.run();
    await flush();
    expect(f.editReply).toHaveBeenCalledTimes(1);

    expire();
    await running;
    expect(f.editReply).toHaveBeenCalledTimes(1);
    edit.resolve();
    await flush();

    expect(f.editReply).toHaveBeenCalledTimes(2);
    expect(f.visible.get("@original")).toContain(STOP_TEXT);
    expect(f.visible.get("@original")).not.toContain("stop_response_request");
    expect(f.generate).not.toHaveBeenCalled();
  });

  test("cancels active generation by interaction ID and ignores its late error", async () => {
    setSystemTime(NOW);
    const expire = useDeadline();
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    const f = fixture();
    const generation = deferred<Generation>();
    f.generate.mockReturnValueOnce(generation.promise);
    const running = f.run();
    await flush();
    expect(f.generate).toHaveBeenCalled();

    expire();
    await running;
    generation.resolve({
      status: "error",
      history: [],
      generations: [],
      error: new Error("late error"),
    });
    await flush();

    expect(f.chatService.cancelRequest).toHaveBeenCalledWith("request");
    expect(f.visible.get("@original")).toContain(STOP_TEXT);
    expect(f.editReply).toHaveBeenCalledTimes(2);
    expect(f.followUp).not.toHaveBeenCalled();
    expect(errorLog.mock.calls[0][0]).toContain("late error");
  });

  test.each(["streaming", "final"])(
    "discards an in-flight %s followup even when deletion stalls",
    async (phase) => {
      setSystemTime(NOW);
      const expire = useDeadline();
      const f = fixture();
      const followup = deferred<{ id: string }>();
      const deletion = deferred<void>();
      f.followUp.mockImplementationOnce(async (payload) => {
        const page = await followup.promise;
        f.visible.set(page.id, JSON.stringify(payload));
        return page;
      });
      f.deleteMessage.mockImplementationOnce(async (page) => {
        await deletion.promise;
        f.visible.delete(page);
      });
      f.generate.mockImplementationOnce(async (_guild, _input, _id, updater) => {
        if (phase === "streaming") setSystemTime(NOW + 2_100);
        await updater.stageContent(LONG_TEXT);
        return finalResult(LONG_TEXT);
      });
      const running = f.run();
      await flush();
      expect(f.followUp).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(f.followUp.mock.calls[0])).toContain("用語の解説");
      expect(JSON.stringify(f.followUp.mock.calls[0]).includes("stop_response_request")).toBe(
        phase === "streaming",
      );

      expire();
      await running;
      expect(f.visible.get("@original")).not.toContain(STOP_TEXT);
      followup.resolve({ id: "late-page" });
      await flush();

      expect(f.deleteMessage).toHaveBeenCalledWith("late-page");
      expect(f.visible.get("@original")).toContain(STOP_TEXT);
      expect(f.followUp).toHaveBeenCalledTimes(1);
      expect(f.writeFollowup).not.toHaveBeenCalled();
      deletion.resolve();
      await flush();
      expect(Array.from(f.visible.keys())).toEqual(["@original"]);
    },
  );

  test("expires on the last visible page without waiting for a deletion that started earlier", async () => {
    setSystemTime(NOW);
    const f = fixture();
    const destination = new InteractionReplyDestination(f.interaction);
    const page = buildErrorContainer("表示中");
    await destination.edit("@original", page);
    await destination.send(page);
    await destination.send(page);
    const removal = deferred<void>();
    f.deleteMessage.mockImplementationOnce(async (id) => {
      await removal.promise;
      f.visible.delete(id);
    });

    await destination.delete("page-2");
    await flush();
    expect(f.deleteMessage).toHaveBeenCalledWith("page-2");
    const cancel = mock();
    destination.expire(cancel, () => buildErrorContainer(STOP_TEXT));
    destination.expire(cancel, () => buildErrorContainer("二重の期限表示"));
    await destination.edit("page-2", buildErrorContainer("閉じた後の表示"));
    await flush();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(f.writeFollowup.mock.calls.map(([pageId]) => pageId)).toEqual(["page-1"]);
    expect(f.visible.get("page-1")).toContain(STOP_TEXT);
    expect(f.visible.get("page-2")).toContain("表示中");
    removal.resolve();
    await flush();
    expect(f.visible.has("page-2")).toBe(false);
  });

  test("removes adjacent excess pages and continues both queues after rejected requests", async () => {
    setSystemTime(NOW);
    const f = fixture();
    const destination = new InteractionReplyDestination(f.interaction);
    const page = buildErrorContainer("余分なページ");
    await destination.edit("@original", page);
    f.followUp.mockRejectedValueOnce(new Error("send failed"));
    await expect(destination.send(page)).rejects.toThrow("send failed");
    await destination.send(page);
    await destination.send(page);
    await destination.send(page);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const beforeDeadline = new Error("delete failed before deadline");
    const afterDeadline = new Error("delete failed after deadline");
    const finishSecondDeletion = deferred<void>();
    f.deleteMessage.mockRejectedValueOnce(beforeDeadline);
    f.deleteMessage.mockImplementationOnce(async () => {
      await finishSecondDeletion.promise;
      throw afterDeadline;
    });

    await updateFinalMessages(destination, "最終ページ", "model", 0, { showDetails: false });
    await flush();
    expect(warn).toHaveBeenCalledWith("Failed to delete an explanation page", {
      error: beforeDeadline,
      messageId: "page-1",
    });
    expect(f.writeFollowup).not.toHaveBeenCalled();
    expect(f.visible.get("page-1")).toContain("余分なページ");
    expect(f.deleteMessage.mock.calls).toEqual([["page-1"], ["page-2"]]);

    destination.expire(
      () => {},
      () => buildErrorContainer(STOP_TEXT),
    );
    await flush();
    expect(f.visible.get("@original")).toContain(STOP_TEXT);
    finishSecondDeletion.resolve();
    await flush();

    expect(f.deleteMessage.mock.calls).toEqual([["page-1"], ["page-2"], ["page-3"]]);
    expect(warn).toHaveBeenCalledWith("Failed to delete an explanation page", {
      error: afterDeadline,
      messageId: "page-2",
    });
    expect(f.visible.has("page-3")).toBe(false);
    expect(f.visible.get("page-1")).toContain("余分なページ");
    expect(f.visible.get("page-2")).toContain("余分なページ");
    expect(f.visible.get("@original")).toContain(STOP_TEXT);
    expect(f.writeFollowup).not.toHaveBeenCalled();
    expect(destination.messages).toEqual(["@original"]);
  });
});

test("neutralizes the deferred original without deleting it through the webhook", async () => {
  setSystemTime(NOW);
  const f = fixture();
  const destination = new InteractionReplyDestination(f.interaction);
  await destination.edit("@original", buildErrorContainer("元応答"));

  await destination.delete("@original");

  expect(f.visible.get("@original")).toContain("この解説は終了しました");
  expect(destination.messages).toEqual(["@original"]);
  expect(f.deleteMessage).not.toHaveBeenCalled();
});
