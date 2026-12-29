import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  type Attachment,
  ChannelType,
  Collection,
  ComponentType,
  MessageFlags,
  MessageType,
  StickerFormatType,
} from "discord.js";
import {
  createMessageCreateHandler,
  toRawDiscordMessage,
} from "../../../../src/bot/events/messageCreate";
import type {
  IReplyRecordRepository,
  ReplyGeneration,
} from "../../../../src/db/repositories/replyRecord";
import { ApiKeyUnreadableError, AppError, RateLimitError } from "../../../../src/errors";
import type { ILLMClient } from "../../../../src/llm/openrouter";
import type { IToolLoopUpdater, ToolLoopOutcome } from "../../../../src/llm/toolLoop";
import type {
  ChatRequestContext,
  ChatUserInput,
  IChatService,
} from "../../../../src/services/chatService";
import {
  type BuildConversationWindowInput,
  type ConversationWindowContext,
  ConversationWindowService,
} from "../../../../src/services/conversationWindow";
import type { IDiscordMessageReader } from "../../../../src/services/discordMessageReader";
import { type IModelService, ModelService } from "../../../../src/services/modelService";
import { ReplyGateService } from "../../../../src/services/replyGateService";
import type { IReplyRecordService } from "../../../../src/services/replyRecordService";
import type { ISettingsService } from "../../../../src/services/settingsService";
import {
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  REASONING_COMPONENT_ID,
  SEARCH_LINKS_COMPONENT_ID,
} from "../../../../src/utils/chatContainerBuilder";
import type { RawDiscordMessage } from "../../../../src/utils/discordMessageNormalizer";
import { createMockApiKeyService, createMockSettingsService } from "../../../helpers/mockFactories";

interface MockBotMessage {
  id: string;
  edit: ReturnType<typeof mock>;
  delete: ReturnType<typeof mock>;
}

interface IAttachmentConversationFixture {
  context: ConversationWindowContext;
  members: ReturnType<typeof mock<(options: { user: string }) => Promise<{ id?: string }>>>;
  channels: ReturnType<typeof mock<(id: string) => Promise<unknown>>>;
  reader: IDiscordMessageReader;
  requester: { id: string };
  deny: () => void;
}

interface ContainerComponentJSON {
  id?: number;
  type: number;
  content?: string;
  divider?: boolean;
  file?: { url?: string };
  components?: ContainerComponentJSON[];
  items?: CollapsibleItemJSON[];
}

interface CollapsibleItemJSON {
  label: string;
  description?: string;
  components: ContainerComponentJSON[];
}

interface ContainerJSON {
  type: number;
  accent_color?: number;
  components: ContainerComponentJSON[];
}

interface ComponentsV2CallArg {
  components: Array<{ toJSON: () => ContainerJSON }>;
  flags: number;
  allowedMentions: { parse: readonly string[]; repliedUser?: boolean };
  files?: readonly unknown[];
}

/** mock関数の最後の呼び出しの第1引数（Components V2 payload）を取得する */
function lastCallArg(fn: ReturnType<typeof mock>): ComponentsV2CallArg {
  const calls = fn.mock.calls;
  return calls[calls.length - 1]?.[0] as ComponentsV2CallArg;
}

/** Components V2 payload の第1引数（Container）をJSONにシリアライズする */
function toContainerJSON(payload: ComponentsV2CallArg): ContainerJSON {
  return payload.components[0].toJSON();
}

/** Container 内の全 TextDisplay（Section内の子も含む）のcontentを抽出する */
function extractTextContents(container: ContainerJSON): string[] {
  const out: string[] = [];
  for (const component of container.components) {
    if (component.type === 10 && component.content) {
      out.push(component.content);
    }
    if (component.type === 9 && component.components) {
      for (const child of component.components) {
        if (child.type === 10 && child.content) {
          out.push(child.content);
        }
      }
    }
  }
  return out;
}

/** 推論の Collapsible の、ただ 1 つの項目 */
function reasoningItemOf(container: ContainerJSON | undefined): CollapsibleItemJSON | undefined {
  return container?.components.find((c) => c.id === REASONING_COMPONENT_ID)?.items?.[0];
}

/** 検索結果のリンクの Collapsible の、ただ 1 つの項目 */
function searchLinksItemOf(container: ContainerJSON): CollapsibleItemJSON | undefined {
  return container.components.find((c) => c.id === SEARCH_LINKS_COMPONENT_ID)?.items?.[0];
}

/** Container が Section（type 9、停止ボタン用）を含むか */
function hasSection(container: ContainerJSON): boolean {
  return container.components.some((c) => c.type === 9);
}

/**
 * Components V2 payload から本文（badge/footerを除いた最後のTextDisplay）を取り出す。
 * buildFinalContainer 系（badge + 本文 [+ footer]）の構造を前提とする。
 */
function bodyOf(payload: ComponentsV2CallArg): string {
  const contents = extractTextContents(toContainerJSON(payload));
  return contents.at(-1) ?? "";
}

interface MockMessage {
  id: string;
  type: MessageType;
  author: { bot: boolean; id: string; username?: string; globalName?: string | null };
  guild: {
    id: string;
    members?: { me: { displayName: string; roles?: { cache: Set<string> } } | null };
    emojis?: { fetch: ReturnType<typeof mock> };
  } | null;
  client: { user: { id: string; username?: string } | null };
  mentions: { has: ReturnType<typeof mock>; repliedUser?: { id: string } };
  content: string;
  attachments: Collection<string, Attachment>;
  channelId: string;
  channel: {
    id: string;
    type: ChannelType;
    send: ReturnType<typeof mock>;
    isThread: () => boolean;
    messages?: { fetch: ReturnType<typeof mock> };
  };
  reply: ReturnType<typeof mock>;
  poll?: unknown;
  stickers?: Collection<string, { id: string; name: string; format: StickerFormatType }>;
  embeds?: Array<{ toJSON: () => NonNullable<RawDiscordMessage["embeds"]>[number] }>;
}

type AttachmentFixture = {
  id: string;
  name: string;
  url: string;
  contentType: string | null;
  size?: number;
};

function makeAttachments(fixtures: AttachmentFixture[]): Collection<string, Attachment> {
  const collection = new Collection<string, Attachment>();
  for (const fixture of fixtures) {
    collection.set(fixture.id, {
      name: fixture.name,
      url: fixture.url,
      contentType: fixture.contentType,
      size: fixture.size ?? 1024,
    } as unknown as Attachment);
  }
  return collection;
}

type ChatResponseFn = (
  guildId: string,
  input: ChatUserInput,
  requestId: string,
  updater: IToolLoopUpdater,
  ctx: ChatRequestContext,
) => Promise<ToolLoopOutcome & { generations: ReplyGeneration[] }>;

/**
 * chatService.generateChatResponse() のフェイク実装。runToolLoop() 自体は経由せず、
 * updater へ累積 stageContent を流したうえで status: "final" の ToolLoopResult を返す
 * （tool 未登録時の実際の1ターン完結挙動を模倣する）。
 */
function createMockChatResponseFn(
  fullText: string,
  finishReason: "stop" | "length" | "content_filter" = "stop",
): ChatResponseFn {
  return async (_guildId, _input, _requestId, updater) => {
    updater.beginTurn();
    const chunkSize = Math.max(1, Math.ceil(fullText.length / 3));
    let acc = "";
    for (let i = 0; i < fullText.length; i += chunkSize) {
      acc += fullText.slice(i, i + chunkSize);
      await updater.stageContent(acc);
    }
    if (fullText.length === 0) {
      await updater.stageContent("");
    }
    updater.commitTurn("final");
    return {
      status: "final",
      text: fullText,
      generations: [],
      finishReason,
      history: [],
      usage: undefined,
      model: undefined,
      provider: undefined,
    };
  };
}

/**
 * tool_calls の preamble ターンを commit したうえで、続く最終ターンを別途 commit するフェイク。
 * runToolLoop の実際の状態機械（updater.beginTurn → stageContent → commitTurn("tool_calls") →
 * beginTurn → stageContent → commitTurn("final")）をそのままなぞり、ToolLoopResult.text には
 * 最終ターンの content のみを載せる（tool_calls を挟んだ場合の実際の返り値契約）。
 */
function createPreambleThenFinalChatResponseFn(
  preamble: string,
  finalTurnText: string,
  finishReason: "stop" | "length" | "content_filter" = "stop",
): ChatResponseFn {
  return async (_guildId, _input, _requestId, updater) => {
    updater.beginTurn();
    await updater.stageContent(preamble);
    updater.commitTurn("tool_calls");

    updater.beginTurn();
    await updater.stageContent(finalTurnText);
    updater.commitTurn("final");

    return {
      status: "final",
      text: finalTurnText,
      generations: [],
      finishReason,
      history: [],
      usage: undefined,
      model: undefined,
      provider: undefined,
    };
  };
}

/** 停止ボタン（cancelRequest）経路相当の status: "cancelled" を返すフェイク。 */
function createCancelledChatResponseFn(partialText = ""): ChatResponseFn {
  return async (_guildId, _input, _requestId, updater) => {
    updater.beginTurn();
    if (partialText) {
      await updater.stageContent(partialText);
    }
    updater.abortTurn("cancelled (test)");
    return { status: "cancelled", history: [], generations: [] };
  };
}

/** 致命的エラー（非キャンセル）経路相当の status: "error" を返すフェイク。partialText 省略時は無入力のまま失敗する。 */
function createFatalErrorChatResponseFn(partialText: string, error: unknown): ChatResponseFn {
  return async (_guildId, _input, _requestId, updater) => {
    updater.beginTurn();
    if (partialText) {
      await updater.stageContent(partialText);
    }
    updater.abortTurn("error (test)");
    return { status: "error", error, history: [], generations: [] };
  };
}

/**
 * setSystemTime でシステム時計を進めながら updater.stageContent を呼ぶフェイク。
 * STREAM_UPDATE_INTERVAL (2秒) の経過判定を実時間の待機なしに決定的にテストするために使う。
 * 最終 commit 直前に `finalFullText` を改めて stage する（updater.text と ToolLoopResult.text が
 * 一致するという実際の契約を保つ。最終描画は updater.text を読むため、両者が食い違うとテストの
 * 前提が崩れる）。
 */
function createTimedChatResponseFn(
  steps: Array<{ content: string; advanceMs: number }>,
  finalFullText: string,
): ChatResponseFn {
  return async (_guildId, _input, _requestId, updater) => {
    updater.beginTurn();
    let acc = "";
    for (const step of steps) {
      setSystemTime(new Date(Date.now() + step.advanceMs));
      acc += step.content;
      await updater.stageContent(acc);
    }
    await updater.stageContent(finalFullText);
    updater.commitTurn("final");
    return {
      status: "final",
      text: finalFullText,
      generations: [],
      finishReason: "stop",
      history: [],
      usage: undefined,
      model: undefined,
      provider: undefined,
    };
  };
}

describe("createMessageCreateHandler", () => {
  let mockChatService: IChatService;
  let mockSettingsService: ISettingsService;
  let mockModelService: IModelService;
  let mockMessage: MockMessage;
  let mockReply: ReturnType<typeof mock>;
  let mockSend: ReturnType<typeof mock>;
  let mockBotMessage: MockBotMessage;
  // 2番目以降にsendされたbotMessage（1→2 message遷移等の検証に使用）
  let extraBotMessages: MockBotMessage[];
  // 指定したidのbotMessageの delete() を意図的に失敗させるための述語（指摘4のテスト用）
  let deleteShouldFail: (id: string) => boolean;

  function createMockBotMessage(id: string): MockBotMessage {
    return {
      id,
      edit: mock(() => Promise.resolve()),
      delete: mock(() =>
        deleteShouldFail(id)
          ? Promise.reject(new Error(`delete failed: ${id}`))
          : Promise.resolve(),
      ),
    };
  }

  beforeEach(() => {
    deleteShouldFail = () => false;
    extraBotMessages = [];
    mockBotMessage = createMockBotMessage("bot-msg-123");

    mockChatService = {
      generateChatResponse: mock(createMockChatResponseFn("Mock response")),
      cancelRequest: mock(() => false),
      cancelAll: mock(() => {}),
      isClosing: false,
      closingSignal: new AbortController().signal,
    };

    const mockGuildSettings = {
      guildId: "guild-123",
      adminRoleId: null,
      releaseAnnounceChannelId: null,
      allowedChannels: null,
      settingsVersion: 0,
      updatedBy: null,
      defaultModel: "test-model:fixture",
      imageModel: null,
      transcriptionModel: null,
      llmParams: null,
      systemPrompt: null,
      freeModelsOnly: false,
      showLlmDetails: true,
      autoReplyChannels: [] as string[],
      webSearchEnabled: false,
      reasoningDisplayEnabled: false,
      twitterExpandEnabled: true,
      historyEnabled: true,
      messageSearchEnabled: false,
      discordToolsEnabled: false,
      cronEnabled: false,
      replyGateEnabled: false,
      imageGenerationEnabled: false,
      codeExecutionEnabled: false,
      codeExecutionNetworkEnabled: false,
      transcriptionEnabled: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    mockSettingsService = {
      ...createMockSettingsService(),
      setReleaseAnnounceChannelId: mock(() => Promise.resolve(mockGuildSettings)),
      getGuildSettings: mock(() => Promise.resolve(mockGuildSettings)),
      setGuildModel: mock(() => Promise.resolve(mockGuildSettings)),
      setFreeModelsOnly: mock(() => Promise.resolve(mockGuildSettings)),
      setSwitch: mock(() => Promise.resolve(mockGuildSettings)),
      addAllowedChannel: mock(() => Promise.resolve()),
      removeAllowedChannel: mock(() => Promise.resolve(true)),
      changeChannelList: mock(() => Promise.resolve(mockGuildSettings)),
      setAdminRoleId: mock(() => Promise.resolve(mockGuildSettings)),
      addAutoReplyChannel: mock(() => Promise.resolve()),
      removeAutoReplyChannel: mock(() => Promise.resolve(true)),
    };

    mockModelService = {
      getAllModels: mock(() => Promise.resolve([])),
      getFreeModels: mock(() => Promise.resolve([])),
      isFreeModel: mock(() => Promise.resolve(true)),
      isFreeModelWithFreshData: mock(() => Promise.resolve<boolean | null>(true)),
      getAutocompleteModels: mock(() => []),
      getCachedModelDetails: mock(() => null),
      refreshStaleCache: mock(() => {}),
      getFreshModelDetails: mock(async () => null),
      getModelName: mock(() => Promise.resolve("Test Model (fixture)")),
      getModelDetails: mock(() => Promise.resolve(null)),
      isMultimodalCapable: mock(() => Promise.resolve<boolean | null>(null)),
      refreshCache: mock(() => Promise.resolve()),
    };

    mockReply = mock(() => Promise.resolve());
    // 1回目のsendは初期placeholder(mockBotMessage)、2回目以降は新規botMessageを都度生成する
    let sendCallCount = 0;
    mockSend = mock(() => {
      if (sendCallCount === 0) {
        sendCallCount++;
        return Promise.resolve(mockBotMessage);
      }
      const extra = createMockBotMessage(`bot-msg-extra-${sendCallCount}`);
      extraBotMessages.push(extra);
      sendCallCount++;
      return Promise.resolve(extra);
    });

    mockMessage = {
      id: "msg-123",
      type: MessageType.Default,
      author: { bot: false, id: "author-123" },
      guild: { id: "guild-123", members: { me: { displayName: "DisQord" } } },
      client: { user: { id: "123456789", username: "DisQord" } },
      mentions: { has: mock(() => true) },
      content: "<@123456789> Hello",
      attachments: makeAttachments([]),
      channelId: "channel-123",
      channel: {
        id: "channel-123",
        type: ChannelType.GuildText,
        send: mockSend,
        isThread: () => false,
      },
      reply: mockReply,
    };

    spyOn(console, "debug").mockImplementation(() => {});
    spyOn(console, "info").mockImplementation(() => {});
    spyOn(console, "warn").mockImplementation(() => {});
    spyOn(console, "error").mockImplementation(() => {});
  });

  let originalFetch: typeof globalThis.fetch;
  let mockFetch: ReturnType<typeof mock>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    mockFetch = mock();
    globalThis.fetch = mockFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    // setSystemTime を使うテストが時計を書き換えたままにしないよう、実時間に戻す
    setSystemTime();
  });

  function gateRecords(): IReplyRecordService {
    return {
      createPending: mock(async () => true),
      deletePendingWithoutPages: mock(async () => true),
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

  describe("deleted before ready", () => {
    test.each([true, false])("skips batch for mention=%p", async (mention) => {
      if (!mention) await enableGate();
      const takeFor = mock(() => []);
      const add = mock(async () => null);
      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        {
          batcher: { has: () => false, takeFor, add } as never,
          replyDeletion: { isDeleted: () => true } as never,
        },
      )(mockMessage as never);
      expect(takeFor).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
    });
  });
  async function enableGate(): Promise<void> {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    settings.replyGateEnabled = true;
    settings.autoReplyChannels = [mockMessage.channel.id];
    mockMessage.mentions.has = mock(() => false);
    mockMessage.content = "hello";
  }

  test.each([true, false])(
    "deletion during the reply judgment stops the reaction judgment (deleted %s)",
    async (remove) => {
      await enableGate();
      (await mockSettingsService.getGuildSettings("guild-123")).discordToolsEnabled = true;
      let deleted = false;
      const judge = mock(async () => {
        deleted = remove;
        return "reply" as const;
      });
      const reaction = mock(async () => null);
      const window = messageRefWindow();
      const context = await window.build({} as BuildConversationWindowInput);
      if (!context) throw new Error("missing window");
      context.messages.push({
        id: "old-page",
        channelId: "channel-123",
        kind: "assistant",
        author: "assistant",
        text: "previous answer",
        time: "now",
        timestampMs: 1,
        exchangeId: "old",
        attachments: [],
        ref: "m1",
      });
      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        {
          conversationWindow: window,
          replyGate: { judge, wasSilenced: () => false, wasAnswered: () => false },
          reactionGate: { judge: reaction },
          replyDeletion: {
            isDeleted: (id) => deleted && id === mockMessage.id,
            deleteReply: async () => {},
          },
        },
      )(mockMessage as never);
      expect(judge).toHaveBeenCalledTimes(1);
      expect(reaction).toHaveBeenCalledTimes(remove ? 0 : 1);
    },
  );

  test.each([
    ["<@123456789> <@1> の言ってたこと要約して", "@アリス の言ってたこと要約して"],
    ["<@!1> と <@2> の話を <@!123456789> まとめて", "@アリス と @bob の話を  まとめて"],
    ["<@123456789> <@3> は誰？", "<@3> は誰？"],
    ["<@123456789> <@1>", "@アリス"],
  ])("Bot 宛ての発言にある、ほかの人へのメンションを名前にする: %s", async (content, expected) => {
    mockMessage.content = content;
    Object.assign(mockMessage.mentions, {
      users: new Map([
        ["123456789", { username: "DisQord", globalName: null }],
        ["1", { username: "alice", globalName: "アリス" }],
        ["2", { username: "bob", globalName: null }],
      ]),
    });
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    )(mockMessage as never);
    expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
      "guild-123",
      expect.objectContaining({ text: expected }),
      mockMessage.id,
      expect.anything(),
      expect.anything(),
    );
  });

  test.each(["direct", "role", "auto"])("BYOK payer for %s mention", async (kind) => {
    await enableGate();
    mockMessage.mentions.has = mock(
      (_id: string, options: { ignoreRoles?: boolean }) =>
        kind === "direct" || (kind === "role" && !options.ignoreRoles),
    );
    const apiKeys = createMockApiKeyService();
    apiKeys.resolveForMention = mock(() => ({ key: "user-fixture", source: "user" as const }));
    apiKeys.resolveForGuild = mock(() => ({ key: "guild-fixture", source: "guild" as const }));
    const gate = {
      judge: mock(async () => "reply" as const),
      wasSilenced: mock(() => false),
      wasAnswered: mock(() => false),
    };
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      apiKeys,
      { replyGate: gate },
    )(mockMessage as never);
    const payer = {
      key: kind === "direct" ? "user-fixture" : "guild-fixture",
      source: kind === "direct" ? "user" : "guild",
    };
    expect(
      kind === "direct" ? apiKeys.resolveForMention : apiKeys.resolveForGuild,
    ).toHaveBeenCalledTimes(1);
    expect(
      kind === "direct" ? apiKeys.resolveForGuild : apiKeys.resolveForMention,
    ).not.toHaveBeenCalled();
    expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
      "guild-123",
      expect.anything(),
      mockMessage.id,
      expect.anything(),
      expect.objectContaining({
        channelId: mockMessage.channel.id,
        userId: mockMessage.author.id,
        payer,
      }),
    );
    if (kind === "auto")
      expect(gate.judge).toHaveBeenCalledWith(expect.anything(), expect.anything(), "guild");
    else expect(gate.judge).not.toHaveBeenCalled();
  });

  test.each(["direct", "role", "auto"])("BYOK missing payer for %s mention", async (kind) => {
    await enableGate();
    mockMessage.mentions.has = mock(
      (_id: string, options: { ignoreRoles?: boolean }) =>
        kind === "direct" || (kind === "role" && !options.ignoreRoles),
    );
    const apiKeys = createMockApiKeyService();
    apiKeys.resolveForMention = mock(() => null);
    apiKeys.resolveForGuild = mock(() => null);
    const gate = {
      judge: mock(async () => "reply" as const),
      wasSilenced: mock(() => false),
      wasAnswered: mock(() => false),
    };
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      apiKeys,
      { replyGate: gate },
    )(mockMessage as never);
    expect(gate.judge).not.toHaveBeenCalled();
    expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockReply).toHaveBeenCalledTimes(kind === "direct" ? 1 : 0);
    if (kind === "direct")
      expect(extractTextContents(toContainerJSON(lastCallArg(mockReply))).join("\n")).toContain(
        "/account",
      );
  });

  test.each(["direct", "role", "auto"])("BYOK unreadable payer for %s mention", async (kind) => {
    await enableGate();
    mockMessage.mentions.has = mock(
      (_id: string, options: { ignoreRoles?: boolean }) =>
        kind === "direct" || (kind === "role" && !options.ignoreRoles),
    );
    const apiKeys = createMockApiKeyService();
    const fail = (): never => {
      throw new ApiKeyUnreadableError("user");
    };
    apiKeys.resolveForMention = mock(fail);
    apiKeys.resolveForGuild = mock(fail);
    const gate = {
      judge: mock(async () => "reply" as const),
      wasSilenced: mock(() => false),
      wasAnswered: mock(() => false),
    };
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      apiKeys,
      { replyGate: gate },
    )(mockMessage as never);
    expect(gate.judge).not.toHaveBeenCalled();
    expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockReply).toHaveBeenCalledTimes(kind === "direct" ? 1 : 0);
  });

  test.each(["mention", "free-only", "off", "outside-auto"])(
    "reply gate bypass: %s",
    async (kind) => {
      await enableGate();
      const settings = await mockSettingsService.getGuildSettings("guild-123");
      if (kind === "mention") mockMessage.mentions.has = mock(() => true);
      if (kind === "free-only") settings.freeModelsOnly = true;
      if (kind === "off") settings.replyGateEnabled = false;
      if (kind === "outside-auto") settings.autoReplyChannels = [];
      const replyGate = {
        judge: mock(async () => "silent" as const),
        wasSilenced: mock(() => false),
        wasAnswered: mock(() => false),
      };
      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        {
          replyGate,
        },
      )(mockMessage as never);
      expect(replyGate.judge).not.toHaveBeenCalled();
      expect(replyGate.wasSilenced).not.toHaveBeenCalled();
      if (kind !== "outside-auto") expect(mockSend).toHaveBeenCalled();
      else expect(mockSend).not.toHaveBeenCalled();
    },
  );

  test("silent judgment sends nothing, deletes the empty pending record and skips duplicate delivery", async () => {
    await enableGate();
    const decideNoul = mock(async () => ({ noul: 0 }));
    const defaultDecideNoul = mock(async () => ({ noul: 1 }));
    const apiKeys = createMockApiKeyService();
    const payer = { key: "guild-fixture", source: "guild" as const };
    apiKeys.resolveForGuild = mock(() => payer);
    apiKeys.clientFor = mock(
      () =>
        ({ decideNoul }) as unknown as import("../../../../src/llm/openrouter").OpenRouterClient,
    );
    const gate = new ReplyGateService({ decideNoul: defaultDecideNoul }, 0.3);
    const replyGate = {
      judge: mock(gate.judge.bind(gate)),
      wasSilenced: gate.wasSilenced.bind(gate),
      wasAnswered: gate.wasAnswered.bind(gate),
    };
    const replyRecordService = gateRecords();
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      apiKeys,
      { replyGate, replyRecordService },
    );
    await handler(mockMessage as never);
    await handler(mockMessage as never);
    expect(replyGate.judge).toHaveBeenCalledTimes(1);
    expect(apiKeys.clientFor).toHaveBeenCalledWith(payer);
    expect(decideNoul).toHaveBeenCalledTimes(1);
    expect(defaultDecideNoul).not.toHaveBeenCalled();
    expect(replyRecordService.createPending).toHaveBeenCalledTimes(1);
    expect(replyRecordService.deletePendingWithoutPages).toHaveBeenCalledWith(mockMessage.id);
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockReply).not.toHaveBeenCalled();
    expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
  });

  test.each([
    ["a reply judgment", async () => "reply" as const],
    [
      "a failed judgment",
      async () => {
        const gate = new ReplyGateService(
          {
            decideNoul: mock(async () => {
              throw new Error("down");
            }),
          },
          0.3,
        );
        return gate.judge({
          guildId: "g",
          channelId: "c",
          messageId: "m",
          state: {},
          botName: "b",
        });
      },
    ],
  ])("%s answers with the auto-reply instruction", async (_label, judge) => {
    await enableGate();
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        replyGate: {
          judge: mock(judge),
          wasSilenced: mock(() => false),
          wasAnswered: mock(() => false),
        },
      },
    )(mockMessage as never);
    expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
      "guild-123",
      expect.objectContaining({ autoReply: true }),
      "msg-123",
      expect.anything(),
      expect.anything(),
    );
  });

  test("a mention is answered without the auto-reply instruction", async () => {
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);
    const input = (mockChatService.generateChatResponse as ReturnType<typeof mock>).mock
      .calls[0]?.[1] as { autoReply?: boolean };
    expect(input.autoReply).toBeUndefined();
  });

  test("silent judgment suppresses attachment rejection without fetching the attachment", async () => {
    await enableGate();
    mockMessage.attachments = makeAttachments([
      { id: "bad", name: "bad.txt", url: "unused", contentType: "text/plain" },
    ]);
    const replyGate = {
      judge: mock(async () => "silent" as const),
      wasSilenced: mock(() => false),
      wasAnswered: mock(() => false),
    };
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        replyGate,
      },
    )(mockMessage as never);
    expect(replyGate.judge).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockReply).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("a deferred input check that throws after a reply judgment deletes the pending record", async () => {
    await enableGate();
    mockMessage.attachments = makeAttachments([
      { id: "file", name: "bad.txt", url: "unused", contentType: "text/plain" },
    ]);
    mockReply.mockImplementation(async () => {
      throw new Error("Unknown Message");
    });
    const replyRecordService = gateRecords();
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        replyGate: {
          judge: mock(async () => "reply" as const),
          wasSilenced: mock(() => false),
          wasAnswered: mock(() => false),
        },
        replyRecordService,
      },
    );
    await expect(handler(mockMessage as never)).rejects.toThrow("Unknown Message");
    expect(replyRecordService.deletePendingWithoutPages).toHaveBeenCalledWith(mockMessage.id);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("empty messages skip judging and pending records", async () => {
    await enableGate();
    mockMessage.content = "";
    const replyGate = {
      judge: mock(async () => "reply" as const),
      wasSilenced: mock(() => false),
      wasAnswered: mock(() => false),
    };
    const replyRecordService = gateRecords();
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        replyGate,
        replyRecordService,
      },
    )(mockMessage as never);
    expect(replyGate.judge).not.toHaveBeenCalled();
    expect(replyRecordService.createPending).not.toHaveBeenCalled();
    expect(mockReply).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  test.each(["text", "rejected", "image"])(
    "reply judgment preserves the existing response for %s",
    async (kind) => {
      await enableGate();
      if (kind !== "text")
        mockMessage.attachments = makeAttachments([
          {
            id: "file",
            name: kind === "image" ? "image.png" : "bad.txt",
            url: "unused",
            contentType: kind === "image" ? "image/png" : "text/plain",
          },
        ]);
      mockModelService.isMultimodalCapable = mock(async () => false);
      const replyGate = {
        judge: mock(async () => "reply" as const),
        wasSilenced: mock(() => false),
        wasAnswered: mock(() => false),
      };
      const replyRecordService = gateRecords();
      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        {
          replyGate,
          replyRecordService,
        },
      )(mockMessage as never);
      expect(replyGate.judge).toHaveBeenCalledTimes(1);
      if (kind === "text") {
        expect(mockSend).toHaveBeenCalled();
        expect(mockChatService.generateChatResponse).toHaveBeenCalled();
        expect(replyRecordService.deletePendingWithoutPages).not.toHaveBeenCalled();
      } else {
        expect(mockSend).not.toHaveBeenCalled();
        expect(mockReply).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(mockReply.mock.calls)).toContain(
          kind === "image" ? "画像入力に対応していません" : "添付ファイルを処理できませんでした",
        );
        expect(replyRecordService.deletePendingWithoutPages).toHaveBeenCalledWith(mockMessage.id);
      }
    },
  );

  test.each([
    [false, "DisQord: previous answer"],
    [true, "DisQord（自動応答）: previous answer"],
  ])(
    "judge reuses the window and resolves a reply target by ref after creating pending (answered by the gate: %s)",
    async (answered, replyTarget) => {
      await enableGate();
      const replyRecordService = gateRecords();
      const target = {
        id: "old-page",
        channelId: "channel-123",
        kind: "assistant" as const,
        // What normalizeBotReply puts in the window for the bot's own reply: its first page's ID,
        // and the message it answered as the exchange, which the gate's memory is keyed by.
        author: "assistant",
        text: "previous answer",
        time: "now",
        timestampMs: 1,
        exchangeId: "old",
        attachments: [],
        ref: "m1",
      };
      mockMessage.author.globalName = "Taro";
      // The window has no nickname for earlier messages, so the judged message must not use one.
      Object.assign(mockMessage, { member: { nickname: "nick" } });
      const build = mock(async () => {
        expect(replyRecordService.createPending).toHaveBeenCalled();
        return { messages: [target], replyTargetRef: "m1" } as unknown as ConversationWindowContext;
      });
      const judge = mock(async (input: { state: Record<string, unknown> }) => {
        expect(build).toHaveBeenCalled();
        expect(input.state).toEqual({
          bot_name: "DisQord",
          recent_messages: [],
          reply_target: replyTarget,
          new_message: "Taro (@author-123): hello",
        });
        return "silent" as const;
      });
      // The bot's reply is looked up by the message it answered.
      const wasAnswered = mock((id: string) => answered && id === "old");
      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        {
          replyGate: { judge, wasSilenced: mock(() => false), wasAnswered },
          replyRecordService,
          conversationWindow: { build } as unknown as ConversationWindowService,
        },
      )(mockMessage as never);
      expect(judge).toHaveBeenCalledTimes(1);
    },
  );

  test.each(["history-off", "window-failed"])("judge uses minimal state when %s", async (kind) => {
    await enableGate();
    if (kind === "history-off")
      (await mockSettingsService.getGuildSettings("guild-123")).historyEnabled = false;
    mockMessage.mentions.repliedUser = { id: "123456789" };
    if (mockMessage.guild) mockMessage.guild.members = { me: null };
    const build = mock(async () => {
      throw new Error("failed");
    });
    const judge = mock(async (input: { state: Record<string, unknown>; botName: string }) => {
      expect(input.botName).toBe("DisQord");
      expect(input.state).toEqual({
        bot_name: "DisQord",
        new_message: "author-123 (@author-123): hello",
        is_reply_to_bot: true,
      });
      return "silent" as const;
    });
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        replyGate: { judge, wasSilenced: mock(() => false), wasAnswered: mock(() => false) },
        conversationWindow: { build } as unknown as ConversationWindowService,
      },
    )(mockMessage as never);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(build.mock.calls.length).toBe(kind === "history-off" ? 0 : 1);
  });

  async function attachmentConversation(
    type: ChannelType,
  ): Promise<IAttachmentConversationFixture> {
    let allowed = true;
    const requester = { id: mockMessage.author.id };
    const bot = { id: mockMessage.client.user?.id };
    const channel = {
      ...mockMessage.channel,
      type,
      parentId:
        type === ChannelType.PublicThread
          ? "forum"
          : type === ChannelType.AnnouncementThread
            ? "announcement"
            : null,
      parent: {
        type:
          type === ChannelType.PublicThread
            ? ChannelType.GuildForum
            : ChannelType.GuildAnnouncement,
      },
      isThread: (): boolean =>
        [ChannelType.PublicThread, ChannelType.AnnouncementThread].includes(type),
      permissionsFor: (member: { id?: string }) => ({
        has: (): boolean => member.id !== requester.id || allowed,
      }),
    };
    const members = mock(async ({ user }: { user: string }) =>
      user === requester.id ? requester : bot,
    );
    const channels = mock(async (id: string) =>
      id === "forum" || id === "announcement" ? channel.parent : channel,
    );
    Object.assign(mockMessage, {
      channel,
      channelId: channel.id,
      guild: { id: "guild-123", members: { fetch: members }, channels: { fetch: channels } },
    });
    const build = mock(async (_input: BuildConversationWindowInput) => null);
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        conversationWindow: { build } as unknown as ConversationWindowService,
      },
    )(mockMessage as never);
    const input = build.mock.calls[0]?.[0];
    if (!input) throw new Error("missing conversation input");
    const attachment: RawDiscordMessage = {
      id: "100",
      channel_id: channel.id,
      guild_id: "guild-123",
      timestamp: new Date(Date.now() - 1000).toISOString(),
      author: { id: requester.id, username: "user" },
      content: "image",
      attachments: [
        {
          id: "image",
          filename: "image.png",
          content_type: "image/png",
          size: 3,
          url: "https://cdn.discordapp.com/attachments/1/image.png",
        },
      ],
    };
    const reader: IDiscordMessageReader = {
      list: mock(async () => ({ status: "ok" as const, messages: [attachment] })),
      fetch: mock(async () => ({ status: "found" as const, message: attachment })),
    };
    const repository: IReplyRecordRepository = {
      deletePendingWithoutPages: mock(() => true),
      createPending: () => true,
      appendPage: () => true,
      removePage: () => true,
      finalize: () => true,
      findByTrigger: () => null,
      findByPage: () => null,
      reopenLatest: () => false,
      findLatestReply: () => null,
      listPages: () => [],
      appendGenerations: () => 0,
      listGenerations: () => [],
      markPendingFailed: () => 0,
      deleteByGuild: () => 0,
      deleteByChannel: () => 0,
      deleteGuildsNotIn: () => 0,
    };
    const context = await new ConversationWindowService(
      reader,
      repository,
      () => Date.now(),
      async () => true,
    ).build({ ...input, current: { ...input.current, id: "101" } });
    if (!context?.toolRestBudget) throw new Error("missing attachment context");
    mockFetch.mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/png" },
      }),
    );
    return {
      context,
      members,
      channels,
      reader,
      requester,
      deny: (): void => {
        allowed = false;
      },
    };
  }

  test.each([
    ["forum post thread", ChannelType.PublicThread],
    ["announcement channel", ChannelType.GuildAnnouncement],
    ["announcement thread", ChannelType.AnnouncementThread],
    ["voice text chat", ChannelType.GuildVoice],
    ["stage text chat", ChannelType.GuildStageVoice],
  ] as const)("view_attachment succeeds in a %s", async (_name, type) => {
    const f = await attachmentConversation(type);
    expect(
      await f.context.toolContext.viewAttachment("m1", 1, "model", new AbortController().signal),
    ).toEqual([{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,AQID" }]);
    expect(f.members).toHaveBeenCalledWith({ user: f.requester.id, force: true, cache: false });
    expect(f.channels).toHaveBeenCalledWith("channel-123", { force: true });
    if (type === ChannelType.PublicThread) {
      expect(f.channels).toHaveBeenCalledWith("forum", { force: true });
    }
  });

  test("view_attachment refuses a requester who lost announcement channel access", async () => {
    const f = await attachmentConversation(ChannelType.GuildAnnouncement);
    f.deny();
    expect(
      await f.context.toolContext.viewAttachment("m1", 1, "model", new AbortController().signal),
    ).toBe('{"error":"no_permission"}');
    expect(f.context.toolRestBudget?.used).toBe(3);
    expect(f.reader.fetch).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test("aborted view_attachment consumes no further REST budget after pending requester fetch resolves", async () => {
    const f = await attachmentConversation(ChannelType.GuildText);
    const deferred = Promise.withResolvers<typeof f.requester>();
    f.members.mockImplementation(() => deferred.promise);
    const controller = new AbortController();
    const pending = f.context.toolContext.viewAttachment("m1", 1, "model", controller.signal);
    expect(f.context.toolRestBudget?.used).toBe(1);
    controller.abort();
    expect(await pending).toBe('{"error":"attachment_unavailable"}');
    deferred.resolve(f.requester);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.context.toolRestBudget?.used).toBe(1);
    expect(f.channels).not.toHaveBeenCalled();
    expect(f.members).toHaveBeenCalledTimes(1);
    expect(f.reader.fetch).not.toHaveBeenCalled();
  });

  test("発話者ラベルはニックネームを使わず、表示名とユーザー名にする", async () => {
    mockMessage.author.username = "account123";
    mockMessage.author.globalName = "田中";
    (mockMessage as unknown as { member: { nickname: string } }).member = {
      nickname: "みんな同じ",
    };
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    // 履歴側の正規化も同じ authorNames で作るので、同じ人が両方で同じラベルになる。
    expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
      "guild-123",
      expect.objectContaining({ authorLabel: "田中 (@account123)" }),
      "msg-123",
      expect.anything(),
      expect.anything(),
    );
  });

  test("Discord operations are omitted when disabled and history-off references cannot resolve", async () => {
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);
    const disabledInput = (mockChatService.generateChatResponse as ReturnType<typeof mock>).mock
      .calls[0]?.[1] as ChatUserInput;
    expect(disabledInput.discord).toBeUndefined();

    const settings = await mockSettingsService.getGuildSettings("guild-123");
    (mockSettingsService.getGuildSettings as ReturnType<typeof mock>).mockResolvedValue({
      ...settings,
      historyEnabled: false,
      discordToolsEnabled: true,
    });
    await handler(mockMessage as never);
    const enabledInput = (mockChatService.generateChatResponse as ReturnType<typeof mock>).mock
      .calls[1]?.[1] as ChatUserInput;
    expect(enabledInput.conversation).toBeUndefined();
    expect(enabledInput.discord).toBeDefined();
    if (!enabledInput.discord) throw new Error("Discord context missing");
    expect(
      JSON.parse(await enabledInput.discord.pinMessage("m7", new AbortController().signal)),
    ).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  test("a ref to a message of another channel is no target for Discord operations", async () => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    (mockSettingsService.getGuildSettings as ReturnType<typeof mock>).mockResolvedValue({
      ...settings,
      discordToolsEnabled: true,
    });
    const describeMessageRef = (ref: string) => ({
      messageId: `id-${ref}`,
      channelId: ref === "m1" ? "elsewhere" : mockMessage.channelId,
      author: "a",
      kind: "user",
    });
    const build = mock(async () => ({
      messages: [],
      toolContext: {
        describeMessageRef,
        resolveMessageRef: (ref: string) => describeMessageRef(ref).messageId,
      },
    }));
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      { conversationWindow: { build } as unknown as ConversationWindowService },
    );
    await handler(mockMessage as never);
    const input = (mockChatService.generateChatResponse as ReturnType<typeof mock>).mock
      .calls[0]?.[1] as ChatUserInput;
    const reasonFor = async (ref: string): Promise<unknown> =>
      JSON.parse((await input.discord?.pinMessage(ref, new AbortController().signal)) ?? "{}")
        .reason;
    expect(await reasonFor("m1")).toBe("not_found");
    // The same call for this channel gets as far as asking Discord, for the requester, whom this mock lacks.
    expect(await reasonFor("m2")).toBe("requester_unavailable");
  });

  test("history off omits discordInfo and does not build a conversation", async () => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    (mockSettingsService.getGuildSettings as ReturnType<typeof mock>).mockResolvedValue({
      ...settings,
      historyEnabled: false,
    });
    const build = mock(async () => null);
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      { conversationWindow: { build } as unknown as ConversationWindowService },
    );
    await handler(mockMessage as never);
    const input = (mockChatService.generateChatResponse as ReturnType<typeof mock>).mock
      .calls[0]?.[1] as ChatUserInput;
    expect(input.conversation).toBeUndefined();
    expect(input.discordInfo).toBeUndefined();
    expect(build).not.toHaveBeenCalled();
  });

  test.each([
    ["both settings on", true, true, true],
    ["message search off", true, false, false],
    ["history off", false, true, false],
  ])("a search context is passed only with %s", async (_label, history, search, passed) => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    (mockSettingsService.getGuildSettings as ReturnType<typeof mock>).mockResolvedValue({
      ...settings,
      historyEnabled: history,
      messageSearchEnabled: search,
    });
    const build = mock(async () => ({ messages: [], toolContext: {} }));
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        conversationWindow: { build } as unknown as ConversationWindowService,
        messageSearcher: { search: mock(async () => ({ status: "failed" as const })) },
      },
    );
    await handler(mockMessage as never);
    const input = (mockChatService.generateChatResponse as ReturnType<typeof mock>).mock
      .calls[0]?.[1] as ChatUserInput;
    expect(input.messageSearch !== undefined).toBe(passed);
  });

  test("Botからのメッセージは無視する", async () => {
    mockMessage.author.bot = true;
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
  });

  describe("e2e テスト bot の許可", () => {
    test("e2eTesterBotId と一致する bot の発言には応答する", async () => {
      mockMessage.author = { bot: true, id: "tester-bot" };
      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        { e2eTesterBotId: "tester-bot" },
      );

      await handler(mockMessage as never);

      expect(mockChatService.generateChatResponse).toHaveBeenCalledTimes(1);
    });

    test("e2eTesterBotId と一致しない bot の発言は無視する", async () => {
      mockMessage.author = { bot: true, id: "another-bot" };
      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        { e2eTesterBotId: "tester-bot" },
      );

      await handler(mockMessage as never);

      expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    });

    test.each([
      ["本文はあるがメンションが無い", false, "hello"],
      ["メンションだけで本文が空", true, "<@123456789>"],
    ])(
      "テスト bot の発言でも、%s 場合は応答しない（開発用 bot 同士の相互応答ループの防止）",
      async (_label, mentioned, content) => {
        mockMessage.author = { bot: true, id: "tester-bot" };
        mockMessage.mentions = { has: mock(() => mentioned) };
        mockMessage.content = content;
        mockSettingsService.getGuildSettings = mock(() =>
          Promise.resolve({
            guildId: "guild-123",
            adminRoleId: null,
            releaseAnnounceChannelId: null,
            allowedChannels: null,
            settingsVersion: 0,
            updatedBy: null,
            defaultModel: "test-model",
            imageModel: null,
            transcriptionModel: null,
            llmParams: null,
            systemPrompt: null,
            freeModelsOnly: false,
            showLlmDetails: false,
            autoReplyChannels: ["channel-123"],
            webSearchEnabled: false,
            reasoningDisplayEnabled: false,
            twitterExpandEnabled: true,
            historyEnabled: false,
            messageSearchEnabled: false,
            discordToolsEnabled: false,
            cronEnabled: false,
            replyGateEnabled: false,
            imageGenerationEnabled: false,
            codeExecutionEnabled: false,
            codeExecutionNetworkEnabled: false,
            transcriptionEnabled: false,
            createdAt: "",
            updatedAt: "",
          }),
        );
        const handler = createMessageCreateHandler(
          mockChatService,
          mockSettingsService,
          mockModelService,
          createMockApiKeyService(),
          { e2eTesterBotId: "tester-bot" },
        );

        await handler(mockMessage as never);

        expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
        expect(mockReply).not.toHaveBeenCalled();
      },
    );

    test("e2eTesterBotId が自分自身の ID でも、自分の発言には応答しない（自己応答ループの防止）", async () => {
      mockMessage.author = { bot: true, id: "123456789" };
      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        { e2eTesterBotId: "123456789" },
      );

      await handler(mockMessage as never);

      expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    });
  });

  test("Guild外のメッセージは無視する", async () => {
    mockMessage.guild = null;
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
  });

  test("メンションがない場合は無視する", async () => {
    mockMessage.mentions.has.mockReturnValue(false);
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
  });

  describe("@everyone/@here メンション処理", () => {
    test("@everyoneのみを含むメッセージには応答しない（ignoreEveryone:trueを渡す）", async () => {
      // 実際のdiscord.jsでは、@everyoneのみのメッセージはhas(botId, {ignoreEveryone:true})がfalseを返す
      (mockMessage.mentions.has as ReturnType<typeof mock>).mockImplementation(
        (_id: string, options?: { ignoreEveryone?: boolean }) => options?.ignoreEveryone !== true,
      );
      mockMessage.content = "@everyone こんにちは";

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      expect(mockMessage.mentions.has).toHaveBeenCalledWith("123456789", {
        ignoreEveryone: true,
      });
      expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    });

    test("Botへの直接メンションには応答する", async () => {
      (mockMessage.mentions.has as ReturnType<typeof mock>).mockImplementation(() => true);

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      expect(mockMessage.mentions.has).toHaveBeenCalledWith("123456789", {
        ignoreEveryone: true,
      });
      expect(mockChatService.generateChatResponse).toHaveBeenCalled();
    });
  });

  test("空のコンテンツは入力エラーContainerを返す", async () => {
    mockMessage.content = "<@123456789>";
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    expect(mockReply).toHaveBeenCalledTimes(1);
    const replyArg = lastCallArg(mockReply);
    expect(replyArg.flags).toBe(MessageFlags.IsComponentsV2);
    expect(replyArg.allowedMentions).toEqual({ parse: [], repliedUser: false });
    const container = toContainerJSON(replyArg);
    expect(container.accent_color).toBe(0xed4245); // RED
    expect(extractTextContents(container).join("\n")).toContain("## ⚠️ 入力エラー");
    expect(extractTextContents(container).join("\n")).toContain("メッセージを入力してください。");
    expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
  });

  test("投票だけの発言は、票数を除いた投票のテキストを入力にする", async () => {
    mockMessage.content = "<@123456789>";
    // discord.js は Discord が票数を送らなくても voteCount を 0 で埋める。
    mockMessage.poll = {
      question: { text: "賛成ですか？" },
      answers: new Collection([
        [1, { id: 1, text: "はい", emoji: null, voteCount: 0 }],
        [2, { id: 2, text: "いいえ", emoji: { id: null, name: "👎" }, voteCount: 0 }],
      ]),
      expiresTimestamp: Date.parse("2099-01-01T00:00:00.000Z"),
      allowMultiselect: false,
    };
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    expect(mockReply).not.toHaveBeenCalled();
    const input = (mockChatService.generateChatResponse as ReturnType<typeof mock>).mock
      .calls[0]?.[1] as { text: string };
    expect(input.text).toBe(
      ['[投票 "賛成ですか？" 締め切り 2099-01-01 09:00 JST]', "- はい", "- 👎 いいえ"].join("\n"),
    );
  });

  test("正常なメッセージに対してストリーミングレスポンスを生成する", async () => {
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    // 初期メッセージはComponents V2形式（停止ボタン付きSection）で送信される
    const initialSendArg = (mockSend as ReturnType<typeof mock>).mock.calls[0]?.[0] as
      | ComponentsV2CallArg
      | undefined;
    expect(initialSendArg?.flags).toBe(MessageFlags.IsComponentsV2);
    expect(initialSendArg?.allowedMentions).toEqual({ parse: [] });
    expect(initialSendArg && hasSection(toContainerJSON(initialSendArg))).toBe(true);

    // generateChatResponseが呼ばれる（parts は空配列）
    expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
      "guild-123",
      { text: "Hello", parts: [], authorLabel: "author-123 (@author-123)", rendersArtifacts: true },
      "msg-123",
      expect.anything(),
      expect.objectContaining({
        channelId: "channel-123",
        userId: "author-123",
        payer: { key: "test-default", source: "default" },
      }),
    );

    // 最終更新でComponents V2 Containerが設定され、Section（停止ボタン）は付かない
    expect(mockBotMessage.edit).toHaveBeenCalled();
    const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    expect(lastEditArg.flags).toBe(MessageFlags.IsComponentsV2);
    expect(hasSection(toContainerJSON(lastEditArg))).toBe(false);
  });

  test("AppErrorの場合は赤色ContainerでuserMessageを表示する", async () => {
    const error = new RateLimitError("Rate limited by API", 30);
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createFatalErrorChatResponseFn("", error),
    );
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    const replyArg = lastCallArg(mockReply);
    expect(replyArg.flags).toBe(MessageFlags.IsComponentsV2);
    expect(replyArg.allowedMentions).toEqual({ parse: [], repliedUser: false });
    const container = toContainerJSON(replyArg);
    expect(container.accent_color).toBe(0xed4245); // RED
    expect(extractTextContents(container).join("\n")).toContain(
      "リクエスト制限に達しました。30秒後に再度お試しください。",
    );
  });

  test("一般的なErrorの場合は赤色Containerで汎用メッセージを表示する", async () => {
    const error = new Error("Unknown error");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createFatalErrorChatResponseFn("", error),
    );
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    const replyArg = lastCallArg(mockReply);
    expect(replyArg.flags).toBe(MessageFlags.IsComponentsV2);
    expect(replyArg.allowedMentions).toEqual({ parse: [], repliedUser: false });
    const container = toContainerJSON(replyArg);
    expect(container.accent_color).toBe(0xed4245); // RED
    expect(extractTextContents(container).join("\n")).toContain(
      "予期しないエラーが発生しました。問題が続く場合は管理者にお問い合わせください。",
    );
  });

  test("返答の途中でスレッドが削除されても、失敗をログに残してエラーreplyを試みる", async () => {
    const consoleErrorSpy = spyOn(console, "error");
    consoleErrorSpy.mockClear();
    const fail = createFatalErrorChatResponseFn("", new Error("Unexpected failure"));
    const respond: ChatResponseFn = async (...args) => {
      mockMessage.channel = null as never;
      return fail(...args);
    };
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(respond);
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    const errorLogCall = consoleErrorSpy.mock.calls.find((call) =>
      String(call[0]).includes("Failed to generate response"),
    );
    expect(String(errorLogCall?.[0])).toContain('"channelId":"channel-123"');
    expect(extractTextContents(toContainerJSON(lastCallArg(mockReply))).join("\n")).toContain(
      "エラーID:",
    );
  });

  test("予期しないエラー時、エラーreplyにエラーIDが含まれ、ログに同じIDが渡る", async () => {
    const consoleErrorSpy = spyOn(console, "error");
    const error = new Error("Unexpected failure");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createFatalErrorChatResponseFn("", error),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    // console.error はspyOnの実装上、以前のテストの呼び出し履歴を引き継ぎうるため、
    // 最後に一致した呼び出し（＝このテストで実際に発生したもの）を採用する
    const errorLogCall = consoleErrorSpy.mock.calls.findLast((call) =>
      String(call[0]).includes("Failed to generate response"),
    );
    expect(errorLogCall).toBeDefined();
    const errorIdMatch = String(errorLogCall?.[0]).match(/"errorId":"([0-9a-f]{8})"/);
    expect(errorIdMatch).not.toBeNull();
    const errorId = errorIdMatch?.[1];

    // 失敗したログの行だけで、返答の元の発言とモデルの設定が分かる
    const logged = String(errorLogCall?.[0]);
    expect(logged).toContain('"channelId":"channel-123"');
    expect(logged).toContain(`"messageId":"${mockMessage.id}"`);
    expect(logged).toContain('"model":"test-model:fixture"');
    // 発言の本文はログに出さない
    expect(logged).not.toContain("Hello");

    // エラーreply本文の末尾に同じエラーIDが含まれる
    const replyArg = lastCallArg(mockReply);
    const replyText = extractTextContents(toContainerJSON(replyArg)).join("\n");
    expect(replyText).toContain(`エラーID: \`${errorId}\``);

    // 内部エラーメッセージ（error.message 等）がユーザーに漏れない
    expect(replyText).not.toContain("Unexpected failure");
  });

  test("カスタムAppErrorの場合は赤色ContainerでそのuserMessageを表示する", async () => {
    const error = new AppError("Technical message", "カスタムエラーメッセージ", 500);
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createFatalErrorChatResponseFn("", error),
    );
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    const replyArg = lastCallArg(mockReply);
    expect(replyArg.flags).toBe(MessageFlags.IsComponentsV2);
    expect(replyArg.allowedMentions).toEqual({ parse: [], repliedUser: false });
    const container = toContainerJSON(replyArg);
    expect(container.accent_color).toBe(0xed4245); // RED
    expect(extractTextContents(container).join("\n")).toContain("カスタムエラーメッセージ");
  });

  test("自動応答チャンネルで応答する", async () => {
    // メンションなし
    mockMessage.mentions.has.mockReturnValue(false);
    mockMessage.content = "Hello without mention";

    // 自動応答チャンネルに設定
    const mockGuildSettingsWithAutoReply = {
      allowedChannels: null,
      guildId: "guild-123",
      defaultModel: "test-model:fixture",
      imageModel: null,
      transcriptionModel: null,
      freeModelsOnly: false,
      showLlmDetails: true,
      autoReplyChannels: ["auto-reply-channel-id"],
      webSearchEnabled: false,
      reasoningDisplayEnabled: false,
      twitterExpandEnabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    (mockSettingsService.getGuildSettings as ReturnType<typeof mock>).mockResolvedValue(
      mockGuildSettingsWithAutoReply,
    );

    // チャンネルIDを自動応答チャンネルに設定
    mockMessage.channel.id = "auto-reply-channel-id";

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    expect(mockChatService.generateChatResponse).toHaveBeenCalled();
  });

  test.each([true, false])("許可外はメンション %p と自動応答の両方を拒否する", async (mention) => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    mockSettingsService.getGuildSettings = mock(async () => ({
      ...settings,
      allowedChannels: ["other"],
      autoReplyChannels: [mockMessage.channel.id],
    }));
    mockMessage.mentions.has.mockReturnValue(mention);
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    )(mockMessage as never);
    expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    expect(mockReply).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  test.each([
    ["parent", "parent", false],
    ["channel-123", "parent", false],
    ["parent", "channel-123", false],
    ["parent", "other", true],
  ] as const)(
    "スレッドは %s の許可で応答し親 ID を渡す (auto: %s, mention: %p)",
    async (allowed, autoReplyChannel, mention) => {
      const settings = await mockSettingsService.getGuildSettings("guild-123");
      mockSettingsService.getGuildSettings = mock(async () => ({
        ...settings,
        allowedChannels: [allowed],
        autoReplyChannels: [autoReplyChannel],
      }));
      Object.assign(mockMessage.channel, { isThread: () => true, parentId: "parent" });
      mockMessage.mentions.has.mockReturnValue(mention);
      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      )(mockMessage as never);
      expect(mockChatService.generateChatResponse).toHaveBeenCalledTimes(1);
      expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
        "guild-123",
        expect.anything(),
        mockMessage.id,
        expect.anything(),
        expect.objectContaining({ channelId: "channel-123", parentChannelId: "parent" }),
      );
    },
  );

  test("長文応答は複数メッセージに分割される", async () => {
    const longResponse = "a".repeat(10000);
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createMockChatResponseFn(longResponse),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    // 最初のメッセージはeditされる
    expect(mockBotMessage.edit).toHaveBeenCalled();

    // 追加メッセージがsendで送信される（長文の場合）
    const sendCalls = (mockSend as ReturnType<typeof mock>).mock.calls;
    // 最初のsendは「生成中...」、その後に追加メッセージ
    expect(sendCalls.length).toBeGreaterThanOrEqual(1);
  });

  test("長文応答(複数message)は非最終messageにも「ページ n/N」footerを表示する（旧embed挙動の復元）", async () => {
    const longResponse = "y".repeat(10000);
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createMockChatResponseFn(longResponse),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    // 複数messageに分割されていること
    const sendCalls = (mockSend as ReturnType<typeof mock>).mock.calls;
    expect(sendCalls.length).toBeGreaterThan(1);

    // 先頭message(mockBotMessage)の最終editにも「ページ 1/N」footerが付く
    // (旧実装ではLLM詳細と同様、最終messageのみにしかfooterが付かなかった)
    const message0FinalEdit = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    const message0Text = extractTextContents(toContainerJSON(message0FinalEdit)).join("\n");
    expect(message0Text).toMatch(/ページ 1\/\d+/);
  });

  test("日本語長文応答は、streaming途中を含む全send/edit payloadでUTF-8バイト内部制限に収まるよう分割される", async () => {
    // 文字数上限(3800字)だけで分割すると、日本語(約3bytes/字)は1 chunk ≈ 11.4KBになり、
    // 実測されたDiscordのUTF-8バイト内部制限(≈10.17KB)を超えてHTTP 413になる。
    // createMockStreamGenerator（時計を進めない）だとupdateStreamingMessagesが一度も走らず
    // 最終renderのeditしか検証できないため、createTimedStreamGeneratorで複数のstreamingサイクルを
    // 実際に発生させ、途中のeditも含めて検証する。
    setSystemTime(new Date(2020, 0, 1, 0, 0, 0));
    const longJapaneseResponse = "あ".repeat(12000);
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createTimedChatResponseFn(
        [
          { content: "あ".repeat(4000), advanceMs: 2100 },
          { content: "あ".repeat(4000), advanceMs: 2100 },
          { content: "あ".repeat(4000), advanceMs: 2100 },
        ],
        longJapaneseResponse,
      ),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    // 複数messageに分割されていること
    const sendCalls = (mockSend as ReturnType<typeof mock>).mock.calls;
    expect(sendCalls.length).toBeGreaterThan(1);

    // streaming途中のedit・最終renderのeditを含む全send/edit呼び出し(mock.calls全件)について、
    // 各payloadの「全TextDisplay(Section内の子も含む)の合計」が文字数3800以下 かつ
    // UTF-8バイト数9000以下であること（Discordの制限は per-component ではなく
    // 1 message の全TextDisplay合計にかかるため、個別ではなく合計で検証する）
    const textEncoder = new TextEncoder();
    const allSendArgs = sendCalls.map((c) => c[0] as ComponentsV2CallArg);
    const allEditArgs = (mockBotMessage.edit as ReturnType<typeof mock>).mock.calls.map(
      (c) => c[0] as ComponentsV2CallArg,
    );
    const allExtraEditArgs = extraBotMessages.flatMap((m) =>
      (m.edit as ReturnType<typeof mock>).mock.calls.map((c) => c[0] as ComponentsV2CallArg),
    );

    expect(allEditArgs.length).toBeGreaterThan(1); // streaming途中editが実際に発生していること

    for (const payload of [...allSendArgs, ...allEditArgs, ...allExtraEditArgs]) {
      const container = toContainerJSON(payload);
      const allText = extractTextContents(container).join("");
      expect(allText.length).toBeLessThanOrEqual(3800);
      expect(textEncoder.encode(allText).length).toBeLessThanOrEqual(9000);
    }
  });

  describe("マルチモーダル入力", () => {
    test("pairs each downloaded emoji image with its name and omits the label when download fails", async () => {
      mockMessage.content =
        "<@123456789> <:one:1> <a:one:1> <:two:2> <:three:3> <:four:4> <:five:5> <:six:6>";
      mockModelService.isMultimodalCapable = mock(async () => true);
      mockFetch.mockImplementation(async (url: URL) => {
        const id = Number(url.pathname.split("/").at(-1)?.split(".")[0]);
        if (id === 2) return new Response(null, { status: 404 });
        return new Response(new Uint8Array([id]), { headers: { "content-type": "image/webp" } });
      });
      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      )(mockMessage as never);
      const input = (mockChatService.generateChatResponse as ReturnType<typeof mock>).mock
        .calls[0]?.[1];
      expect(input.text).toBe(":one: :one: :two: :three: :four: :five: :six:");
      expect(input.parts).toEqual([
        { type: "text", text: "[絵文字 :one: の画像]" },
        { type: "image_url", image_url: { url: "data:image/webp;base64,AQ==" } },
        { type: "text", text: "[絵文字 :three: の画像]" },
        { type: "image_url", image_url: { url: "data:image/webp;base64,Aw==" } },
        { type: "text", text: "[絵文字 :four: の画像]" },
        { type: "image_url", image_url: { url: "data:image/webp;base64,BA==" } },
        { type: "text", text: "[絵文字 :five: の画像]" },
        { type: "image_url", image_url: { url: "data:image/webp;base64,BQ==" } },
      ]);
      expect(mockFetch.mock.calls.map(([url]) => String(url))).toEqual(
        [1, 2, 3, 4, 5].map((id) => `https://cdn.discordapp.com/emojis/${id}.webp`),
      );
    });
    test.each([true, false, null])(
      "accepts a sticker-only mention and sends an image only for known support (%s)",
      async (capable) => {
        mockMessage.content = "<@123456789>";
        mockMessage.stickers = new Collection([
          ["100", { id: "100", name: "手を振る", format: StickerFormatType.PNG }],
        ]);
        mockModelService.isMultimodalCapable = mock(async () => capable);
        mockFetch.mockImplementation(
          async () =>
            new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }),
        );
        await createMessageCreateHandler(
          mockChatService,
          mockSettingsService,
          mockModelService,
          createMockApiKeyService(),
        )(mockMessage as never);
        expect(mockReply).not.toHaveBeenCalled();
        expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
          "guild-123",
          expect.objectContaining({
            text: '[スタンプ "手を振る"]',
            parts: capable
              ? [
                  { type: "text", text: '[スタンプ "手を振る" の画像]' },
                  { type: "image_url", image_url: { url: "data:image/png;base64,AQ==" } },
                ]
              : [],
          }),
          "msg-123",
          expect.anything(),
          expect.anything(),
        );
        expect(mockFetch).toHaveBeenCalledTimes(capable ? 1 : 0);
      },
    );

    test("refetches a delayed GIF embed once and sends the proxy thumbnail", async () => {
      const wait = spyOn(Bun, "sleep").mockResolvedValueOnce(undefined);
      try {
        mockMessage.content = "<@123456789> https://media.tenor.com/gif";
        const proxy = "https://images-ext-1.discordapp.net/thumbnail.gif";
        const fetchMessage = mock(async () => ({
          embeds: [
            {
              toJSON: () => ({
                type: "gifv",
                provider: { name: "Tenor" },
                thumbnail: { proxy_url: proxy },
              }),
            },
          ],
        }));
        mockMessage.channel.messages = { fetch: fetchMessage };
        mockModelService.isMultimodalCapable = mock(async () => true);
        mockFetch.mockImplementation(
          async () =>
            new Response(new Uint8Array([1]), { headers: { "content-type": "image/gif" } }),
        );
        await createMessageCreateHandler(
          mockChatService,
          mockSettingsService,
          mockModelService,
          createMockApiKeyService(),
        )(mockMessage as never);
        expect(wait).toHaveBeenCalledWith(1_500);
        expect(fetchMessage).toHaveBeenCalledTimes(1);
        expect(fetchMessage).toHaveBeenCalledWith({
          message: "msg-123",
          force: true,
          cache: false,
        });
        expect(String(mockFetch.mock.calls[0]?.[0])).toBe(proxy);
        expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
          "guild-123",
          expect.objectContaining({
            text: expect.stringContaining('[GIF "Tenor"]'),
            parts: [
              { type: "text", text: '[GIF "Tenor" の画像]' },
              { type: "image_url", image_url: { url: "data:image/gif;base64,AQ==" } },
            ],
          }),
          "msg-123",
          expect.anything(),
          expect.anything(),
        );
      } finally {
        wait.mockRestore();
      }
    });

    test.each(["https://tenor.com.example.invalid/gif", "https://example.org/gif"])(
      "does not wait for an embed on an unrelated host: %s",
      async (url) => {
        const fetchMessage = mock(async () => ({ embeds: [] }));
        mockMessage.content = `<@123456789> ${url}`;
        mockMessage.channel.messages = { fetch: fetchMessage };
        await createMessageCreateHandler(
          mockChatService,
          mockSettingsService,
          mockModelService,
          createMockApiKeyService(),
        )(mockMessage as never);
        expect(fetchMessage).not.toHaveBeenCalled();
        expect(mockChatService.generateChatResponse).toHaveBeenCalled();
      },
    );

    test("shows the model error without starting a generation", async () => {
      const resolve = mockSettingsService.resolveSettings;
      mockSettingsService.resolveSettings = mock(async (...args: Parameters<typeof resolve>) => ({
        ...(await resolve(...args)),
        modelError: "利用できないモデルです",
      }));
      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);
      expect(extractTextContents(toContainerJSON(lastCallArg(mockReply))).join("\n")).toContain(
        "利用できないモデルです",
      );
      expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    });

    test("画像添付 + マルチモーダル対応モデル → parts に image_url を含めて chatService を呼ぶ", async () => {
      mockMessage.attachments = makeAttachments([
        {
          id: "1",
          name: "photo.png",
          url: "https://cdn.discord.test/photo.png",
          contentType: "image/png",
        },
      ]);
      (mockModelService.isMultimodalCapable as ReturnType<typeof mock>).mockResolvedValueOnce(true);
      const resolved = {
        model: { value: "inherited/image-model", source: "parent_channel" as const },
        imageModel: null,
        llmParams: {},
        systemPrompt: null,
      };
      Object.assign(mockMessage.channel, { isThread: () => true, parentId: "parent" });
      mockSettingsService.resolveSettings = mock(async () => resolved);

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      expect(mockSettingsService.resolveSettings).toHaveBeenCalledWith(
        expect.anything(),
        {
          channelId: "channel-123",
          parentChannelId: "parent",
          userId: "author-123",
          keySource: "default",
        },
        mockModelService,
      );
      expect(mockModelService.getModelName).toHaveBeenCalledWith("inherited/image-model");
      expect(mockModelService.isMultimodalCapable).toHaveBeenCalledWith(
        "inherited/image-model",
        "image",
      );
      expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
        "guild-123",
        {
          text: "Hello",
          parts: [{ type: "image_url", image_url: { url: "https://cdn.discord.test/photo.png" } }],
          authorLabel: "author-123 (@author-123)",
          rendersArtifacts: true,
        },
        "msg-123",
        expect.anything(),
        expect.objectContaining({
          channelId: "channel-123",
          parentChannelId: "parent",
          userId: "author-123",
          payer: { key: "test-default", source: "default" },
          settings: expect.objectContaining({ resolved }),
        }),
      );
    });

    test("画像添付 + 非対応モデル (isMultimodalCapable=false) → 警告を返し chatService 未呼び出し", async () => {
      mockMessage.attachments = makeAttachments([
        {
          id: "1",
          name: "photo.png",
          url: "https://cdn.discord.test/photo.png",
          contentType: "image/png",
        },
      ]);
      (mockModelService.isMultimodalCapable as ReturnType<typeof mock>).mockResolvedValueOnce(
        false,
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      expect(mockReply).toHaveBeenCalled();
      const replyArg = lastCallArg(mockReply);
      expect(replyArg.flags).toBe(MessageFlags.IsComponentsV2);
      expect(extractTextContents(toContainerJSON(replyArg)).length).toBeGreaterThan(0);
      expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    });

    test("画像添付 + isMultimodalCapable=null (判定不能) → 透過して chatService を呼ぶ", async () => {
      mockMessage.attachments = makeAttachments([
        {
          id: "1",
          name: "photo.png",
          url: "https://cdn.discord.test/photo.png",
          contentType: "image/png",
        },
      ]);
      (mockModelService.isMultimodalCapable as ReturnType<typeof mock>).mockResolvedValueOnce(null);

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      expect(mockChatService.generateChatResponse).toHaveBeenCalled();
    });

    test.each([
      [true, true],
      [null, true],
      [false, false],
    ])(
      "動画添付 + isMultimodalCapable=%p → chatService の呼び出しは %p",
      async (capable, called) => {
        mockMessage.attachments = makeAttachments([
          {
            id: "1",
            name: "clip.mp4",
            url: "https://cdn.discordapp.com/attachments/1/clip.mp4",
            contentType: "video/mp4",
          },
        ]);
        mockFetch.mockResolvedValueOnce(
          new Response(new Uint8Array([1]), { headers: { "content-type": "video/mp4" } }),
        );
        const isCapable = mock(async () => capable);
        mockModelService.isMultimodalCapable = isCapable;

        const handler = createMessageCreateHandler(
          mockChatService,
          mockSettingsService,
          mockModelService,
          createMockApiKeyService(),
        );

        await handler(mockMessage as never);

        expect(isCapable.mock.calls as unknown[]).toEqual([[expect.any(String), "video"]]);
        const generate = mockChatService.generateChatResponse as ReturnType<typeof mock>;
        if (called) {
          expect(generate.mock.calls[0]?.[1].parts).toEqual([
            { type: "video_url", video_url: { url: "data:video/mp4;base64,AQ==" } },
          ]);
        } else {
          expect(generate).not.toHaveBeenCalled();
          const text = extractTextContents(toContainerJSON(lastCallArg(mockReply))).join("\n");
          expect(text).toContain("モデル非対応");
          expect(text).toContain("動画入力に対応していません");
        }
      },
    );

    test("PDF 添付 → fetch して data URL 化、モデル判定なしで chatService を呼ぶ", async () => {
      mockMessage.attachments = makeAttachments([
        {
          id: "1",
          name: "spec.pdf",
          url: "https://cdn.discord.test/spec.pdf",
          contentType: "application/pdf",
          size: 3,
        },
      ]);
      mockFetch.mockResolvedValueOnce({
        ok: true,
        arrayBuffer: () =>
          Promise.resolve(new Uint8Array([0x50, 0x44, 0x46]).buffer satisfies ArrayBuffer),
      });

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      expect(mockFetch.mock.calls[0]?.[0]).toBe("https://cdn.discord.test/spec.pdf");
      expect(mockModelService.isMultimodalCapable).not.toHaveBeenCalled();
      expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
        "guild-123",
        {
          text: "Hello",
          parts: [
            {
              type: "file",
              file: { filename: "spec.pdf", file_data: "data:application/pdf;base64,UERG" },
            },
          ],
          authorLabel: "author-123 (@author-123)",
          rendersArtifacts: true,
        },
        "msg-123",
        expect.anything(),
        expect.objectContaining({
          channelId: "channel-123",
          userId: "author-123",
          payer: { key: "test-default", source: "default" },
        }),
      );
    });

    test("PDF fetch 失敗時は FETCH_FAILED 警告（文言含む）を返し chatService 未呼び出し", async () => {
      mockMessage.attachments = makeAttachments([
        {
          id: "1",
          name: "expired.pdf",
          url: "https://cdn.discord.test/expired.pdf",
          contentType: "application/pdf",
        },
      ]);
      mockFetch.mockRejectedValueOnce(new Error("network down"));

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      expect(mockReply).toHaveBeenCalled();
      const replyArg = lastCallArg(mockReply);
      const text = extractTextContents(toContainerJSON(replyArg)).join("\n");
      expect(text).toContain("添付ファイルエラー");
      expect(text).toContain("ファイルの取得に失敗しました");
      expect(text).toContain("expired.pdf");
      expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    });

    test("FILE_TOO_LARGE: PDF サイズが上限超過 → 警告 (文言含む) を返し chatService 未呼び出し", async () => {
      const oversized: Parameters<typeof makeAttachments>[0] = [
        {
          id: "1",
          name: "huge.pdf",
          url: "https://cdn.discord.test/huge.pdf",
          contentType: "application/pdf",
        },
      ];
      mockMessage.attachments = makeAttachments(oversized);
      // size を直接書き換え（makeAttachments のデフォルトは小さい）
      const attachment = mockMessage.attachments.first();
      if (attachment) {
        (attachment as unknown as { size: number }).size = 21 * 1024 * 1024;
      }

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      expect(mockReply).toHaveBeenCalled();
      const replyArg = lastCallArg(mockReply);
      const text = extractTextContents(toContainerJSON(replyArg)).join("\n");
      expect(text).toContain("添付ファイルエラー");
      expect(text).toContain("PDF と動画のサイズ上限");
      expect(text).toContain("20MB");
      expect(text).toContain("40MB");
      expect(text).toContain("huge.pdf");
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    });

    test("UNSUPPORTED_MIME 添付 → 警告を返し chatService 未呼び出し", async () => {
      mockMessage.attachments = makeAttachments([
        {
          id: "1",
          name: "data.csv",
          url: "https://cdn.discord.test/data.csv",
          contentType: "text/csv",
        },
      ]);

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      expect(mockReply).toHaveBeenCalled();
      expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    });

    test("MISSING_MIME 添付 (contentType: null) → 警告を返し chatService 未呼び出し", async () => {
      mockMessage.attachments = makeAttachments([
        {
          id: "1",
          name: "unknown.bin",
          url: "https://cdn.discord.test/unknown.bin",
          contentType: null,
        },
      ]);

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      expect(mockReply).toHaveBeenCalled();
      expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
    });

    test("テキスト空 + 画像添付 → 早期 return せず chatService を text='' で呼ぶ (default prompt は chatService 側で補う)", async () => {
      mockMessage.content = "<@123456789>";
      mockMessage.attachments = makeAttachments([
        {
          id: "1",
          name: "photo.png",
          url: "https://cdn.discord.test/photo.png",
          contentType: "image/png",
        },
      ]);
      (mockModelService.isMultimodalCapable as ReturnType<typeof mock>).mockResolvedValueOnce(true);

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      // messageCreate は text="" のまま chatService に渡す。
      // default prompt 補完は chatService.buildChatRequest の責務 (chatService.test.ts で検証)
      expect(mockChatService.generateChatResponse).toHaveBeenCalledWith(
        "guild-123",
        {
          text: "",
          parts: [{ type: "image_url", image_url: { url: "https://cdn.discord.test/photo.png" } }],
          authorLabel: "author-123 (@author-123)",
          rendersArtifacts: true,
        },
        "msg-123",
        expect.anything(),
        expect.objectContaining({
          channelId: "channel-123",
          userId: "author-123",
          payer: { key: "test-default", source: "default" },
        }),
      );
    });
  });

  test("停止（cancelled）の場合は停止メッセージをComponents V2で表示する", async () => {
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createCancelledChatResponseFn(),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    // 停止（cancelled）の場合はreplyではなくeditでComponents V2形式の停止メッセージを表示、Sectionは無い
    const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    expect(lastEditArg.flags).toBe(MessageFlags.IsComponentsV2);
    const container = toContainerJSON(lastEditArg);
    expect(hasSection(container)).toBe(false);
    expect(extractTextContents(container).join("\n")).toContain("🛑 Stopped |");
  });

  test("shutdown cancellation renders restart-stopped before finalizing the record as stopped", async () => {
    // Shutdown begins while the reply is generating, after the initial message was sent.
    const closingService = { ...mockChatService, isClosing: false };
    mockChatService = closingService;
    const cancelled = createCancelledChatResponseFn("partial");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => {
        closingService.isClosing = true;
        return cancelled(...args);
      },
    );
    const finalize = mock(async () => {
      const container = toContainerJSON(
        lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>),
      );
      expect(extractTextContents(container).at(-1)).toMatch(
        /^🛑 Stopped by restart \| \d+(\.\d+)?s \| 7字$/u,
      );
      return true;
    });
    const replyRecordService = {
      deletePendingWithoutPages: mock(async () => true),
      createPending: mock(async () => true),
      appendPage: mock(async () => ({ recorded: true, finalized: false })),
      finalize,
      removePage: mock(async () => true),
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
    } satisfies IReplyRecordService;
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        replyRecordService,
      },
    )(mockMessage as never);
    expect(finalize).toHaveBeenCalledWith("msg-123", "stopped", 1, "test-model:fixture");
  });

  test("does not send the initial message once shutdown has begun", async () => {
    mockChatService = { ...mockChatService, isClosing: true };
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    )(mockMessage as never);
    expect(mockMessage.channel.send).not.toHaveBeenCalled();
    expect(mockChatService.generateChatResponse).not.toHaveBeenCalled();
  });

  test("Web 検索を外して答え直した回答は、footer にその旨を出す", async () => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    settings.showLlmDetails = false;
    const answer = createMockChatResponseFn("answer", "length");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await answer(...args)),
        webSearchSkipped: true,
      }),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const texts = extractTextContents(
      toContainerJSON(lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>)),
    ).join("\n");
    expect(texts).toContain("Web 検索に失敗したため、検索なしで回答しました");
    expect(texts).toContain("最大出力長");
  });

  function messageRefWindow(): ConversationWindowService {
    const context: ConversationWindowContext = {
      messages: [],
      sessionId: "session",
      windowStartMessageId: "100",
      toolContext: {
        shownMessageBody: () => ({ error: "message_ref_not_shown" }),
        resolveMessageRef: (ref) => (ref === "m12" ? "100" : undefined),
        describeMessageRef: (ref) =>
          ref === "m12"
            ? {
                messageId: "100",
                channelId: "earlier-channel",
                author: "Alice",
                kind: "user",
              }
            : undefined,
        readEarlierMessages: async () => "",
        viewAttachment: async () => "",
      },
    };
    return { build: mock(async () => context) } as unknown as ConversationWindowService;
  }

  test.each(["final", "stopped", "error"] as const)(
    "links refs before splitting a %s reply and preserves raw received counts",
    async (status) => {
      const raw = `${"あ".repeat(2900)} [m12] [current] trailing`;
      mockMessage.author.username = "bob";
      mockMessage.author.globalName = "Bob";
      const response =
        status === "final"
          ? createMockChatResponseFn(raw)
          : status === "stopped"
            ? createCancelledChatResponseFn(raw)
            : createFatalErrorChatResponseFn(raw, new Error("failed"));
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        response,
      );
      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        {
          conversationWindow: messageRefWindow(),
        },
      )(mockMessage as never);
      const pages = [mockBotMessage, ...extraBotMessages].map((message) =>
        extractTextContents(toContainerJSON(lastCallArg(message.edit))).join("\n"),
      );
      expect(pages.join("\n")).toContain(
        "[Alice の発言](https://discord.com/channels/guild-123/earlier-channel/100)",
      );
      expect(pages.join("\n")).toContain(
        "[Bob の発言](https://discord.com/channels/guild-123/channel-123/msg-123)",
      );
      expect(pages.join("\n")).not.toContain("[m12]");
      expect(pages.join("\n")).not.toContain("[current]");
      if (status === "stopped") expect(pages.at(-1)).toContain(`${raw.length}字`);
    },
  );

  test("continues a streaming page when later prose shortens a link on a fixed page", async () => {
    const raw = `[m12] ${"0123456789".repeat(430)}`;
    const fullText = `${raw} Alice`;
    let fixedPage: string[] = [];
    let originalTail: string | undefined;
    let updatedTail: string | undefined;
    let stageText: string | undefined;
    let fixedPageEditCount = 0;
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (_guild, _input, _id, updater: IToolLoopUpdater): Promise<ToolLoopOutcome> => {
        setSystemTime(Date.now() + 2100);
        await updater.stageContent(raw);
        fixedPage = extractTextContents(toContainerJSON(lastCallArg(mockBotMessage.edit)));
        originalTail = extractTextContents(toContainerJSON(lastCallArg(mockSend)))[0];

        setSystemTime(Date.now() + 2100);
        await updater.stageContent(fullText);
        updatedTail = extractTextContents(
          toContainerJSON(lastCallArg(extraBotMessages[0].edit)),
        )[0];
        stageText = (updater as IToolLoopUpdater & { text: string }).text;
        fixedPageEditCount = mockBotMessage.edit.mock.calls.length;
        return { status: "final", text: fullText, finishReason: "stop", history: [] };
      },
    );
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        conversationWindow: messageRefWindow(),
      },
    )(mockMessage as never);
    expect(fixedPage.join("\n")).toContain(
      "[Alice の発言](https://discord.com/channels/guild-123/earlier-channel/100)",
    );
    expect(fixedPageEditCount).toBe(1);
    expect(originalTail).toBeDefined();
    expect(updatedTail).toBe(`${originalTail} Alice`);
    expect(stageText).toBe(fullText);
    expect(
      extractTextContents(toContainerJSON(lastCallArg(mockBotMessage.edit))).join("\n"),
    ).toContain("[発言](https://discord.com/channels/guild-123/earlier-channel/100)");
  });

  test("threads the transform into streaming and leaves the staged model output raw", async () => {
    const raw = "[m12] [current]";
    mockMessage.author.globalName = "Bob";
    let streaming: string | undefined;
    let stagedText: string | undefined;
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (_guild, _input, _id, updater: IToolLoopUpdater): Promise<ToolLoopOutcome> => {
        setSystemTime(Date.now() + 2100);
        await updater.stageContent(raw);
        streaming = extractTextContents(toContainerJSON(lastCallArg(mockBotMessage.edit))).join(
          "\n",
        );
        stagedText = (updater as IToolLoopUpdater & { text: string }).text;
        return { status: "final", text: raw, finishReason: "stop", history: [] };
      },
    );
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        conversationWindow: messageRefWindow(),
      },
    )(mockMessage as never);
    expect(mockChatService.generateChatResponse).toHaveBeenCalledTimes(1);
    expect(streaming).toContain(
      "[Alice の発言](https://discord.com/channels/guild-123/earlier-channel/100)",
    );
    expect(streaming).toContain(
      "[Bob の発言](https://discord.com/channels/guild-123/channel-123/msg-123)",
    );
    expect(stagedText).toBe(raw);
  });

  test("converts a completed shortcode in streaming and final output using the supplied emoji names", async () => {
    if (!mockMessage.guild?.members?.me) throw new Error("guild member missing");
    mockMessage.guild.members.me.roles = { cache: new Set() };
    mockMessage.guild.emojis = {
      fetch: mock(async () => [{ id: "101", name: "okay", _roles: [] }]),
    };
    let partial = "";
    let completed = "";
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (
        _guild,
        _input: ChatUserInput,
        _id,
        updater: IToolLoopUpdater,
      ): Promise<ToolLoopOutcome> => {
        setSystemTime(Date.now() + 2100);
        await updater.stageContent("Great :okay");
        partial = extractTextContents(toContainerJSON(lastCallArg(mockBotMessage.edit))).join("\n");
        setSystemTime(Date.now() + 2100);
        await updater.stageContent("Great :okay:");
        completed = extractTextContents(toContainerJSON(lastCallArg(mockBotMessage.edit))).join(
          "\n",
        );
        return { status: "final", text: "Great :okay:", finishReason: "stop", history: [] };
      },
    );
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    )(mockMessage as never);
    expect(
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mock.calls[0]?.[1],
    ).toMatchObject({ customEmojiNames: ["okay"] });
    expect(partial).toContain("Great :okay");
    expect(partial).not.toContain("<:okay:101>");
    expect(completed).toContain("Great <:okay:101>");
    expect(
      extractTextContents(toContainerJSON(lastCallArg(mockBotMessage.edit))).join("\n"),
    ).toContain("Great <:okay:101>");
  });

  test("a shortcode inside TeX stays TeX, and the prose around it is still converted", async () => {
    if (!mockMessage.guild?.members?.me) throw new Error("guild member missing");
    mockMessage.guild.members.me.roles = { cache: new Set() };
    mockMessage.guild.emojis = {
      fetch: mock(async () => [{ id: "101", name: "okay", _roles: [] }]),
    };
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createMockChatResponseFn("Great :okay:\n$$a :okay: b$$"),
    );
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    )(mockMessage as never);
    const final = JSON.stringify(toContainerJSON(lastCallArg(mockBotMessage.edit)));
    expect(final).toContain("Great <:okay:101>");
    expect(final).toContain('"description":"a :okay: b"');
    expect(final).toContain("attachment://math_msg-123_1.png");
  });

  test("history disabled leaves refs as written even when a window service is available", async () => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    settings.historyEnabled = false;
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createMockChatResponseFn("[m12] [current]"),
    );
    const window = messageRefWindow();
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        conversationWindow: window,
      },
    )(mockMessage as never);
    expect(window.build).not.toHaveBeenCalled();
    expect(
      extractTextContents(toContainerJSON(lastCallArg(mockBotMessage.edit))).join("\n"),
    ).toContain("[m12] [current]");
  });

  test.each([false, true])("links reasoning text and its full file (long=%s)", async (long) => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    settings.reasoningDisplayEnabled = true;
    const rawReasoning = `[m12] ${long ? "考".repeat(6000) : "考えた内容"} [m12]`;
    const response = createMockChatResponseFn("answer");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await response(...args)),
        reasoningText: rawReasoning,
      }),
    );
    await createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      {
        conversationWindow: messageRefWindow(),
      },
    )(mockMessage as never);
    const payload = lastCallArg(mockBotMessage.edit);
    const reasoning = reasoningItemOf(toContainerJSON(payload))?.components[0];
    const link = "[Alice の発言](https://discord.com/channels/guild-123/earlier-channel/100)";
    expect(reasoning?.content).toContain(link);
    expect(reasoning?.content).not.toContain("[m12]");
    if (long) {
      const file = payload.files?.[0] as { attachment: Buffer };
      expect(file.attachment.toString("utf8")).toContain(`${link} ${"考".repeat(6000)} ${link}`);
    } else expect(payload.files).toBeUndefined();
  });

  test("推論表示が有効なら、1 ページ目の回答の前に閉じた Collapsible の推論を同じ Container に入れる", async () => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    settings.reasoningDisplayEnabled = true;
    settings.showLlmDetails = false;
    const answer = createMockChatResponseFn("answer");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await answer(...args)),
        model: "provider/model-id",
        reasoningText: "考えた内容",
      }),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const payload = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    expect(payload.components).toHaveLength(1);
    expect(reasoningItemOf(toContainerJSON(payload))).toEqual({
      label: "推論",
      components: [{ type: ComponentType.TextDisplay, content: "考えた内容" }],
    });
    expect(payload.files).toBeUndefined();
  });

  test("ルーターのモデルでは、最終描画の見出しを実際に答えたモデルの名前にする", async () => {
    const answer = createMockChatResponseFn("answer");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await answer(...args)),
        model: "provider/answered-model",
      }),
    );
    (mockModelService.getModelName as ReturnType<typeof mock>).mockImplementation(
      async (id: string) => (id === "provider/answered-model" ? "Answered Model" : "Router"),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const texts = extractTextContents(
      toContainerJSON(lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>)),
    );
    expect(texts[0]).toContain("Answered Model");
    expect(texts[0]).not.toContain("Router");
  });

  test("モデル一覧の取得が時間切れでも、ID を見出しに出して返答する", async () => {
    const llmClient = {
      listModelsWithPricing: mock(() =>
        Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
      ),
    } as unknown as ILLMClient;

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      new ModelService(llmClient),
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    expect(mockChatService.generateChatResponse).toHaveBeenCalledTimes(1);
    const texts = extractTextContents(
      toContainerJSON(lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>)),
    );
    expect(texts[0]).toContain("test-model:fixture");
  });

  test("答えたモデルの名前が取れなくても、ID を見出しに出して返答を完了する", async () => {
    const answer = createMockChatResponseFn("answer");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await answer(...args)),
        model: "provider/answered-model",
      }),
    );
    (mockModelService.getModelName as ReturnType<typeof mock>).mockImplementation(
      async (id: string) => {
        if (id === "provider/answered-model") throw new Error("network");
        return "Router";
      },
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const texts = extractTextContents(
      toContainerJSON(lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>)),
    );
    expect(texts[0]).toContain("provider/answered-model");
    expect(texts.join("\n")).toContain("answer");
  });

  test("長い推論は 1 ページ目で切り、全文を reasoning.md として添える", async () => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    settings.reasoningDisplayEnabled = true;
    settings.showLlmDetails = false;
    const longReasoning = "考".repeat(6000);
    const answer = createMockChatResponseFn("answer");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await answer(...args)),
        model: "provider/model-id",
        reasoningText: longReasoning,
      }),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const payload = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    expect(reasoningItemOf(toContainerJSON(payload))).toMatchObject({
      description: "長いため途中までです。全文は reasoning.md にあります。",
      components: [
        { type: ComponentType.TextDisplay, content: expect.stringMatching(/^考+…$/u) },
        { type: ComponentType.File, file: { url: "attachment://reasoning.md" } },
      ],
    });
    const attachment = payload.files?.[0] as { name?: string; attachment?: Buffer } | undefined;
    expect(attachment?.name).toBe("reasoning.md");
    expect(attachment?.attachment?.toString("utf8")).toBe(`provider/model-id\n\n${longReasoning}`);
  });

  test("長い回答でも 1 ページ目に推論が入る余地を残す", async () => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    settings.reasoningDisplayEnabled = true;
    settings.showLlmDetails = false;
    const answer = createMockChatResponseFn("x".repeat(8000));
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await answer(...args)),
        reasoningText: "考えた内容",
      }),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const firstPage = (mockBotMessage.edit as ReturnType<typeof mock>).mock.calls
      .map((call) => toContainerJSON(call[0]))
      .find((container) => container.components.some((c) => c.id === REASONING_COMPONENT_ID));
    const inside = reasoningItemOf(firstPage)?.components ?? [];
    expect(inside).toMatchObject([{ content: "考えた内容" }]);
    const texts = [...(firstPage?.components ?? []), ...inside]
      .map((c) => (c as { content?: string }).content)
      .filter((content): content is string => typeof content === "string");
    expect(texts.join("").length).toBeLessThanOrEqual(MAX_TOTAL_CHARS_PER_MESSAGE);
    expect(new TextEncoder().encode(texts.join("")).length).toBeLessThanOrEqual(
      MAX_TOTAL_BYTES_PER_MESSAGE,
    );
  });

  test.each([
    ["display disabled", false, "reasoning text"],
    ["display text empty", true, ""],
  ] as const)("does not attach reasoning when %s", async (_label, enabled, reasoningText) => {
    const settings = await mockSettingsService.getGuildSettings("guild-123");
    settings.reasoningDisplayEnabled = enabled;
    const answer = createMockChatResponseFn("answer");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await answer(...args)),
        reasoningText,
      }),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const payload = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    expect(payload.files).toBeUndefined();
    expect(
      toContainerJSON(payload).components.some(
        (component) => component.id === REASONING_COMPONENT_ID,
      ),
    ).toBe(false);
  });

  test.each(["stopped", "error"] as const)(
    "does not attach reasoning to a %s reply",
    async (status) => {
      const settings = await mockSettingsService.getGuildSettings("guild-123");
      settings.reasoningDisplayEnabled = true;
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        status === "stopped"
          ? createCancelledChatResponseFn("partial")
          : createFatalErrorChatResponseFn("partial", new Error("failed")),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      const payload = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
      expect(payload.files).toBeUndefined();
      expect(
        toContainerJSON(payload).components.some(
          (component) => component.id === REASONING_COMPONENT_ID,
        ),
      ).toBe(false);
    },
  );

  test("Web 検索した応答は本文の後ろに検索結果のリンクを閉じて付け、検索語と参照 URL をログに出す", async () => {
    const infoSpy = spyOn(console, "info").mockImplementation(() => {});
    const answer = createMockChatResponseFn("2026年8月20日です。");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await answer(...args)),
        usage: {
          prompt_tokens: 1,
          completion_tokens: 2,
          total_tokens: 3,
          server_tool_use_details: { web_search_requests: 1 },
        },
        webSearch: {
          calls: [{ query: "Bun v1.4.0", sources: ["https://bun.com/blog/bun-v1.4"] }],
          results: [{ url: "https://bun.com/blog/bun-v1.4", title: "Bun 1.4" }],
        },
        webFetches: [
          { host: "bun.com", status: "completed", httpStatus: 200 },
          { host: "x.com", status: "incomplete" },
        ],
      }),
    );
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
      { webSearchEngine: "perplexity" },
    );

    await handler(mockMessage as never);

    const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    const container = toContainerJSON(lastEditArg);
    const texts = extractTextContents(container);
    const text = texts.join("\n");
    expect(texts).toContain("2026年8月20日です。");
    expect(searchLinksItemOf(container)).toEqual({
      label: "検索結果 1 件",
      components: [{ type: 10, content: "- [Bun 1.4 (bun.com)](<https://bun.com/blog/bun-v1.4>)" }],
    });
    expect(text).toContain("Searches: 1 (perplexity)");
    expect(text).toContain("Fetches: 1");
    const logged = infoSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain("Web search");
    expect(logged).toContain("Bun v1.4.0");
    expect(logged).toContain("https://bun.com/blog/bun-v1.4");
  });

  test("code block の途中で打ち切られた回答は、閉じて送り、検索結果のリンクを別に付ける", async () => {
    const answer = createMockChatResponseFn("```ts\nconst a = 1;", "length");
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await answer(...args)),
        webSearch: { calls: [], results: [{ url: "https://a.test/", title: "A" }] },
      }),
    );
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    await handler(mockMessage as never);

    const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    const container = toContainerJSON(lastEditArg);
    expect(extractTextContents(container)).toContain("```ts\nconst a = 1;\n```");
    expect(searchLinksItemOf(container)?.components).toEqual([
      { type: 10, content: "- [A (a.test)](<https://a.test/>)" },
    ]);
  });

  test("最終描画で、回答の --- だけの行は divider 付きの Separator になり、テキストに残らない", async () => {
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createMockChatResponseFn("前半\n\n---\n\n後半"),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const container = toContainerJSON(lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>));
    const bodySeparators = container.components.filter((c) => c.type === 14 && c.divider !== false);
    expect(bodySeparators).toHaveLength(1);
    const texts = extractTextContents(container);
    expect(texts.some((t) => /^\s*---\s*$/mu.test(t))).toBe(false);
    expect(texts.join("\n")).toContain("前半");
    expect(texts.join("\n")).toContain("後半");
  });

  test("停止（cancelled）時、受信済みテキストがあればfooterに受信文字数を含める", async () => {
    const partialText = "partial😀"; // コードポイント数 8（UTF-16 コードユニット数だと 9）
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createCancelledChatResponseFn(partialText),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    const container = toContainerJSON(lastEditArg);
    const text = extractTextContents(container).join("\n");
    // コードポイント数で数える（UTF-16 の `partialText.length` は 9 になる）
    expect(text).toContain(`${Array.from(partialText).length}字`);
    expect(text).not.toContain(`${partialText.length}字`);
    expect(text).not.toContain("Tokens");
  });

  describe("最終描画: preamble commit + 最終ターンの合成、finishReason 注記", () => {
    test("tool_calls preamble が commit 済みの場合、最終描画は preamble + 最終ターンの合成テキストになる（result.text だけでは preamble が消える）", async () => {
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createPreambleThenFinalChatResponseFn("確認します...\n", "晴れです。"),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
      expect(bodyOf(lastEditArg)).toBe("確認します...\n\n晴れです。");
    });

    test("tool 未登録相当（preamble 無し）の場合は従来どおり最終ターンの content のみが描画される", async () => {
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createMockChatResponseFn("Mock response"),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
      expect(bodyOf(lastEditArg)).toBe("Mock response");
    });

    test('finishReason "length" のとき、最終描画に打ち切り注記が付く', async () => {
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createMockChatResponseFn("途中まで...", "length"),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
      const contents = extractTextContents(toContainerJSON(lastEditArg));
      expect(contents.join("\n")).toContain("応答が最大出力長に達したため途中で打ち切られました");
      // 履歴に積む raw text 自体は変えない（注記は footer 側の別 TextDisplay として付く）
      expect(contents).toContain("途中まで...");
    });

    test('finishReason "content_filter" のとき、最終描画にモデレーション注記が付く', async () => {
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createMockChatResponseFn("穏当な内容", "content_filter"),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
      const text = extractTextContents(toContainerJSON(lastEditArg)).join("\n");
      expect(text).toContain("プロバイダのコンテンツフィルタにより応答が制限されました");
    });

    test('finishReason "stop" のときは注記が付かない', async () => {
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createMockChatResponseFn("普通の応答", "stop"),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
      const text = extractTextContents(toContainerJSON(lastEditArg)).join("\n");
      expect(text).not.toContain("打ち切られました");
      expect(text).not.toContain("コンテンツフィルタ");
    });
  });

  describe("ストリーミング再調整ロジック（コードレビュー指摘 3・5）", () => {
    test("1→2 messageに増える際、旧messageはSectionなしでedit・新messageはSectionありでsendされる", async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));
      const bigChunk = "x".repeat(4000); // 単一チャンクで1 messageの本文予算(~3762字)を超える
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createTimedChatResponseFn([{ content: bigChunk, advanceMs: 2100 }], bigChunk),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      // ストリーミング更新サイクルで最初に発生するeditは旧message(index0)向けで、Sectionが外れている
      const firstEditArg = (mockBotMessage.edit as ReturnType<typeof mock>).mock
        .calls[0]?.[0] as ComponentsV2CallArg;
      expect(firstEditArg.flags).toBe(MessageFlags.IsComponentsV2);
      expect(firstEditArg.allowedMentions).toEqual({ parse: [] });
      expect(hasSection(toContainerJSON(firstEditArg))).toBe(false);

      // 初期placeholder送信の次に発生するsendは新message(index1)向けで、Sectionが付いている
      const secondSendArg = (mockSend as ReturnType<typeof mock>).mock
        .calls[1]?.[0] as ComponentsV2CallArg;
      expect(secondSendArg.flags).toBe(MessageFlags.IsComponentsV2);
      expect(secondSendArg.allowedMentions).toEqual({ parse: [] });
      expect(hasSection(toContainerJSON(secondSendArg))).toBe(true);
    });

    test("streaming更新でeditが失敗した場合、そのサイクル内では新規message(Section付き)をsendしない", async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));
      const bigChunk = "x".repeat(4000);
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createTimedChatResponseFn([{ content: bigChunk, advanceMs: 2100 }], bigChunk),
      );
      // ストリーミングサイクル中最初のeditを失敗させる（429等を想定）
      (mockBotMessage.edit as ReturnType<typeof mock>).mockImplementationOnce(() =>
        Promise.reject(new Error("simulated 429")),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      // break していなければ、editが失敗した直後にそのサイクル内でSection付きの新message(index1)を
      // sendしてしまう（buildStreamingContainerはisLast=trueならSectionを付与するため）。
      // break していれば、そのサイクルでのsendは発生せず、新message自体は最終render(buildFinalContainer、
      // Sectionなし)で作られるため、初期placeholder以降のsendにSection付きのものは存在しないはず。
      const sendCallsAfterInitial = (mockSend as ReturnType<typeof mock>).mock.calls.slice(1);
      const sendWithSection = sendCallsAfterInitial.some((call) =>
        hasSection(toContainerJSON(call[0] as ComponentsV2CallArg)),
      );
      expect(sendWithSection).toBe(false);

      // ハンドラ全体としては異常終了せず、エラーreplyも送られない（次サイクル/最終renderで自己修復する）
      expect(mockReply).not.toHaveBeenCalled();
    });

    test("1→2 message遷移でsendが失敗した場合、旧messageにSection(停止ボタン)を復元する", async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));
      const bigChunk = "x".repeat(4000); // 単一チャンクで1 messageの本文予算(~3762字)を超える
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createTimedChatResponseFn([{ content: bigChunk, advanceMs: 2100 }], bigChunk),
      );

      // streamingサイクルで新message(index1)を作るsendだけを失敗させ、以降は成功させる
      let sendCallIndex = 0;
      (mockSend as ReturnType<typeof mock>).mockImplementation(() => {
        sendCallIndex++;
        if (sendCallIndex === 1) {
          return Promise.resolve(mockBotMessage); // 初期placeholder
        }
        if (sendCallIndex === 2) {
          // streamingサイクルの新message送信を失敗させる
          return Promise.reject(new Error("simulated send failure (e.g. 429/5xx)"));
        }
        const extra = createMockBotMessage(`bot-msg-extra-${sendCallIndex}`);
        extraBotMessages.push(extra);
        return Promise.resolve(extra);
      });

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      // streamingサイクル内でmockBotMessageは最低2回editされる:
      // 1回目 = 旧末尾のSectionを剥がすedit(isLast=false)、
      // 2回目 = sendが失敗した直後にbreakする前のSection復元edit(isLast=true)。
      const editCalls = (mockBotMessage.edit as ReturnType<typeof mock>).mock.calls;
      expect(editCalls.length).toBeGreaterThanOrEqual(2);

      const strippedEditArg = editCalls[0]?.[0] as ComponentsV2CallArg;
      expect(hasSection(toContainerJSON(strippedEditArg))).toBe(false);

      const restoredEditArg = editCalls[1]?.[0] as ComponentsV2CallArg;
      expect(restoredEditArg.flags).toBe(MessageFlags.IsComponentsV2);
      expect(restoredEditArg.allowedMentions).toEqual({ parse: [] });
      expect(hasSection(toContainerJSON(restoredEditArg))).toBe(true);

      // 復元は先頭message(isFirst)でもあるため、Model badgeも保持される
      expect(extractTextContents(toContainerJSON(restoredEditArg))[0]).toContain("**Model:**");

      // send失敗はcatch内でbest-effort処理されるため、ハンドラ全体としては異常終了しない
      expect(mockReply).not.toHaveBeenCalled();
    });

    test("全てのsend/edit payloadにIsComponentsV2フラグとallowedMentions.parse:[]が付与される", async () => {
      const longResponse = "y".repeat(10000);
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createMockChatResponseFn(longResponse),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );
      await handler(mockMessage as never);

      const allSendArgs = (mockSend as ReturnType<typeof mock>).mock.calls.map(
        (c) => c[0] as ComponentsV2CallArg,
      );
      const allEditArgs = (mockBotMessage.edit as ReturnType<typeof mock>).mock.calls.map(
        (c) => c[0] as ComponentsV2CallArg,
      );
      const allExtraEditArgs = extraBotMessages.flatMap((m) =>
        (m.edit as ReturnType<typeof mock>).mock.calls.map((c) => c[0] as ComponentsV2CallArg),
      );

      expect(allSendArgs.length).toBeGreaterThan(1); // 長文なので複数messageに分割される
      for (const arg of [...allSendArgs, ...allEditArgs, ...allExtraEditArgs]) {
        expect(arg.flags).toBe(MessageFlags.IsComponentsV2);
        expect(arg.allowedMentions).toEqual(expect.objectContaining({ parse: [] }));
      }
    });
  });

  test('空応答で完了した場合はsetContent("")で例外にならず、「（応答なし）」を含む最終Containerでeditする', async () => {
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      createMockChatResponseFn(""),
    );

    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );

    // 例外が投げられず正常完了すること自体もこのawaitが検証する
    await handler(mockMessage as never);

    expect(mockReply).not.toHaveBeenCalled(); // エラー経路に落ちない
    const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    expect(lastEditArg.flags).toBe(MessageFlags.IsComponentsV2);
    const container = toContainerJSON(lastEditArg);
    expect(extractTextContents(container).join("\n")).toContain("（応答なし）");
  });

  test("画像だけの返答は「（応答なし）」を出さず、画像と警告を付ける", async () => {
    (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
      async (...args: Parameters<ChatResponseFn>) => ({
        ...(await createMockChatResponseFn("")(...args)),
        artifacts: [
          {
            kind: "image",
            bytes: new Uint8Array([1]),
            filename: "img_1_1.png",
            model: "demo/image",
          },
        ],
        warnings: ["画像を 1 枚生成できませんでした"],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    const handler = createMessageCreateHandler(
      mockChatService,
      mockSettingsService,
      mockModelService,
      createMockApiKeyService(),
    );
    await handler(mockMessage as never);

    const lastEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
    const text = JSON.stringify(toContainerJSON(lastEditArg));
    expect(text).not.toContain("（応答なし）");
    expect(text).toContain("attachment://img_1_1.png");
    expect(text).toContain("画像を 1 枚生成できませんでした");
    expect(text).toContain("Images: 1 (demo/image)");
  });

  describe("致命的エラー時のクリーンアップ（コードレビュー指摘 1・4）", () => {
    test("非cancelledエラーがストリーム途中で発生した場合、部分textをSectionなしのContainerとして保持してからエラーreplyする", async () => {
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createFatalErrorChatResponseFn(
          "partial response text",
          new Error("fatal upstream failure"),
        ),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      // クリーンアップ: 「生成中...」+ 停止ボタン(Section) は残らず、部分テキストを保持したまま Section なしで edit される
      expect(mockBotMessage.edit).toHaveBeenCalled();
      const cleanupEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
      expect(cleanupEditArg.flags).toBe(MessageFlags.IsComponentsV2);
      const cleanupContainer = toContainerJSON(cleanupEditArg);
      expect(hasSection(cleanupContainer)).toBe(false);
      expect(extractTextContents(cleanupContainer).join("\n")).toContain("partial response text");

      // クリーンアップの後、エラーreplyも送られる
      expect(mockReply).toHaveBeenCalled();
      const replyArg = lastCallArg(mockReply);
      const replyContainer = toContainerJSON(replyArg);
      expect(replyContainer.accent_color).toBe(0xed4245); // RED
    });

    test("非cancelledエラーが大量の部分text(複数message分)受信後に発生した場合、chunks全体をedit/sendして復元してからエラーreplyする", async () => {
      // reconciliation(2秒間隔のstreaming更新)が一度も走る前に、1 messageに収まらない量のテキストが
      // 届いてからthrowするケース。既存botMessagesは初期placeholderの1件のみ。
      const bigPartial = "z".repeat(8000);
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createFatalErrorChatResponseFn(
          bigPartial,
          new Error("fatal upstream failure after large partial output"),
        ),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      // 既存message(mockBotMessage)はeditされ、Sectionは無い
      const editArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
      expect(editArg.flags).toBe(MessageFlags.IsComponentsV2);
      expect(hasSection(toContainerJSON(editArg))).toBe(false);

      // 不足分は新規message(s)としてsendされる（calls[0]は初期placeholder送信）
      const overflowSendArgs = (mockSend as ReturnType<typeof mock>).mock.calls
        .slice(1)
        .map((c) => c[0] as ComponentsV2CallArg);
      expect(overflowSendArgs.length).toBeGreaterThan(0);
      for (const arg of overflowSendArgs) {
        expect(arg.flags).toBe(MessageFlags.IsComponentsV2);
        expect(arg.allowedMentions).toEqual({ parse: [] });
        expect(hasSection(toContainerJSON(arg))).toBe(false);
      }

      // edit分 + 新規send分の本文を連結すると、元のfullTextを過不足なく再現する
      const reconstructed = [editArg, ...overflowSendArgs].map(bodyOf).join("");
      expect(reconstructed).toBe(bigPartial);

      expect(mockReply).toHaveBeenCalled();
    });

    test("最終renderの複数send中に1つが失敗した場合、クリーンアップは既に成功した送信済みmessageを重複送信しない", async () => {
      // 3 message構成になる長さの最終応答。message0はedit、message1(あふれ1つ目)はsend成功、
      // message2(あふれ2つ目)のsendが失敗して致命的エラー経路に落ちるシナリオを再現する。
      const longText = "w".repeat(11000);
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createMockChatResponseFn(longText),
      );

      let sendCallIndex = 0;
      (mockSend as ReturnType<typeof mock>).mockImplementation(() => {
        sendCallIndex++;
        if (sendCallIndex === 1) {
          return Promise.resolve(mockBotMessage); // 初期placeholder
        }
        if (sendCallIndex === 2) {
          // 最終renderのあふれ1つ目（message1）は成功させる
          const extra = createMockBotMessage("bot-msg-extra-1");
          extraBotMessages.push(extra);
          return Promise.resolve(extra);
        }
        // 3回目以降（最終renderのあふれ2つ目、および万一の再送）は失敗させる
        return Promise.reject(new Error("simulated send failure (e.g. 429/5xx)"));
      });

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      // message1(2回目のsendで作られたmessage)の本文が、以降のsend呼び出しで再度送信されていないこと
      // （botMessagesにpushされずクリーンアップから「未送信」と誤認されると、この内容が再送されてしまう）
      const sendCalls = (mockSend as ReturnType<typeof mock>).mock.calls;
      const message1Body = bodyOf(sendCalls[1]?.[0] as ComponentsV2CallArg);
      const laterSendBodies = sendCalls.slice(2).map((c) => bodyOf(c[0] as ComponentsV2CallArg));
      expect(laterSendBodies).not.toContain(message1Body);

      // 代わりに、クリーンアップはmessage1を「既存message」として認識しeditで更新する
      expect(extraBotMessages.length).toBe(1);
      expect(extraBotMessages[0].edit).toHaveBeenCalled();

      expect(mockReply).toHaveBeenCalled();
    });

    test("2 ページ目の送信が失敗した後始末で、1 ページ目の数式をコードに書き直し、画像の添付を残さない", async () => {
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createMockChatResponseFn(`$$a+b$$\n${"w".repeat(5000)}`),
      );
      let sendCount = 0;
      (mockSend as ReturnType<typeof mock>).mockImplementation(() =>
        ++sendCount === 1
          ? Promise.resolve(mockBotMessage)
          : Promise.reject(new Error("simulated send failure")),
      );

      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      )(mockMessage as never);

      const edits = (mockBotMessage.edit as ReturnType<typeof mock>).mock.calls.map(
        ([payload]) =>
          payload as ComponentsV2CallArg & { files?: unknown[]; attachments?: unknown[] },
      );
      expect(edits.some(({ files }) => files?.length === 1)).toBe(true);
      const last = edits.at(-1);
      if (!last) throw new Error("no edit");
      expect(last.files).toBeUndefined();
      expect(last.attachments).toEqual([]);
      expect(bodyOf(last)).toContain("```tex\na+b\n```");
      expect(JSON.stringify(toContainerJSON(last))).not.toContain("attachment://");
      expect(mockReply).toHaveBeenCalled();
    });

    test("コードブロックにした数式が 2 ページ目へあふれ、その送信がすべて拒否されたら、実在する 1 ページだけを記録する", async () => {
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createMockChatResponseFn(`${"w".repeat(3550)}${"\n$$x$$".repeat(20)}`),
      );
      let sendCount = 0;
      (mockSend as ReturnType<typeof mock>).mockImplementation(() =>
        ++sendCount === 1
          ? Promise.resolve(mockBotMessage)
          : Promise.reject(new Error("simulated send failure")),
      );
      const replyRecordService = gateRecords();

      await createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
        { replyRecordService },
      )(mockMessage as never);

      // The final render and the cleanup each tried the second page.
      expect(sendCount).toBe(3);
      expect(replyRecordService.finalize).toHaveBeenCalledTimes(1);
      expect(replyRecordService.finalize).toHaveBeenCalledWith(
        "msg-123",
        "failed",
        1,
        "test-model:fixture",
      );
    });

    test("フォールバック cleanup 経路で delete が失敗した場合、中立プレースホルダーへのeditにフォールバックする", async () => {
      // mockBotMessage("bot-msg-123")のdeleteを強制失敗させる
      deleteShouldFail = (id) => id === "bot-msg-123";

      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createFatalErrorChatResponseFn("", new Error("fatal upstream failure before first chunk")),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      // delete が試みられて失敗し、中立プレースホルダーへのeditにフォールバックする
      expect(mockBotMessage.delete).toHaveBeenCalled();
      const neutralizeEditArg = lastCallArg(mockBotMessage.edit as ReturnType<typeof mock>);
      expect(neutralizeEditArg.flags).toBe(MessageFlags.IsComponentsV2);
      const neutralContainer = toContainerJSON(neutralizeEditArg);
      expect(hasSection(neutralContainer)).toBe(false);
      expect(extractTextContents(neutralContainer).join("\n")).toContain(
        "（このメッセージは不要になりました）",
      );

      expect(mockReply).toHaveBeenCalled();
    });

    test("非cancelledエラーが最初のチャンク受信前に発生した場合（部分textなし）、botMessageをdeleteしてからエラーreplyする", async () => {
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createFatalErrorChatResponseFn("", new Error("fatal upstream failure before first chunk")),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      await handler(mockMessage as never);

      // 部分textが無いため「生成中...」placeholderをeditで保持する意味が無く、deleteされる
      expect(mockBotMessage.delete).toHaveBeenCalled();
      expect(mockBotMessage.edit).not.toHaveBeenCalled();
      expect(mockReply).toHaveBeenCalled();
    });

    test("最終render時、余剰messageのdeleteが失敗した場合は中立プレースホルダーへのeditで残置を防ぐ", async () => {
      setSystemTime(new Date(2020, 0, 1, 0, 0, 0));
      // streaming中に2 messageへ増えた後、最終確定テキストが短くなり1 messageに収まるケースを再現
      (mockChatService.generateChatResponse as ReturnType<typeof mock>).mockImplementation(
        createTimedChatResponseFn(
          [{ content: "x".repeat(4000), advanceMs: 2100 }],
          "short final text",
        ),
      );

      const handler = createMessageCreateHandler(
        mockChatService,
        mockSettingsService,
        mockModelService,
        createMockApiKeyService(),
      );

      // streamingサイクルで生成される2番目のmessageのidを狙ってdelete失敗させる
      deleteShouldFail = (id) => id === "bot-msg-extra-1";

      await handler(mockMessage as never);

      expect(extraBotMessages.length).toBe(1);
      const surplusMessage = extraBotMessages[0];
      expect(surplusMessage.delete).toHaveBeenCalled();

      // delete失敗後、中立プレースホルダーへのeditが試みられ、Sectionは無い
      const neutralizeEditArg = lastCallArg(surplusMessage.edit as ReturnType<typeof mock>);
      expect(neutralizeEditArg.flags).toBe(MessageFlags.IsComponentsV2);
      const neutralContainer = toContainerJSON(neutralizeEditArg);
      expect(hasSection(neutralContainer)).toBe(false);
      expect(extractTextContents(neutralContainer).join("\n")).toContain(
        "（このメッセージは不要になりました）",
      );
    });
  });
});

describe("toRawDiscordMessage", () => {
  test("carries the reactions discord.js holds, as a pinned message read by list_pins has them", () => {
    const message = {
      id: "pinned",
      channel: { id: "channel" },
      guild: { id: "guild" },
      content: "pinned text",
      createdTimestamp: Date.parse("2026-10-01T00:00:00.000Z"),
      author: { id: "user", username: "alice", globalName: null, bot: false },
      webhookId: null,
      type: MessageType.Default,
      components: [],
      attachments: new Collection(),
      reference: null,
      poll: null,
      reactions: {
        cache: new Collection([
          ["👍", { count: 2, emoji: { id: null, name: "👍" }, me: true }],
          ["1", { count: 1, emoji: { id: "1", name: "kusa" }, me: false }],
        ]),
      },
    };

    expect(toRawDiscordMessage(message as never).reactions).toEqual([
      { count: 2, emoji: { id: null, name: "👍" }, me: true },
      { count: 1, emoji: { id: "1", name: "kusa" }, me: false },
    ]);
  });
});
