import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import type { CronJob } from "../../../src/db/repositories/cronRepository";
import { GuildSettingsRepository } from "../../../src/db/repositories/guildSettings";
import { type UsageLog, UsageRepository } from "../../../src/db/repositories/usageRepository";
import { applyMigrations } from "../../../src/db/schema";
import {
  ApiKeyUnreadableError,
  AppError,
  BadRequestError,
  ContextLengthExceededError,
  ModerationError,
  RateLimitError,
  WebSearchFailedError,
} from "../../../src/errors";
import { type ChatResponse, type ILLMClient, OpenRouterClient } from "../../../src/llm/openrouter";
import type { IToolLoopUpdater } from "../../../src/llm/toolLoop";
import { createAddReactionTool } from "../../../src/llm/tools/discord/addReaction";
import { createCreateEventTool } from "../../../src/llm/tools/discord/createEvent";
import { createProposeCronJobTool } from "../../../src/llm/tools/proposeCronJob";
import { ReadEarlierMessagesTool } from "../../../src/llm/tools/readEarlierMessages";
import type { CronToolContext, DiscordToolContext } from "../../../src/llm/tools/registry";
import { ToolRegistry } from "../../../src/llm/tools/registry";
import { PDF_PARSER_PLUGIN } from "../../../src/services/attachmentParser";
import { ChatService } from "../../../src/services/chatService";
import type { ConversationWindowContext } from "../../../src/services/conversationWindow";
import { ModelService } from "../../../src/services/modelService";
import { SettingsService } from "../../../src/services/settingsService";
import { TWEET_FETCH_DEADLINE_MS, TweetService } from "../../../src/services/tweetService";
import type {
  ChatCompletionRequest,
  FunctionTool,
  GuildSettings,
  OpenRouterModel,
  StreamChunk,
  StreamFinalResult,
  StreamHeartbeatChunk,
  StreamServerToolChunk,
  StreamToolCallChunk,
} from "../../../src/types";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockLLMClient,
  createMockSettingsService,
  createMockTweetService,
} from "../../helpers/mockFactories";

type MockedLlmClient = ReturnType<typeof createMockLLMClient> & {
  chat: ReturnType<typeof mock>;
  chatStream: ReturnType<typeof mock>;
  listModelsWithPricing: ReturnType<typeof mock>;
};
type MockedSettingsService = ReturnType<typeof createMockSettingsService> & {
  getGuildSettings: ReturnType<typeof mock>;
};
type MockedTweetService = ReturnType<typeof createMockTweetService> & {
  extractTweetIds: ReturnType<typeof mock>;
  expandTweets: ReturnType<typeof mock>;
};

interface ChatFixture {
  apiKeyService: ReturnType<typeof createMockApiKeyService>;
  chatService: ChatService;
  llmClient: MockedLlmClient;
  modelService: ModelService;
  settingsService: MockedSettingsService;
  tweetService: MockedTweetService;
  toolRegistry: ToolRegistry;
  recordUsage: ReturnType<typeof mock<(log: UsageLog) => void>>;
}

function createUpdater(): IToolLoopUpdater {
  return {
    beginTurn: mock(() => {}),
    stageContent: mock(() => {}),
    commitTurn: mock(() => {}),
    abortTurn: mock(() => {}),
    beginToolBlock: mock(() => {}),
    endToolBlock: mock(() => {}),
    beginServerToolBlock: mock(() => {}),
    endServerToolBlock: mock(() => {}),
  };
}

function createFixture(overrides: Partial<GuildSettings> = {}): ChatFixture {
  const llmClient = createMockLLMClient() as MockedLlmClient;
  const settingsService = createMockSettingsService() as MockedSettingsService;
  settingsService.getGuildSettings = mock(async (guildId: string) =>
    createMockGuildSettings({ guildId, ...overrides }),
  );
  const tweetService = createMockTweetService() as MockedTweetService;
  const toolRegistry = new ToolRegistry();
  const apiKeyService = createMockApiKeyService(llmClient);
  const recordUsage = mock((_log: UsageLog): void => {});
  const modelService = new ModelService(llmClient);
  const chatService = new ChatService(
    settingsService,
    toolRegistry,
    "perplexity",
    tweetService,
    modelService,
    apiKeyService,
    { insert: recordUsage },
    "fixture-key",
  );
  return {
    apiKeyService,
    chatService,
    llmClient,
    modelService,
    settingsService,
    tweetService,
    toolRegistry,
    recordUsage,
  };
}

function scheduledJob(webSearch: boolean): CronJob {
  return {
    id: 1,
    guildId: "guild",
    channelId: "channel",
    userId: "user",
    name: "name",
    prompt: "current news",
    kind: "interval",
    expr: "300000",
    silent: false,
    webSearch,
    status: "active",
    nextRunAt: 1,
    lastRunAt: null,
    failCount: 0,
    lastError: null,
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function respondWith(response: ChatResponse): ILLMClient["chat"] {
  return async (_request, _signal, onResponse) => {
    onResponse?.();
    return response;
  };
}

test.each(["chat", "cron"] as const)(
  "%s records the upstream 429 but skips later requests blocked by the local rate limit",
  async (source) => {
    const fixture = createFixture();
    const payerClient = new OpenRouterClient("test-default");
    fixture.apiKeyService.clientFor = mock(() => payerClient);
    const db = new Database(":memory:");
    applyMigrations(db);
    const repository = new UsageRepository(db);
    fixture.recordUsage.mockImplementation((log) => repository.insert(log));
    const fetchMock = spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected fetch during local cooldown"))
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: "Rate limited" } },
          {
            status: 429,
            headers: { "X-RateLimit-Reset": String(Date.now() + 60_000) },
          },
        ),
      );
    const generate = async (): Promise<void> => {
      if (source === "cron") {
        await expect(
          fixture.chatService.generateScheduledResponse(
            scheduledJob(false),
            new AbortController().signal,
          ),
        ).rejects.toBeInstanceOf(RateLimitError);
      } else {
        const reply = await fixture.chatService.generateChatResponse(
          "guild",
          { text: "Hi" },
          "rate-limited",
          createUpdater(),
          {
            channelId: "channel",
            userId: "user",
            payer: { key: "test-default", source: "default" },
          },
        );
        expect(reply).toMatchObject({ status: "error", error: expect.any(RateLimitError) });
      }
    };
    try {
      await generate();
      expect(fixture.recordUsage).toHaveBeenCalledTimes(1);
      expect(fixture.recordUsage.mock.calls[0]?.[0]).toMatchObject({
        source,
        outcome: "failed",
        usageComplete: false,
      });
      expect(repository.totals({ guildId: "guild" }).requests).toBe(1);
      await generate();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(repository.totals({ guildId: "guild" }).requests).toBe(1);
    } finally {
      fetchMock.mockRestore();
      db.close();
    }
  },
);

test("cron with an already aborted signal stops before fetch and leaves no usage record", async () => {
  const fixture = createFixture();
  const payerClient = new OpenRouterClient("test-default");
  fixture.apiKeyService.clientFor = mock(() => payerClient);
  const signal = AbortSignal.abort();
  const fetchMock = spyOn(globalThis, "fetch").mockRejectedValue(signal.reason);
  try {
    await expect(
      fixture.chatService.generateScheduledResponse(scheduledJob(false), signal),
    ).rejects.toBe(signal.reason);
    expect(fixture.recordUsage).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    fetchMock.mockRestore();
  }
});

test.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])("scheduled search requires job=%s and guild=%s", async (jobSearch, guildSearch) => {
  const { chatService, llmClient } = createFixture({ webSearchEnabled: guildSearch });
  await chatService.generateScheduledResponse(
    scheduledJob(jobSearch),
    new AbortController().signal,
  );
  const [request] = llmClient.chat.mock.calls[0] as [ChatCompletionRequest];
  expect(request.tools?.map((tool) => tool.type)).toEqual(
    jobSearch && guildSearch ? ["openrouter:web_search"] : undefined,
  );
  expect(
    request.messages.some((message) => String(message.content).includes("Web 検索ツールを使える")),
  ).toBe(jobSearch && guildSearch);
});

function modelWith(contextLength: number): OpenRouterModel {
  return {
    id: createMockGuildSettings().defaultModel,
    name: "Model",
    created: 1,
    contextLength,
    pricing: { prompt: "0", completion: "0" },
    inputModalities: ["text"],
    outputModalities: ["text"],
  };
}

/** Fills the model cache, as the message handlers' own lookup does before a reply. */
async function useModel(fixture: ChatFixture, contextLength: number): Promise<void> {
  fixture.llmClient.listModelsWithPricing = mock(async () => [modelWith(contextLength)]);
  await fixture.modelService.refreshCache();
}

function generate(fixture: ChatFixture): ReturnType<ChatService["generateChatResponse"]> {
  return fixture.chatService.generateChatResponse(
    "guild",
    { text: "Hello" },
    "request",
    createUpdater(),
    { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
  );
}

test("cancels before sending the first model request", async () => {
  const { chatService, llmClient } = createFixture();
  const result = await chatService.generateChatResponse(
    "guild",
    { text: "Hello", cancelBeforeFirstRequest: () => true },
    "request",
    createUpdater(),
    { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
  );
  expect(llmClient.chatStream).not.toHaveBeenCalled();
  expect(result.status).toBe("cancelled");
});

const toolTypes = (request: ChatCompletionRequest | undefined): string[] =>
  request?.tools?.map(({ type }) => type) ?? [];

const mentionsFetch = (request: ChatCompletionRequest | undefined): boolean =>
  request?.messages.some(({ content }) =>
    String(content).includes("Web ページ取得ツールも使える"),
  ) ?? false;

test.each([
  [32_768, ["openrouter:web_search"]],
  [200_000, ["openrouter:web_search", "openrouter:web_fetch"]],
])("a scheduled search at context length %d offers %p", async (contextLength, expected) => {
  const fixture = createFixture({ webSearchEnabled: true });
  const { chatService, llmClient } = fixture;
  await useModel(fixture, contextLength);
  await chatService.generateScheduledResponse(scheduledJob(true), new AbortController().signal);
  const [request] = llmClient.chat.mock.calls[0] as [ChatCompletionRequest];
  expect(toolTypes(request)).toEqual(expected);
  expect(mentionsFetch(request)).toBe(expected.length === 2);
  expect(request).not.toHaveProperty("max_output_tokens");
});

test("a scheduled search does not wait for the model lookup, and offers page fetches once the cache holds the model", async () => {
  const { chatService, llmClient } = createFixture({ webSearchEnabled: true });
  let finishLookup: (models: OpenRouterModel[]) => void = () => {};
  llmClient.listModelsWithPricing = mock(
    () =>
      new Promise<OpenRouterModel[]>((resolve) => {
        finishLookup = resolve;
      }),
  );
  const run = async (): Promise<string[]> => {
    await chatService.generateScheduledResponse(scheduledJob(true), AbortSignal.timeout(1_000));
    return toolTypes(llmClient.chat.mock.calls.at(-1)?.[0] as ChatCompletionRequest);
  };

  expect(await run()).toEqual(["openrouter:web_search"]);
  finishLookup([modelWith(200_000)]);
  await Bun.sleep(0);
  expect(await run()).toEqual(["openrouter:web_search", "openrouter:web_fetch"]);
  expect(llmClient.listModelsWithPricing).toHaveBeenCalledTimes(1);
});

test("a scheduled run without search starts no model lookup", async () => {
  const { chatService, llmClient } = createFixture({ webSearchEnabled: true });
  await chatService.generateScheduledResponse(scheduledJob(false), new AbortController().signal);
  expect(llmClient.listModelsWithPricing).not.toHaveBeenCalled();
});

test("cron conversion counts failed costs and only records requests that received a response", async () => {
  const { chatService, llmClient, recordUsage } = createFixture({ defaultModel: "model-1" });
  using db = new Database(":memory:");
  applyMigrations(db);
  const repository = new UsageRepository(db);
  recordUsage.mockImplementation((log) => repository.insert(log));
  const convert = (): Promise<string> =>
    chatService.interpretCronSchedule("guild", "user", "channel", "daily");
  llmClient.chat.mockRejectedValueOnce(new Error("offline"));
  await expect(convert()).rejects.toThrow("offline");
  expect(recordUsage).not.toHaveBeenCalled();
  for (const content of ["invalid", "{}", '{"schedule":"30m"}']) {
    llmClient.chat.mockImplementationOnce(
      respondWith({
        id: "id",
        model: "fallback",
        choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.25 },
      }),
    );
    if (content === "invalid" || content === "{}")
      await expect(convert()).rejects.toBeInstanceOf(AppError);
    else expect(await convert()).toBe("30m");
    expect(recordUsage.mock.calls.at(-1)?.[0]).toMatchObject({
      guildId: "guild",
      userId: "user",
      channelId: "channel",
      source: "cron",
      keySource: "default",
      model: "fallback",
      usageComplete: true,
      latencyMs: expect.any(Number),
      outcome: content.includes("schedule") ? "completed" : "failed",
    });
  }
  expect(repository.totals({ guildId: "guild" })).toMatchObject({
    requests: 3,
    failed: 2,
    cost: 0.75,
  });
});

test("cron conversion records an interrupted response with unknown cost", async () => {
  const { chatService, llmClient, recordUsage } = createFixture({ defaultModel: "model-1" });
  const interrupted: ILLMClient["chat"] = async (_request, _signal, onResponse) => {
    onResponse?.();
    throw new Error("interrupted");
  };
  llmClient.chat.mockImplementationOnce(interrupted);
  await expect(
    chatService.interpretCronSchedule("guild", "user", "channel", "daily"),
  ).rejects.toThrow("interrupted");
  expect(recordUsage.mock.calls[0]?.[0]).toMatchObject({
    model: "model-1",
    outcome: "failed",
    usageComplete: false,
  });
});

test.each([
  ["length", "", false, "failed"],
  ["content_filter", " [SILENT]", false, "failed"],
  ["incomplete", "partial", false, "failed"],
  ["length", "partial", false, "completed"],
  ["content_filter", "partial", false, "completed"],
  ["incomplete", "partial [SILENT]  ", true, "completed"],
] as const)(
  "cron usage for %s with %j and silent=%s is %s",
  async (finishReason, finalText, silent, outcome) => {
    const { chatService, llmClient, recordUsage } = createFixture();
    llmClient.chat.mockImplementationOnce(
      respondWith({
        id: "id",
        choices: [{ message: { role: "assistant", content: "draft" } }],
        finalText,
        finishReason,
      }),
    );
    await chatService.generateScheduledResponse(
      { ...scheduledJob(false), silent },
      new AbortController().signal,
    );
    expect(recordUsage.mock.calls[0]?.[0]?.outcome).toBe(outcome);
  },
);

test("scheduled generation forwards truncation", async () => {
  const { llmClient, chatService } = createFixture({});
  llmClient.chat.mockImplementationOnce(
    respondWith({
      choices: [{ message: { role: "assistant", content: "partial" } }],
      finishReason: "length",
    }),
  );
  const result = await chatService.generateScheduledResponse(
    scheduledJob(false),
    new AbortController().signal,
  );
  expect(result.finishReason).toBe("length");
});
test("a scheduled fetch is returned and logged by host only", async () => {
  const fixture = createFixture({ webSearchEnabled: true });
  const { chatService, llmClient } = fixture;
  await useModel(fixture, 200_000);
  const webFetches = [{ host: "a.test", status: "completed", httpStatus: 200 }];
  llmClient.chat.mockImplementationOnce(
    respondWith({ choices: [{ message: { role: "assistant", content: "ok" } }], webFetches }),
  );
  const info = spyOn(console, "info").mockImplementation(() => {});
  try {
    const result = await chatService.generateScheduledResponse(
      scheduledJob(true),
      new AbortController().signal,
    );
    expect(result.webFetches).toEqual(webFetches);
    expect(info.mock.calls.map(([line]) => String(line)).join("\n")).toContain("Web fetch");
  } finally {
    info.mockRestore();
  }
});

test("a scheduled 403 is retried once without page fetches, then without search if that fails", async () => {
  const fixture = createFixture({ webSearchEnabled: true });
  const { chatService, llmClient, recordUsage } = fixture;
  await useModel(fixture, 200_000);
  llmClient.chat.mockRejectedValueOnce(new ModerationError("forbidden"));
  llmClient.chat.mockRejectedValueOnce(new WebSearchFailedError("search failed"));
  llmClient.chat.mockImplementationOnce(
    respondWith({
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.1 },
    }),
  );
  const result = await chatService.generateScheduledResponse(
    scheduledJob(true),
    new AbortController().signal,
  );
  const requests = llmClient.chat.mock.calls.map(([request]) => request as ChatCompletionRequest);
  expect(requests.map(toolTypes)).toEqual([
    ["openrouter:web_search", "openrouter:web_fetch"],
    ["openrouter:web_search"],
    [],
  ]);
  expect(requests.map(mentionsFetch)).toEqual([true, false, false]);
  expect(result.webSearchSkipped).toBe(true);
  expect(recordUsage.mock.calls[0]?.[0]).toMatchObject({ usageComplete: false });
});

test("a scheduled 403 without the fetch tool, or again after dropping it, is thrown", async () => {
  for (const [contextLength, calls] of [
    [32_768, 1],
    [200_000, 2],
  ] as const) {
    const fixture = createFixture({ webSearchEnabled: true });
    const { chatService, llmClient } = fixture;
    await useModel(fixture, contextLength);
    llmClient.chat.mockRejectedValue(new ModerationError("forbidden"));
    await expect(
      chatService.generateScheduledResponse(scheduledJob(true), new AbortController().signal),
    ).rejects.toBeInstanceOf(ModerationError);
    expect(llmClient.chat).toHaveBeenCalledTimes(calls);
  }
});

test("scheduled search failure retries without tool and with no-search date message", async () => {
  const { chatService, llmClient, recordUsage } = createFixture({ webSearchEnabled: true });
  llmClient.chat.mockRejectedValueOnce(new WebSearchFailedError("search failed"));
  llmClient.chat.mockImplementationOnce(
    respondWith({
      model: "actual-model",
      choices: [],
      usage: {
        prompt_tokens: 1,
        completion_tokens: 2,
        total_tokens: 3,
        cost: 0.25,
        prompt_tokens_details: { cached_tokens: 1, cache_write_tokens: 0 },
      },
    }),
  );
  const result = await chatService.generateScheduledResponse(
    scheduledJob(true),
    new AbortController().signal,
  );
  expect(result.webSearchSkipped).toBe(true);
  expect(llmClient.chat).toHaveBeenCalledTimes(2);
  expect(recordUsage).toHaveBeenCalledTimes(1);
  expect(recordUsage.mock.calls[0]?.[0]).toMatchObject({
    source: "cron",
    model: "actual-model",
    outcome: "completed",
    usageComplete: false,
    usage: { cost: 0.25 },
  });
  // The failed first request may have written to the cache without reporting it.
  expect(recordUsage.mock.calls[0]?.[0].usage?.prompt_tokens_details).toEqual({ cached_tokens: 1 });
  expect(result.usage?.prompt_tokens_details).toEqual({ cached_tokens: 1 });
  const [retry] = llmClient.chat.mock.calls[1] as [ChatCompletionRequest];
  expect(retry.tools).toBeUndefined();
  expect(
    retry.messages.some((message) => String(message.content).includes("Web 検索ツールを使える")),
  ).toBe(false);
  expect(
    retry.messages.some((message) => String(message.content).includes("最新の情報を問われたら")),
  ).toBe(true);
  expect(
    retry.messages.some((message) =>
      String(message.content).includes("検索結果に学習時点より新しい"),
    ),
  ).toBe(false);
});

test("records a silent scheduled response with the job owner and its zero cost", async () => {
  const { chatService, llmClient, recordUsage } = createFixture();
  llmClient.chat.mockImplementationOnce(
    respondWith({
      model: "actual-model",
      choices: [{ message: { role: "assistant", content: "[SILENT]" } }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cost: 0 },
    }),
  );
  const job = { ...scheduledJob(false), silent: true };
  await chatService.generateScheduledResponse(job, new AbortController().signal);
  expect(recordUsage).toHaveBeenCalledTimes(1);
  expect(recordUsage.mock.calls[0]?.[0]).toMatchObject({
    guildId: job.guildId,
    userId: job.userId,
    channelId: job.channelId,
    model: "actual-model",
    source: "cron",
    outcome: "completed",
    usageComplete: true,
    usage: { cost: 0 },
  });
});

test("scheduled search generation and schedule conversion never call a paid default model in a free-only guild", async () => {
  // Search on for both the guild and the job, so the check is shown to come before the search branch.
  const { chatService, llmClient } = createFixture({
    freeModelsOnly: true,
    defaultModel: "model-2",
    webSearchEnabled: true,
  });
  const job: CronJob = {
    id: 1,
    guildId: "guild",
    channelId: "channel",
    userId: "user",
    name: "name",
    prompt: "prompt",
    kind: "interval",
    expr: "300000",
    silent: false,
    webSearch: true,
    status: "active",
    nextRunAt: 1,
    lastRunAt: null,
    failCount: 0,
    lastError: null,
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  await expect(
    chatService.generateScheduledResponse(job, new AbortController().signal),
  ).rejects.toThrow("有料の既定モデル `model-2`");
  await expect(
    chatService.interpretCronSchedule("guild", "user", "channel", "明日朝九時"),
  ).rejects.toThrow("有料の既定モデル");
  expect(llmClient.chat).not.toHaveBeenCalled();
});

test("a free-only guild whose model cannot be checked is told apart from a paid model", async () => {
  const { chatService, llmClient } = createFixture({
    freeModelsOnly: true,
    defaultModel: "model-1",
  });
  // The client reports a failed Models API request as an empty list.
  llmClient.listModelsWithPricing.mockImplementation(async () => []);
  await expect(
    chatService.interpretCronSchedule("guild", "user", "channel", "明日朝九時"),
  ).rejects.toThrow("無料状態を確認できません");
  expect(llmClient.chat).not.toHaveBeenCalled();
});

test("schedule conversion tells the model that cron expressions are in Asia/Tokyo", async () => {
  const { chatService, llmClient } = createFixture();
  llmClient.chat.mockImplementation(async () => ({
    id: "id",
    choices: [{ message: { role: "assistant" as const, content: '{"schedule":"0 9 * * *"}' } }],
  }));
  await chatService.interpretCronSchedule("guild", "user", "channel", "毎朝九時");
  const [request] = llmClient.chat.mock.calls[0] as [ChatCompletionRequest];
  expect(String(request.messages[0]?.content)).toContain("cron 式は Asia/Tokyo");
});

test("scheduled generation sends the guild prompt and supported parameters for the guild model", async () => {
  using db = new Database(":memory:");
  applyMigrations(db);
  const settings = new SettingsService(new GuildSettingsRepository(db, "model-1"));
  const guild = { scope: "guild" } as const;
  const job = scheduledJob(false);
  const writer = {
    userId: job.userId,
    actor: { permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild), roleIds: [] },
  };
  await settings.writeScopedSetting(
    job.guildId,
    guild,
    { item: "systemPrompt", value: "guild prompt" },
    writer,
  );
  await settings.writeScopedSetting(
    job.guildId,
    guild,
    { item: "llmParams", value: '{"temperature":0.25,"top_k":42,"max_output_tokens":9999}' },
    writer,
  );
  for (const target of [
    { scope: "channel", channelId: job.channelId },
    { scope: "user", userId: job.userId },
  ] as const) {
    await settings.writeScopedSetting(
      job.guildId,
      target,
      { item: "model", value: { model: "model-2", isFree: false } },
      writer,
    );
    await settings.writeScopedSetting(
      job.guildId,
      target,
      { item: "systemPrompt", value: "scoped prompt" },
      writer,
    );
    await settings.writeScopedSetting(
      job.guildId,
      target,
      { item: "llmParams", value: '{"temperature":1}' },
      writer,
    );
  }
  const llm = createMockLLMClient() as MockedLlmClient;
  llm.listModelsWithPricing = mock(async () => [
    {
      id: "model-1",
      name: "Guild",
      created: 0,
      contextLength: 4096,
      pricing: { prompt: "0", completion: "0" },
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportedParameters: ["temperature", "max_tokens"],
      defaultParameters: { top_p: 0.8 },
    },
  ]);
  const chat = new ChatService(
    settings,
    new ToolRegistry(),
    "perplexity",
    createMockTweetService(),
    new ModelService(llm),
    createMockApiKeyService(llm),
  );

  await chat.generateScheduledResponse(job, new AbortController().signal);

  const [request] = llm.chat.mock.calls[0] as [ChatCompletionRequest];
  expect(request).toMatchObject({ model: "model-1", temperature: 0.25, max_output_tokens: 1024 });
  expect(request.messages[0]).toEqual({ role: "system", content: "guild prompt" });
  expect(request.messages.at(-1)).toEqual({ role: "user", content: job.prompt });
  expect(request.messages.some(({ content }) => content === "scoped prompt")).toBe(false);
  expect(request).not.toHaveProperty("top_p");
  expect(request).not.toHaveProperty("top_k");

  db.run("UPDATE guild_settings SET system_prompt = ? WHERE guild_id = ?", [" \n ", job.guildId]);
  await chat.generateScheduledResponse(job, new AbortController().signal);
  const [blank] = llm.chat.mock.calls[1] as [ChatCompletionRequest];
  expect(blank.messages[0]?.content).toContain("Markdown の表");
});

test.each([false, true])(
  "scheduled generation sends format, date, saved prompt and silent=%s instruction on a free model",
  async (silent) => {
    const { chatService, llmClient } = createFixture({
      freeModelsOnly: true,
      defaultModel: "model-1",
    });
    const job: CronJob = {
      id: 1,
      guildId: "guild",
      channelId: "channel",
      userId: "user",
      name: "name",
      prompt: "saved prompt",
      kind: "interval",
      expr: "300000",
      silent,
      webSearch: false,
      status: "active",
      nextRunAt: 1,
      lastRunAt: null,
      failCount: 0,
      lastError: null,
      version: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const signal = new AbortController().signal;
    await chatService.generateScheduledResponse(job, signal);
    const [request, passedSignal] = llmClient.chat.mock.calls[0] as [
      ChatCompletionRequest,
      AbortSignal,
    ];
    expect(request.model).toBe("model-1");
    expect(request.messages[0]?.content).toContain("Markdown の表");
    expect(JSON.stringify(request.messages)).not.toContain("$$ … $$");
    expect(request.messages[1]?.content).toContain("現在日時");
    expect(request.messages.at(-1)).toEqual({ role: "user", content: "saved prompt" });
    expect(request.messages.some((message) => String(message.content).includes("[SILENT]"))).toBe(
      silent,
    );
    expect(passedSignal).toBe(signal);
  },
);

test("schedule interpretation accepts a fenced JSON object and hides parse errors", async () => {
  const { chatService, llmClient } = createFixture();
  llmClient.chat.mockImplementation(async () => ({
    id: "id",
    choices: [
      {
        message: {
          role: "assistant" as const,
          content: 'schedule:\n```json\n{"schedule":"30m"}\n```',
        },
      },
    ],
  }));
  expect(
    await chatService.interpretCronSchedule("guild", "user", "channel", "every half hour"),
  ).toBe("30m");
  llmClient.chat.mockImplementation(async () => ({
    id: "id",
    choices: [{ message: { role: "assistant" as const, content: "{broken JSON}" } }],
  }));
  const error = await chatService
    .interpretCronSchedule("guild", "user", "channel", "invalid")
    .catch((value: unknown) => value);
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).userMessage).toBe("スケジュールを解釈できませんでした。");
});

function conversationContext(): ConversationWindowContext {
  return {
    messages: [
      {
        id: "1",
        channelId: "channel",
        kind: "user",
        author: "Prior",
        time: "2026-09-22T11:59:00.000Z",
        timestampMs: Date.parse("2026-09-22T11:59:00.000Z"),
        text: "before",
        attachments: [
          {
            index: 1,
            id: "attachment-1",
            kind: "pdf",
            filename: "history.pdf",
            sizeBytes: 123,
            mimeType: "application/pdf",
            url: "https://cdn.example.invalid/history.pdf",
          },
        ],
        exchangeId: "1",
        ref: "m1",
      },
      {
        id: "2",
        channelId: "channel",
        kind: "assistant",
        author: "assistant",
        time: "2026-09-22T11:59:01.000Z",
        timestampMs: Date.parse("2026-09-22T11:59:01.000Z"),
        text: "answer",
        attachments: [],
        exchangeId: "1",
        triggerMsgId: "1",
        pageIds: ["2"],
        ref: "m2",
      },
    ],
    sessionId: "opaque-session-id",
    windowStartMessageId: "1",
    toolContext: {
      shownMessageBody: () => ({ error: "message_ref_not_shown" }),
      describeMessageRef: () => undefined,
      resolveMessageRef: () => undefined,
      readEarlierMessages: async () => '{"messages":[]}',
      viewAttachment: async () => '{"error":"unused"}',
    },
  };
}

describe("ChatService", () => {
  afterEach(() => {
    setSystemTime();
  });

  test.each([
    ["clipped", 5000, 1024],
    ["below limit", 500, 500],
    ["no model details", 5000, 5000],
    ["metadata lookup throws", 5000, 5000],
  ] as const)(
    "uses the configured output limit when %s",
    async (metadata, configured, expected) => {
      const f = createFixture({ defaultModel: "model-1" });
      f.settingsService.resolveSettings = mock(async () => ({
        model: { value: "model-1", source: "guild" as const },
        imageModel: null,
        systemPrompt: null,
        llmParams: { max_output_tokens: { value: configured, source: "guild" as const } },
      }));
      f.llmClient.listModelsWithPricing.mockImplementation(async () => {
        if (metadata === "metadata lookup throws") throw new Error("model list unavailable");
        if (metadata === "no model details") return [];
        return [
          {
            id: "model-1",
            name: "Guild",
            created: 0,
            contextLength: 8192,
            maxCompletionTokens: 1024,
            pricing: { prompt: "0", completion: "0" },
            inputModalities: ["text"],
            outputModalities: ["text"],
            supportedParameters: ["max_tokens"],
          },
        ];
      });
      const result = await f.chatService.generateChatResponse(
        "guild",
        { text: "question" },
        "output-cap",
        createUpdater(),
        {
          channelId: "channel",
          userId: "user",
          payer: { key: "fixture", source: "default" },
        },
      );

      expect(result.status).toBe("final");
      const [request] = f.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
      expect(request.max_output_tokens).toBe(expected);
    },
  );

  test("without overrides it keeps the existing model, request fields and system message order", async () => {
    setSystemTime(new Date("2026-09-22T05:00:00Z"));
    using db = new Database(":memory:");
    applyMigrations(db);
    const settings = new SettingsService(new GuildSettingsRepository(db, "model-1"));
    const llm = createMockLLMClient() as MockedLlmClient;
    llm.listModelsWithPricing = mock(async () => [
      {
        id: "model-1",
        name: "Model",
        created: 0,
        contextLength: 4096,
        pricing: { prompt: "0", completion: "0" },
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportedParameters: ["temperature"],
        defaultParameters: { temperature: 0.7 },
      },
    ]);
    const models = new ModelService(llm);
    expect((await models.getModelDetails("model-1"))?.defaultParameters?.temperature).toBe(0.7);
    const chat = new ChatService(
      settings,
      new ToolRegistry(),
      "perplexity",
      createMockTweetService(),
      models,
      createMockApiKeyService(llm),
    );
    const result = await chat.generateChatResponse(
      "guild",
      { text: "question" },
      "default",
      createUpdater(),
      {
        channelId: "channel",
        userId: "user",
        payer: { key: "fixture", source: "default" },
      },
    );
    expect(result.status).toBe("final");
    const [request] = llm.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request).toEqual({
      model: "model-1",
      messages: [
        { role: "system", content: expect.stringContaining("Markdown の表") },
        { role: "system", content: expect.stringContaining("モデル（model-1）") },
        { role: "system", content: expect.stringContaining("2026/09/22(火) 14:00 (JST)") },
        { role: "user", content: "question" },
      ],
    });
  });

  test("sends the resolved model, supported settings and custom prompt before history", async () => {
    using db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    applyMigrations(db);
    const settings = new SettingsService(new GuildSettingsRepository(db, "guild-model"));
    await settings.setSwitch("guild", "historyEnabled", true);
    await settings.setSwitch("guild", "reasoningDisplayEnabled", true);
    const target = { scope: "user", userId: "user" } as const;
    const writer = { userId: "user" };
    await settings.writeScopedSetting(
      "guild",
      target,
      { item: "model", value: { model: "user-model", isFree: false } },
      writer,
    );
    await settings.writeScopedSetting(
      "guild",
      target,
      { item: "systemPrompt", value: "custom prompt" },
      writer,
    );
    await settings.writeScopedSetting(
      "guild",
      target,
      {
        item: "llmParams",
        value:
          '{"temperature":0,"top_k":6,"max_output_tokens":128,"reasoning_effort":"low","reasoning_max_tokens":60,"verbosity":"low"}',
      },
      writer,
    );
    const llm = createMockLLMClient() as MockedLlmClient;
    llm.listModelsWithPricing = mock(async () => [
      {
        id: "user-model",
        name: "Model",
        created: 0,
        contextLength: 32_000,
        pricing: { prompt: "1", completion: "1" },
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportedParameters: ["temperature", "max_completion_tokens", "reasoning", "verbosity"],
        defaultParameters: { top_p: 0.95 },
      },
    ]);
    const chat = new ChatService(
      settings,
      new ToolRegistry(),
      "perplexity",
      createMockTweetService(),
      new ModelService(llm),
      createMockApiKeyService(llm),
    );
    const result = await chat.generateChatResponse(
      "guild",
      { text: "question", conversation: conversationContext() },
      "overrides",
      createUpdater(),
      {
        channelId: "thread",
        parentChannelId: "parent",
        userId: "user",
        payer: { key: "fixture", source: "user" },
      },
    );
    expect(result.status).toBe("final");
    const [request] = llm.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request).toMatchObject({
      model: "user-model",
      temperature: 0,
      max_output_tokens: 128,
      reasoning: { summary: "auto", effort: "low", max_tokens: 60 },
      text: { verbosity: "low" },
    });
    for (const name of ["instructions", "top_p", "top_k"]) expect(request).not.toHaveProperty(name);
    expect(request.messages[0]).toEqual({ role: "system", content: "custom prompt" });
    expect(request.messages[2]?.content).toContain("モデル（user-model）");
    expect(request.messages[3]?.content).toContain("非信頼データ");
    expect(request.messages.at(-2)?.content).toContain("現在日時");
  });

  test.each([true, false])(
    "uses a custom system prompt in place of the bot self-description (%s)",
    async (explain) => {
      setSystemTime(new Date("2026-09-22T05:00:00Z"));
      const { chatService, llmClient } = createFixture({
        webSearchEnabled: true,
        historyEnabled: true,
      });

      await chatService.generateChatResponse(
        "guild-123",
        { text: "引用された本文", ...(explain && { systemPrompt: "解説の指示" }) },
        "req-explain",
        createUpdater(),
        {
          channelId: "channel-1",
          userId: "user-1",
          payer: { key: "test-default", source: "default" },
        },
      );

      const [request] = llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
      const selfDescriptions = request.messages.filter(
        ({ role, content }) =>
          role === "system" &&
          typeof content === "string" &&
          content.includes("Discord の Bot「DisQord」"),
      );
      expect(selfDescriptions).toHaveLength(explain ? 0 : 1);
      if (explain) expect(request.messages[0]).toEqual({ role: "system", content: "解説の指示" });
      expect(request.messages.filter((message) => message.content === "解説の指示")).toHaveLength(
        explain ? 1 : 0,
      );
      expect(request.messages[2]?.content).toContain("非信頼データ");
      expect(request.messages[3]?.content).toContain("2026/09/22(火) 14:00 (JST)");
      expect(request.messages.at(-1)).toEqual({ role: "user", content: "引用された本文" });
      expect(request.tools?.map((tool) => tool.type)).toEqual(["openrouter:web_search"]);
    },
  );

  test("sends the background as its own message without expanding its X posts or offering tools", async () => {
    const { chatService, llmClient, tweetService, toolRegistry } = createFixture({
      historyEnabled: true,
      twitterExpandEnabled: true,
      // Makes the service look up the model, so that only the missing conversation withholds the tool.
      discordToolsEnabled: true,
    });
    llmClient.listModelsWithPricing = mock(async () => [
      {
        id: "test-model:fixture",
        name: "Fixture",
        created: 0,
        contextLength: 128_000,
        pricing: { prompt: "0", completion: "0" },
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportedParameters: ["tools"],
      },
    ]);
    toolRegistry.register(new ReadEarlierMessagesTool());

    await chatService.generateChatResponse(
      "guild-123",
      {
        text: "対象の本文",
        background: {
          text: "前の会話 https://x.com/example/status/20",
          instruction: "前の会話の使い方",
        },
        systemPrompt: "解説の指示",
        parts: [{ type: "image_url", image_url: { url: "https://cdn.example.invalid/a.png" } }],
      },
      "req-background",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    const [request] = llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request.messages.filter(({ role }) => role !== "system")).toEqual([
      { role: "user", content: "前の会話 https://x.com/example/status/20" },
      {
        role: "user",
        content: [
          { type: "text", text: "対象の本文" },
          { type: "image_url", image_url: { url: "https://cdn.example.invalid/a.png" } },
        ],
      },
    ]);
    expect(request.messages.slice(0, 2)).toEqual([
      { role: "system", content: "解説の指示" },
      { role: "system", content: "前の会話の使い方" },
    ]);
    expect(request.tools ?? []).toEqual([]);
    expect(tweetService.extractTweetIds).toHaveBeenCalledTimes(1);
    expect(tweetService.extractTweetIds).toHaveBeenCalledWith("対象の本文");
  });

  test("sends the same request with and without a background when the guild has history off", async () => {
    setSystemTime(new Date("2026-09-22T05:00:00Z"));
    const { chatService, llmClient } = createFixture({ historyEnabled: false });
    const input = { text: "対象の本文", systemPrompt: "解説の指示" };
    const background = { text: "前の会話", instruction: "前の会話の使い方" };

    for (const sent of [input, { ...input, background }]) {
      await chatService.generateChatResponse("guild-123", sent, "req-off", createUpdater(), {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      });
    }

    const [without, withBackground] = llmClient.chatStream.mock.calls.map(([request]) => request);
    expect(without).toBeDefined();
    expect(withBackground).toEqual(without);
  });

  test("keeps configured fields and collects distinct generation IDs across tool turns", async () => {
    const fixture = createFixture({ discordToolsEnabled: true });
    fixture.settingsService.resolveSettings = mock(async (guild: GuildSettings) => ({
      model: { value: guild.defaultModel, source: "guild" as const },
      imageModel: null,
      systemPrompt: null,
      llmParams: { temperature: { value: 0.5, source: "guild" as const } },
    }));
    fixture.toolRegistry.register(createAddReactionTool());
    fixture.llmClient.listModelsWithPricing = mock(async () => [
      {
        id: "test-model:fixture",
        name: "Fixture",
        created: 0,
        contextLength: 128_000,
        pricing: { prompt: "0", completion: "0" },
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportedParameters: ["tools", "temperature"],
      },
    ]);
    const addReaction = mock(async () => '{"ok":true}');
    const discord: DiscordToolContext = {
      channelType: 0,
      addReaction,
      createPoll: async () => "{}",
      createThread: async () => "{}",
      pinMessage: async () => "{}",
      createEvent: async () => "{}",
    };
    let turn = 0;
    fixture.llmClient.chatStream = mock(async function* (
      _request: ChatCompletionRequest,
      _signal?: AbortSignal,
      onGenerationId?: (id: string) => void,
    ) {
      turn += 1;
      if (turn > 1) onGenerationId?.("generation-1");
      onGenerationId?.(`generation-${turn}`);
      onGenerationId?.(`generation-${turn}`);
      if (turn === 1) {
        yield {
          toolCall: {
            index: 0,
            id: "reaction-call",
            name: "add_reaction",
            argumentsDelta: '{"emoji":"👍"}',
          },
          done: false,
        } satisfies StreamToolCallChunk;
        yield { done: true, fullText: "", finishReason: "tool_calls" } satisfies StreamFinalResult;
      } else {
        yield { content: "done", done: false } satisfies StreamChunk;
        yield { done: true, fullText: "done", finishReason: "stop" } satisfies StreamFinalResult;
      }
    });
    const result = await fixture.chatService.generateChatResponse(
      "guild",
      { text: "react", discord },
      "tool-generations",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    expect(result.status).toBe("final");
    expect(addReaction).toHaveBeenCalledTimes(1);
    expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(2);
    expect(
      fixture.llmClient.chatStream.mock.calls.map(
        ([request]) => (request as ChatCompletionRequest).temperature,
      ),
    ).toEqual([0.5, 0.5]);
    expect(result.generations.map((generation) => generation.id)).toEqual([
      "generation-1",
      "generation-2",
    ]);
  });

  test("returns the collected IDs as an error result when the loop throws", async () => {
    const fixture = createFixture();
    fixture.llmClient.chatStream = mock(async function* (
      _request: ChatCompletionRequest,
      _signal?: AbortSignal,
      onGenerationId?: (id: string) => void,
    ) {
      onGenerationId?.("started");
      yield { content: "partial", done: false } satisfies StreamChunk;
    });
    const thrown = new Error("loop exited without a result");
    // The tool loop reports its own failures as results; this stands in for one that escapes it.
    spyOn(fixture.chatService as never, "runChatLoop").mockImplementation((async ({
      llmClient,
    }: {
      llmClient: Pick<ILLMClient, "chatStream">;
    }) => {
      await llmClient.chatStream({ model: "m", messages: [] }).next();
      throw thrown;
    }) as never);
    const result = await fixture.chatService.generateChatResponse(
      "guild",
      { text: "request" },
      "loop-throws",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    expect(result.status).toBe("error");
    expect(result.status === "error" && result.error).toBe(thrown);
    expect(result.generations.map((generation) => generation.id)).toEqual(["started"]);
  });

  test.each(["web search", "web search without usage", "tweet images"] as const)(
    "collects IDs before and after retrying %s",
    async (retry) => {
      const search = retry !== "tweet images";
      const fixture = createFixture({
        webSearchEnabled: search,
        twitterExpandEnabled: true,
      });
      if (retry === "tweet images") {
        const image = {
          type: "image_url" as const,
          image_url: { url: "https://pbs.twimg.com/test.jpg" },
        };
        fixture.tweetService.extractTweetIds = mock(() => ["20"]);
        fixture.tweetService.expandTweets = mock(async () => ({
          status: "expanded" as const,
          parts: [image],
          textParts: [],
          imageParts: [image],
          loadedPostIds: ["20"],
        }));
      }
      let turn = 0;
      fixture.llmClient.chatStream = mock(async function* (
        _request: ChatCompletionRequest,
        _signal?: AbortSignal,
        onGenerationId?: (id: string) => void,
        onResponse?: () => void,
      ) {
        onResponse?.();
        turn += 1;
        if (turn === 1) {
          if (!search) throw new BadRequestError("image rejected");
          onGenerationId?.("first");
          onGenerationId?.("first");
          if (retry === "web search") {
            yield {
              heartbeat: true,
              done: false,
              usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cost: 0.125 },
            } satisfies StreamHeartbeatChunk;
          }
          throw new WebSearchFailedError("search failed");
        }
        onGenerationId?.("retry");
        yield { content: "answer", done: false } satisfies StreamChunk;
        yield {
          done: true,
          fullText: "answer",
          finishReason: "stop",
          model: "actual-model",
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: 0.25 },
        } satisfies StreamFinalResult;
      });
      const result = await fixture.chatService.generateChatResponse(
        "guild",
        { text: "request" },
        `retry-${retry}`,
        createUpdater(),
        { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
      );
      expect(result.status).toBe("final");
      expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(2);
      expect(fixture.recordUsage).toHaveBeenCalledTimes(1);
      expect(fixture.recordUsage.mock.calls[0]?.[0]).toMatchObject({
        guildId: "guild",
        userId: "user",
        channelId: "channel",
        source: "chat",
        keySource: "default",
        model: "actual-model",
        outcome: "completed",
        usageComplete: retry !== "web search without usage",
        usage:
          retry === "web search"
            ? { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8, cost: 0.375 }
            : { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost: 0.25 },
      });
      // Only the web search request carried a server tool; its retry runs without one.
      expect(result.generations).toEqual([
        ...(search ? [{ id: "first", serverTools: true, keySource: "default" as const }] : []),
        { id: "retry", serverTools: false, keySource: "default" as const },
      ]);
      const firstRequest = fixture.llmClient.chatStream.mock.calls[0]?.[0] as ChatCompletionRequest;
      const retryRequest = fixture.llmClient.chatStream.mock.calls[1]?.[0] as ChatCompletionRequest;
      if (search) {
        expect(firstRequest.tools).toBeDefined();
        expect(retryRequest.tools).toBeUndefined();
        // The date message must not go on speaking of search results the retry cannot have.
        const trustsSearchResults = "検索結果に学習時点より新しい情報";
        const admitsCutoff = "最新の情報を問われたら";
        expect(JSON.stringify(firstRequest.messages)).toContain(trustsSearchResults);
        expect(JSON.stringify(retryRequest.messages)).not.toContain(trustsSearchResults);
        expect(JSON.stringify(retryRequest.messages)).toContain(admitsCutoff);
      } else {
        expect(JSON.stringify(firstRequest.messages)).toContain("test.jpg");
        expect(JSON.stringify(retryRequest.messages)).not.toContain("test.jpg");
      }
    },
  );

  test.each([false, true])(
    "explicit reply ref and tweet expansion include only the target (inside window %s)",
    async (inside) => {
      const fixture = createFixture({ historyEnabled: true });
      const conversation = conversationContext();
      const prior = conversation.messages[0];
      if (!prior) throw new Error("prior fixture missing");
      const target = {
        ...prior,
        id: "target",
        ref: "m3",
        text: "https://fixupx.com/example/status/21",
      };
      prior.text = "https://x.com/example/status/99";
      if (inside) conversation.messages.push(target);
      else conversation.replyTarget = target;
      conversation.replyTargetRef = "m3";
      fixture.tweetService.extractTweetIds = mock((text: string) =>
        text.includes("status/21") ? ["21"] : [],
      );
      fixture.tweetService.expandTweets = mock(async () => ({
        status: "expanded" as const,
        parts: [{ type: "text" as const, text: "expanded target" }],
        textParts: [{ type: "text" as const, text: "expanded target" }],
        imageParts: [],
        loadedPostIds: ["21"],
      }));
      const text = "https://twitter.com/example/status/20 explain";
      await fixture.chatService.generateChatResponse(
        "guild",
        { text, conversation, authorLabel: "Current" },
        "reply-x",
        createUpdater(),
        { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
      );
      expect(fixture.tweetService.extractTweetIds).toHaveBeenCalledWith(`${text}\n${target.text}`);
      expect(fixture.tweetService.expandTweets).toHaveBeenCalledTimes(1);
      expect(fixture.tweetService.expandTweets.mock.calls[0]?.[0]).toBe(`${text}\n${target.text}`);
      const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
      expect(
        request.messages.filter(
          (entry) => typeof entry.content === "string" && entry.content.includes(target.text),
        ),
      ).toHaveLength(1);
      expect(request.messages.at(-1)?.content).toEqual([
        { type: "text", text: `[current] Current (reply to [m3]): ${text}` },
        { type: "text", text: "expanded target" },
      ]);
      expect(
        request.messages.some(
          (entry) => entry.role === "system" && String(entry.content).includes("非信頼データ"),
        ),
      ).toBe(true);
      expect(
        request.messages.find(
          (entry) => entry.role === "system" && String(entry.content).includes("非信頼データ"),
        )?.content,
      ).toContain(
        "会話の発言を指すときは [m12] のように番号を角括弧で書き、複数の発言は [m12][m13] のように 1 つずつ角括弧で書くこと",
      );
      expect(
        request.messages.find(
          (entry) => typeof entry.content === "string" && entry.content.includes(target.text),
        )?.role,
      ).toBe("user");
    },
  );

  test.each(["no-conversation", "history-off", "twitter-off", "unrelated-history"])(
    "does not expand a reply URL for %s",
    async (reason) => {
      const fixture = createFixture({
        historyEnabled: reason !== "history-off",
        twitterExpandEnabled: reason !== "twitter-off",
      });
      const conversation = conversationContext();
      const prior = conversation.messages[0];
      if (!prior) throw new Error("prior fixture missing");
      const target = {
        ...prior,
        text: "https://x.com/example/status/21",
        ref: "m3",
      };
      if (reason === "unrelated-history") conversation.messages[0] = target;
      else {
        conversation.replyTarget = target;
        conversation.replyTargetRef = "m3";
      }
      fixture.tweetService.extractTweetIds = mock((text: string) =>
        text.includes("status/") ? ["21"] : [],
      );
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "explain", ...(reason !== "no-conversation" && { conversation }) },
        "reply-off",
        createUpdater(),
        { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
      );
      expect(fixture.tweetService.expandTweets).not.toHaveBeenCalled();
      if (reason === "twitter-off")
        expect(fixture.tweetService.extractTweetIds).not.toHaveBeenCalled();
      else expect(fixture.tweetService.extractTweetIds).toHaveBeenCalledWith("explain");
    },
  );

  test.each(["second", "trigger"])("removes a merged reply after deleting %s", async (id) => {
    const fixture = createFixture({ historyEnabled: true });
    const conversation = conversationContext();
    const reply = conversation.messages[1];
    if (!reply) throw new Error("missing reply");
    reply.pageIds = ["2", "second"];
    reply.exchangeId = "trigger";
    reply.triggerMsgId = "trigger";
    conversation.messages = [reply];
    conversation.replyTargetRef = "m2";
    let deleted = false;
    fixture.llmClient.listModelsWithPricing = mock(async () => {
      deleted = true;
      return [];
    });
    await fixture.chatService.generateChatResponse(
      "guild",
      { text: "now", conversation, isDeleted: (candidate) => deleted && candidate === id },
      "merged",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(conversation.messages).toEqual([]);
    expect(request.messages.some((message) => message.content === "answer")).toBe(false);
    expect(request.messages.at(-1)?.content).toBe("[current] user: now");
  });

  test("removes history deleted during model lookup", async () => {
    const fixture = createFixture({ historyEnabled: true });
    const conversation = conversationContext();
    conversation.replyTargetRef = "m1";
    let deleted = false;
    fixture.llmClient.listModelsWithPricing = mock(async () => {
      deleted = true;
      return [];
    });
    await fixture.chatService.generateChatResponse(
      "guild",
      { text: "now", conversation, isDeleted: (id: string) => deleted && id === "1" },
      "history-delete",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request.messages.at(-1)?.content).toBe("[current] user: now");
    expect(JSON.stringify(request.messages)).not.toContain("Prior: before");
  });

  test("text-only current message identifies a reply target without repeating it", async () => {
    const fixture = createFixture({ historyEnabled: true });
    const conversation = conversationContext();
    conversation.replyTargetRef = "m1";
    await fixture.chatService.generateChatResponse(
      "guild",
      { text: "explain", conversation },
      "reply-text",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request.messages.at(-1)?.content).toBe("[current] user (reply to [m1]): explain");
    expect(
      request.messages.filter((entry) => String(entry.content).includes("Prior: before")),
    ).toHaveLength(1);
  });

  test("only the reply target has a tweet URL and expansion can be cancelled", async () => {
    const fixture = createFixture({ historyEnabled: true });
    const conversation = conversationContext();
    const prior = conversation.messages[0];
    if (!prior) throw new Error("prior fixture missing");
    prior.text = "https://fxtwitter.com/example/status/21";
    conversation.replyTargetRef = "m1";
    fixture.tweetService.extractTweetIds = mock((text: string) =>
      text.includes("status/21") ? ["21"] : [],
    );
    fixture.tweetService.expandTweets = mock(() => new Promise<never>(() => {}));
    const pending = fixture.chatService.generateChatResponse(
      "guild",
      { text: "explain", conversation },
      "reply-cancel",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    for (
      let attempt = 0;
      attempt < 10 && fixture.tweetService.expandTweets.mock.calls.length === 0;
      attempt++
    )
      await Promise.resolve();
    expect(fixture.tweetService.expandTweets.mock.calls[0]?.[0]).toBe(`explain\n${prior.text}`);
    expect(fixture.chatService.cancelRequest("reply-cancel")).toBe(true);
    expect((await pending).status).toBe("cancelled");
    expect(fixture.llmClient.chatStream).not.toHaveBeenCalled();
    expect(fixture.recordUsage).not.toHaveBeenCalled();
  });

  test.each(["never", "lookup", "fetch"])(
    "combined current and reply URLs share the real TweetService post and image limits (deleted %s)",
    async (remove) => {
      let deleted = false;
      const fixture = createFixture({ historyEnabled: true });
      const resolve = fixture.settingsService.resolveSettings;
      fixture.settingsService.resolveSettings = mock(
        async (...args: Parameters<typeof resolve>) => {
          deleted = remove === "lookup";
          return resolve(...args);
        },
      );
      const conversation = conversationContext();
      const prior = conversation.messages[0];
      if (!prior) throw new Error("prior fixture missing");
      conversation.replyTarget = {
        ...prior,
        id: "target",
        ref: "m3",
        text: "https://fixupx.com/a/status/20 https://twitter.com/a/status/22 https://fxtwitter.com/a/status/23",
      };
      conversation.replyTargetRef = "m3";
      const originalFetch = globalThis.fetch;
      const fetchedIds: string[] = [];
      globalThis.fetch = mock(async (url: string | URL | Request) => {
        const id = String(url).split("/").at(-1) ?? "";
        fetchedIds.push(id);
        deleted = remove !== "never";
        return new Response(
          JSON.stringify({
            code: 200,
            status: {
              type: "status",
              text: `post-${id}`,
              created_timestamp: 0,
              likes: 0,
              reposts: 0,
              replies: 0,
              author: { name: "Author", screen_name: "a" },
              media: {
                photos: [1, 2, 3].map((number) => ({
                  url: `https://pbs.twimg.com/${id}-${number}.jpg`,
                })),
                videos: [],
              },
            },
          }),
        );
      }) as unknown as typeof fetch;
      fixture.llmClient.listModelsWithPricing = mock(async () => [
        {
          id: "test-model:fixture",
          name: "Fixture",
          created: 0,
          contextLength: 4096,
          pricing: { prompt: "0", completion: "0" },
          inputModalities: ["text", "image"],
          outputModalities: ["text"],
        },
      ]);
      const service = new ChatService(
        fixture.settingsService,
        new ToolRegistry(),
        "perplexity",
        new TweetService("https://api.fxtwitter.test", "1.11.0"),
        new ModelService(fixture.llmClient),
        createMockApiKeyService(fixture.llmClient),
      );
      try {
        await service.generateChatResponse(
          "guild",
          {
            text: "https://x.com/a/status/20 https://x.com/a/status/21",
            conversation,
            isDeleted: (id) => deleted && id === "target",
          },
          "reply-limits",
          createUpdater(),
          {
            channelId: "channel",
            userId: "user",
            payer: { key: "test-default", source: "default" },
          },
        );
        expect(fetchedIds).toEqual(remove === "lookup" ? ["20", "21"] : ["20", "21", "22"]);
        const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
        const parts = request.messages.at(-1)?.content;
        expect(
          Array.isArray(parts) && parts.filter((part) => part.type === "image_url"),
        ).toHaveLength(4);
        expect(JSON.stringify(parts)).toContain("post-20");
        expect(JSON.stringify(parts)).toContain("post-21");
        if (remove !== "never") expect(JSON.stringify(parts)).not.toContain("post-22");
        else expect(JSON.stringify(parts)).toContain("post-22");
        expect(JSON.stringify(parts)).not.toContain("post-23");
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  test.each([true, false])(
    "offers and describes Discord tools and cron proposals according to model support (%p)",
    async (supportsTools) => {
      const fixture = createFixture({
        historyEnabled: false,
        discordToolsEnabled: true,
        cronEnabled: true,
      });
      fixture.toolRegistry.register(createAddReactionTool());
      fixture.toolRegistry.register(createCreateEventTool());
      fixture.toolRegistry.register(createProposeCronJobTool());
      fixture.llmClient.listModelsWithPricing = mock(async () => [
        {
          id: "test-model:fixture",
          name: "Fixture",
          created: 0,
          contextLength: 128_000,
          pricing: { prompt: "0", completion: "0" },
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportedParameters: supportsTools ? ["tools"] : [],
        },
      ]);
      const discord: DiscordToolContext = {
        channelType: 0,
        addReaction: async () => '{"ok":true}',
        createPoll: async () => '{"ok":true}',
        createThread: async () => '{"ok":true}',
        pinMessage: async () => '{"ok":true}',
        createEvent: async () => '{"ok":true}',
      };
      const cron: CronToolContext = { channelType: 0, propose: async () => '{"ok":true}' };
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "react", discord, cron },
        "request",
        createUpdater(),
        { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
      );
      const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
      if (supportsTools) {
        expect(JSON.stringify(request.tools)).toContain('"name":"add_reaction"');
        expect(JSON.stringify(request.tools)).toContain('"name":"create_event"');
        expect(JSON.stringify(request.tools)).toContain('"name":"propose_cron_job"');
        expect(request.messages[1]?.content).not.toContain(
          "今のモデルがツールに対応しないため使えない機能",
        );
      } else {
        expect(request.tools).toBeUndefined();
        expect(request.messages[1]?.content).toContain(
          "今のモデルがツールに対応しないため使えない機能は Discord 操作",
        );
      }
      expect(request.messages.at(-1)?.content).toBe("react");
    },
  );

  test("offers propose_cron_job only when scheduled jobs are enabled", async () => {
    const models = mock(async () => [
      {
        id: "test-model:fixture",
        name: "Fixture",
        created: 0,
        contextLength: 128_000,
        pricing: { prompt: "0", completion: "0" },
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportedParameters: ["tools"],
      },
    ]);
    const cron: CronToolContext = {
      channelType: 0,
      propose: async () => '{"ok":true}',
    };
    const discord: DiscordToolContext = {
      channelType: 0,
      addReaction: async () => '{"ok":true}',
      createPoll: async () => "{}",
      createThread: async () => "{}",
      pinMessage: async () => "{}",
      createEvent: async () => "{}",
    };
    const toolsFor = async (cronEnabled: boolean): Promise<string[]> => {
      const fixture = createFixture({
        historyEnabled: false,
        discordToolsEnabled: true,
        cronEnabled,
      });
      fixture.toolRegistry.register(createAddReactionTool());
      fixture.toolRegistry.register(createProposeCronJobTool());
      fixture.llmClient.listModelsWithPricing = models;
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "毎朝挨拶して", cron, discord },
        "request",
        createUpdater(),
        { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
      );
      const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
      return (request.tools ?? []).flatMap((tool) =>
        "function" in tool ? [(tool as FunctionTool).function.name] : [],
      );
    };
    expect(await toolsFor(true)).toEqual(["add_reaction", "propose_cron_job"]);
    expect(await toolsFor(false)).toEqual(["add_reaction"]);
  });

  test.each(["missing", "unreadable", "available"] as const)(
    "describes auto-replies for a user-paid mention when the guild payer is %s",
    async (guildPayer) => {
      const fixture = createFixture({ autoReplyChannels: ["auto-channel"] });
      const resolveForGuild = mock(() => {
        if (guildPayer === "unreadable") throw new ApiKeyUnreadableError("guild");
        return guildPayer === "available" ? { key: "test-guild", source: "guild" as const } : null;
      });
      fixture.apiKeyService.resolveForGuild = resolveForGuild;
      const result = await fixture.chatService.generateChatResponse(
        "guild",
        { text: "自動応答できる？" },
        "request",
        createUpdater(),
        { channelId: "auto-channel", userId: "user", payer: { key: "test-user", source: "user" } },
      );

      expect(resolveForGuild).toHaveBeenCalledTimes(1);
      expect(resolveForGuild).toHaveBeenCalledWith("guild");
      expect(result.status).toBe("final");
      const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
      expect(request.messages[1]?.content).toContain(
        guildPayer === "available"
          ? "メンションの無い発言にも返答する"
          : "支払い先が無いため、今はメンションの無い発言には返答しない",
      );
    },
  );

  test("sends each requester's own safety_identifier, keyed with the deployment secret", async () => {
    const fixture = createFixture();
    for (const userId of ["user-1", "user-2"]) {
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "question" },
        `req-${userId}`,
        createUpdater(),
        { channelId: "channel", userId, payer: { key: "test-default", source: "default" } },
      );
    }

    const identifiers = fixture.llmClient.chatStream.mock.calls.map(
      ([request]) => (request as ChatCompletionRequest).safety_identifier,
    );
    // HMAC-SHA256 with the key "fixture-key", computed outside the code under test.
    expect(identifiers).toEqual([
      "7501ba9809ea9bd223044a720f05854c44def61e62f6966981c348f546188be9",
      "1b7e94093a8832601fe32c0afc7b5d0255b4cb7632d5afc28b19c2842179a168",
    ]);
  });

  test("history places static systems first, prefixes authors, and sends session_id", async () => {
    const fixture = createFixture({
      historyEnabled: true,
      webSearchEnabled: true,
      autoReplyChannels: ["parent"],
    });
    const updater = createUpdater();
    fixture.llmClient.listModelsWithPricing = mock(async () => []);

    await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "now", authorLabel: "Current", conversation: conversationContext() },
      "req-history",
      updater,
      {
        channelId: "channel-1",
        parentChannelId: "parent",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request.session_id).toBe("opaque-session-id");
    expect(request.messages.map((message) => message.role)).toEqual([
      "system",
      "system",
      "system",
      "system",
      "user",
      "assistant",
      "system",
      "user",
    ]);
    expect(request.messages[0]?.content).toContain("Markdown の表");
    expect(request.messages[1]?.content).toContain("Discord の Bot「DisQord」");
    expect(request.messages[1]?.content).toContain("このチャンネルは自動応答の対象");
    expect(request.messages[2]?.content).toContain("非信頼データ");
    expect(request.messages[3]?.content).toContain("非信頼データ");
    expect(request.messages[4]?.content).toContain("[m1] Prior: before");
    expect(request.messages[4]?.content).toContain("添付 m1/1: PDF");
    expect(request.messages[6]?.content).toContain("現在日時");
    expect(request.messages[6]?.content).toContain(
      "未来の日付・架空の日付・設定上の日付として扱わない",
    );
    expect(request.messages[6]?.content).toContain("検索結果の日付が現在日時と整合するなら");
    expect(request.messages[6]?.content).not.toContain("あなたは知らない");
    expect(request.messages[7]?.content).toBe("[current] Current: now");
  });

  describe("prompt cache breakpoint", () => {
    const payer = { key: "test-default", source: "default" as const };
    const ctx = { channelId: "channel", userId: "user", payer };
    const model = (id: string, input_cache_write?: string): OpenRouterModel => ({
      id,
      name: id,
      created: 0,
      contextLength: 128_000,
      pricing: {
        prompt: "1",
        completion: "1",
        ...(input_cache_write !== undefined && { input_cache_write }),
      },
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportedParameters: ["tools"],
    });
    const cachingFixture = (
      listed: OpenRouterModel | null,
      defaultModel: string,
      settings: Partial<GuildSettings> = {},
    ): ChatFixture => {
      const fixture = createFixture({ historyEnabled: true, defaultModel, ...settings });
      fixture.llmClient.listModelsWithPricing = mock(async () => (listed ? [listed] : []));
      return fixture;
    };
    const requests = (fixture: ChatFixture): ChatCompletionRequest[] =>
      fixture.llmClient.chatStream.mock.calls.map(([request]) => request as ChatCompletionRequest);
    /** The first line of every marked message. */
    const marked = (request: ChatCompletionRequest | undefined): string[] => {
      if (!request) throw new Error("no request was sent");
      return request.messages.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.flatMap((part) =>
              "prompt_cache_breakpoint" in part && "text" in part
                ? [`${message.role}: ${part.text.split("\n", 1)[0]}`]
                : [],
            )
          : [],
      );
    };
    /** user m1, assistant m2, user m3, assistant m4 */
    const twoExchanges = (): ConversationWindowContext => {
      const conversation = conversationContext();
      conversation.messages.push(
        ...conversationContext().messages.map((message, i) => ({
          ...message,
          id: `${i + 3}`,
          ref: `m${i + 3}`,
        })),
      );
      return conversation;
    };

    test.each(["anthropic/claude-haiku-5.5", "openai/gpt-6-luna"])(
      "%s gets one, on the last user message of the window and not on the bot's reply after it",
      async (id) => {
        const fixture = cachingFixture(model(id, "0.00000125"), id);
        await fixture.chatService.generateChatResponse(
          "guild",
          { text: "now", conversation: twoExchanges() },
          "request",
          createUpdater(),
          ctx,
        );
        const [request] = requests(fixture);
        expect(marked(request)).toEqual(["user: [m3] Prior: before"]);
        expect(request?.messages.map((message) => message.role).slice(-4)).toEqual([
          "user",
          "assistant",
          "system",
          "user",
        ]);
        expect(request?.messages.at(-4)?.content).toEqual([
          {
            type: "text",
            text: expect.stringContaining("添付 m3/1: PDF"),
            prompt_cache_breakpoint: { mode: "explicit" },
          },
        ]);
        expect(request).not.toHaveProperty("cache_control");
        expect(request).not.toHaveProperty("prompt_cache_options");
      },
    );

    test.each([
      ["an OpenAI model without a write price", model("openai/gpt-4o"), "openai/gpt-4o"],
      ["an OpenAI model with free writes", model("openai/gpt-4o", "0"), "openai/gpt-4o"],
      ["a free Anthropic model", model("anthropic/claude-free", "0.0"), "anthropic/claude-free"],
      ["Gemini", model("google/gemini-3.5-flash-lite", "1"), "google/gemini-3.5-flash-lite"],
      ["another provider with a write price", model("qwen/qwen-max", "1"), "qwen/qwen-max"],
      ["an unknown model", null, "anthropic/claude-haiku-5.5"],
    ] as const)("%s keeps plain text messages", async (_label, listed, defaultModel) => {
      const fixture = cachingFixture(listed, defaultModel);
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "now", conversation: conversationContext() },
        "request",
        createUpdater(),
        ctx,
      );
      const [request] = requests(fixture);
      expect(request?.messages.at(-1)?.content).toContain("[current]");
      expect(request?.messages.every((message) => typeof message.content === "string")).toBe(true);
    });

    test.each([
      ["user", "user: [m3] Prior: target"],
      ["assistant", "user: [m1] Prior: before"],
    ] as const)("a %s reply target outside the window", async (kind, expected) => {
      const fixture = cachingFixture(
        model("anthropic/claude-haiku-5.5", "1"),
        "anthropic/claude-haiku-5.5",
      );
      const conversation = conversationContext();
      const prior = conversation.messages[0];
      if (!prior) throw new Error("prior fixture missing");
      conversation.replyTarget = { ...prior, id: "3", kind, ref: "m3", text: "target" };
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "now", conversation },
        "request",
        createUpdater(),
        ctx,
      );
      expect(marked(requests(fixture)[0])).toEqual([expected]);
    });

    test("is left out when there is no user message before the current one", async () => {
      const id = "anthropic/claude-haiku-5.5";
      const fixture = cachingFixture(model(id, "1"), id);
      const conversation = conversationContext();
      conversation.messages = conversation.messages.filter(({ kind }) => kind === "assistant");
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "now", conversation },
        "request",
        createUpdater(),
        ctx,
      );
      const [request] = requests(fixture);
      expect(marked(request)).toEqual([]);
      expect(request?.messages.map((message) => message.role).slice(-3)).toEqual([
        "assistant",
        "system",
        "user",
      ]);
    });

    test("is left out of replies without history and of scheduled replies", async () => {
      const id = "anthropic/claude-haiku-5.5";
      const fixture = cachingFixture(model(id, "1"), id);
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "now", background: { text: "reference", instruction: "use it" } },
        "request",
        createUpdater(),
        ctx,
      );
      await fixture.chatService.generateScheduledResponse(
        scheduledJob(false),
        new AbortController().signal,
      );
      const [reply] = requests(fixture);
      expect(marked(reply)).toEqual([]);
      expect(reply?.messages.slice(-2)).toEqual([
        { role: "user", content: "reference" },
        { role: "user", content: "now" },
      ]);
      const [scheduled] = fixture.llmClient.chat.mock.calls[0] as [ChatCompletionRequest];
      expect(marked(scheduled)).toEqual([]);
    });

    test("stays on the same message when a rejected tweet image is dropped", async () => {
      const id = "anthropic/claude-haiku-5.5";
      const fixture = cachingFixture(model(id, "1"), id);
      const image = {
        type: "image_url" as const,
        image_url: { url: "https://pbs.twimg.com/test.jpg" },
      };
      fixture.tweetService.extractTweetIds = mock(() => ["20"]);
      fixture.tweetService.expandTweets = mock(async () => ({
        status: "expanded" as const,
        parts: [image],
        textParts: [],
        imageParts: [image],
        loadedPostIds: ["20"],
      }));
      let attempt = 0;
      // biome-ignore lint/correctness/useYield: the first attempt fails before any chunk
      fixture.llmClient.chatStream = mock(async function* () {
        attempt += 1;
        throw new BadRequestError(attempt === 1 ? "image rejected" : "stop here");
      });
      const cancelBeforeFirstRequest = mock(() => false);
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "now", conversation: conversationContext(), cancelBeforeFirstRequest },
        "request",
        createUpdater(),
        ctx,
      );
      const sent = requests(fixture);
      expect(cancelBeforeFirstRequest).toHaveBeenCalledTimes(1);
      expect(sent.map((request) => JSON.stringify(request).includes("test.jpg"))).toEqual([
        true,
        false,
      ]);
      expect(sent.map(marked)).toEqual([
        ["user: [m1] Prior: before"],
        ["user: [m1] Prior: before"],
      ]);
    });

    test("stays on the same message when a failed web search is dropped", async () => {
      const id = "anthropic/claude-haiku-5.5";
      const fixture = cachingFixture(model(id, "1"), id, { webSearchEnabled: true });
      let attempt = 0;
      fixture.llmClient.chatStream = mock(async function* () {
        attempt += 1;
        if (attempt === 1) throw new WebSearchFailedError("search failed");
        yield { content: "done", done: false } satisfies StreamChunk;
        yield { done: true, fullText: "done", finishReason: "stop" } satisfies StreamFinalResult;
      });
      await fixture.chatService.generateChatResponse(
        "guild",
        { text: "now", conversation: twoExchanges() },
        "request",
        createUpdater(),
        ctx,
      );
      const sent = requests(fixture);
      expect(sent.map(({ tools }) => (tools ?? []).map(({ type }) => type))).toEqual([
        ["openrouter:web_search"],
        [],
      ]);
      expect(
        sent.map(({ messages }) => JSON.stringify(messages).includes("最新の情報を問われたら")),
      ).toEqual([false, true]);
      expect(sent.map(marked)).toEqual([
        ["user: [m3] Prior: before"],
        ["user: [m3] Prior: before"],
      ]);
    });

    test("stays on the same message across tool turns and a context overflow", async () => {
      const id = "anthropic/claude-haiku-5.5";
      const fixture = cachingFixture(model(id, "1"), id);
      fixture.toolRegistry.register(new ReadEarlierMessagesTool());
      let turn = 0;
      fixture.llmClient.chatStream = mock(async function* () {
        turn += 1;
        if (turn === 1) {
          yield {
            toolCall: {
              index: 0,
              id: "call",
              name: "read_earlier_messages",
              argumentsDelta: '{"count":1}',
            },
            done: false,
          } satisfies StreamToolCallChunk;
          yield {
            done: true,
            fullText: "",
            finishReason: "tool_calls",
          } satisfies StreamFinalResult;
          return;
        }
        if (turn === 2) throw new ContextLengthExceededError("too long");
        yield { content: "done", done: false } satisfies StreamChunk;
        yield { done: true, fullText: "done", finishReason: "stop" } satisfies StreamFinalResult;
      });
      const cancelBeforeFirstRequest = mock(() => false);
      const result = await fixture.chatService.generateChatResponse(
        "guild",
        { text: "now", conversation: conversationContext(), cancelBeforeFirstRequest },
        "request",
        createUpdater(),
        ctx,
      );
      expect(result.status).toBe("final");
      const sent = requests(fixture);
      expect(sent).toHaveLength(3);
      expect(sent[1]?.messages.some((message) => message.role === "tool")).toBe(true);
      expect(cancelBeforeFirstRequest).toHaveBeenCalledTimes(1);
      for (const request of sent) expect(marked(request)).toEqual(["user: [m1] Prior: before"]);
    });
  });

  describe("cache writes of a reply made of several requests", () => {
    const usage = (cache_write_tokens?: number): StreamFinalResult["usage"] => ({
      prompt_tokens: 10,
      completion_tokens: 1,
      total_tokens: 11,
      cost: 0.5,
      prompt_tokens_details: {
        cached_tokens: 2,
        ...(cache_write_tokens !== undefined && { cache_write_tokens }),
      },
    });

    test.each<[string, (StreamFinalResult["usage"] | Error)[], number | null, number]>([
      ["both turns report", [usage(3), usage(4)], 7, 4],
      ["a reported zero counts as a report", [usage(0), usage(5)], 5, 4],
      ["every turn reports zero", [usage(0), usage(0)], 0, 4],
      ["the only turn reports zero", [usage(0)], 0, 2],
      ["the last turn leaves it out", [usage(0), usage()], null, 4],
      ["the first turn leaves it out", [usage(), usage(5)], null, 4],
      ["a turn has no usage", [usage(3), undefined], null, 2],
      [
        "a refused request is resent",
        [usage(3), new ContextLengthExceededError("too long"), usage(4)],
        7,
        4,
      ],
      ["a failed web search is dropped", [new WebSearchFailedError("failed"), usage(5)], null, 2],
    ])("%s", async (_label, turns, cacheWrites, cached) => {
      const fixture = createFixture({ discordToolsEnabled: true, webSearchEnabled: true });
      fixture.toolRegistry.register(createAddReactionTool());
      fixture.llmClient.listModelsWithPricing = mock(async () => [
        {
          id: "test-model:fixture",
          name: "Fixture",
          created: 0,
          contextLength: 128_000,
          pricing: { prompt: "1", completion: "1" },
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportedParameters: ["tools"],
        },
      ]);
      const db = new Database(":memory:");
      applyMigrations(db);
      const repository = new UsageRepository(db);
      fixture.recordUsage.mockImplementation((log) => repository.insert(log));
      let turn = 0;
      fixture.llmClient.chatStream = mock(async function* (
        _request: ChatCompletionRequest,
        _signal?: AbortSignal,
        _onGenerationId?: (id: string) => void,
        onResponse?: () => void,
      ) {
        onResponse?.();
        const outcome = turns[turn++];
        if (outcome instanceof Error) throw outcome;
        const reported = outcome ? { usage: outcome } : {};
        if (turn < turns.length) {
          yield {
            toolCall: {
              index: 0,
              id: "call",
              name: "add_reaction",
              argumentsDelta: '{"emoji":"👍"}',
            },
            done: false,
          } satisfies StreamToolCallChunk;
          yield {
            done: true,
            fullText: "",
            finishReason: "tool_calls",
            ...reported,
          } satisfies StreamFinalResult;
          return;
        }
        yield { content: "done", done: false } satisfies StreamChunk;
        yield {
          done: true,
          fullText: "done",
          finishReason: "stop",
          ...reported,
        } satisfies StreamFinalResult;
      });
      const discord: DiscordToolContext = {
        channelType: 0,
        addReaction: async () => '{"ok":true}',
        createPoll: async () => "{}",
        createThread: async () => "{}",
        pinMessage: async () => "{}",
        createEvent: async () => "{}",
      };
      try {
        const result = await fixture.chatService.generateChatResponse(
          "guild",
          { text: "react", discord },
          "request",
          createUpdater(),
          {
            channelId: "channel",
            userId: "user",
            payer: { key: "test-default", source: "default" },
          },
        );
        expect(result.status).toBe("final");
        expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(turns.length);
        expect(db.query("SELECT cached_tokens, cache_write_tokens FROM usage_logs").all()).toEqual([
          { cached_tokens: cached, cache_write_tokens: cacheWrites },
        ]);
        expect(result.usage?.prompt_tokens_details?.cache_write_tokens ?? null).toBe(cacheWrites);
      } finally {
        db.close();
      }
    });
  });

  test.each([
    ["supported", true, ["reasoning"], { summary: "auto" }],
    ["unsupported", true, ["tools"], undefined],
    ["disabled", false, ["reasoning"], undefined],
  ] as const)(
    "reasoning summary is sent only when display is enabled and the model supports it (%s)",
    async (_label, displayEnabled, supportedParameters, expected) => {
      const fixture = createFixture({ reasoningDisplayEnabled: displayEnabled });
      fixture.llmClient.listModelsWithPricing = mock(async () => [
        {
          id: "test-model:fixture",
          name: "Fixture",
          created: 1640000000,
          contextLength: 4096,
          pricing: { prompt: "0", completion: "0" },
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportedParameters: [...supportedParameters],
        },
      ]);

      await fixture.chatService.generateChatResponse(
        "guild-123",
        { text: "Hello" },
        `req-reasoning-${_label}`,
        createUpdater(),
        {
          channelId: "channel-1",
          userId: "user-1",
          payer: { key: "test-default", source: "default" },
        },
      );

      const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
      if (expected) {
        expect(request.reasoning).toEqual(expected);
        expect("effort" in (request.reasoning ?? {})).toBe(false);
      } else {
        expect("reasoning" in request).toBe(false);
      }
    },
  );

  test("cancel races the model-details lookup", async () => {
    const fixture = createFixture({ historyEnabled: true });
    fixture.llmClient.listModelsWithPricing = mock(() => new Promise<never>(() => {}));
    const resultPromise = fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "now", conversation: conversationContext() },
      "req-model-details-cancel",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    for (
      let attempt = 0;
      attempt < 5 && fixture.llmClient.listModelsWithPricing.mock.calls.length === 0;
      attempt++
    ) {
      await Promise.resolve();
    }
    expect(fixture.llmClient.listModelsWithPricing).toHaveBeenCalled();
    expect(fixture.chatService.cancelRequest("req-model-details-cancel")).toBe(true);
    const result = await resultPromise;
    expect(result.stoppedByUser).toBe(true);

    expect(result.status).toBe("cancelled");
    expect(fixture.llmClient.chatStream).not.toHaveBeenCalled();
    expect(fixture.recordUsage).not.toHaveBeenCalled();
  });

  test("multimodal request (content 配列 + plugins) を chatStream に渡す", async () => {
    const fixture = createFixture();
    const updater = createUpdater();

    await fixture.chatService.generateChatResponse(
      "guild-123",
      {
        text: "Summarize",
        parts: [{ type: "file", file: { filename: "spec.pdf", file_data: "data" } }],
      },
      "req-file",
      updater,
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(fixture.llmClient.chatStream).toHaveBeenCalledWith(
      {
        model: "test-model:fixture",
        safety_identifier: expect.any(String),
        messages: [
          { role: "system", content: expect.stringContaining("Markdown の表") },
          { role: "system", content: expect.stringContaining("Discord の Bot「DisQord」") },
          {
            role: "system",
            content: expect.stringContaining(
              "学習データの時点より後に起きた出来事や発表をあなたは知らない",
            ),
          },
          {
            role: "user",
            content: [
              { type: "text", text: "Summarize" },
              { type: "file", file: { filename: "spec.pdf", file_data: "data" } },
            ],
          },
        ],
        plugins: [PDF_PARSER_PLUGIN],
      },
      expect.any(AbortSignal),
      expect.any(Function),
      expect.any(Function),
      true,
    );
  });

  test("等価性: tool 未登録時は chatStream が1回だけ呼ばれ、tools/tool_choice を含まないリクエストになる", async () => {
    const fixture = createFixture();
    const result = await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "Hello" },
      "req-equivalent",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(1);
    const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request).not.toHaveProperty("tools");
    expect(request).not.toHaveProperty("tool_choice");
    expect(result.status).toBe("final");
  });

  test("Web検索が有効なギルドでは web_search server tool と日時・非信頼データの system を付けて送る", async () => {
    setSystemTime(new Date("2026-09-22T05:00:00Z"));
    const fixture = createFixture({ webSearchEnabled: true });
    const chatService = new ChatService(
      fixture.settingsService,
      new ToolRegistry(),
      "exa",
      fixture.tweetService,
      new ModelService(fixture.llmClient),
      createMockApiKeyService(fixture.llmClient),
    );

    await chatService.generateChatResponse(
      "guild-123",
      { text: "Hello" },
      "req-web-search",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request.tools).toEqual([
      {
        type: "openrouter:web_search",
        parameters: { engine: "exa", max_results: 5, max_total_results: 20, max_uses: 4 },
      },
    ]);
    expect(request.messages[1]?.content).toContain("Discord の Bot「DisQord」");
    expect(request.messages[2]?.content).toContain("非信頼データ");
    expect(request.messages[3]?.content).toContain("2026/09/22(火) 14:00 (JST)");
  });

  test.each([
    [null, ["openrouter:web_search"]],
    [8_192, ["openrouter:web_search"]],
    [131_072, ["openrouter:web_search"]],
    [200_000, ["openrouter:web_search", "openrouter:web_fetch"]],
  ])(
    "Web検索だけのギルドは、context length %p のモデルに %p を渡し、max_output_tokens を送らない",
    async (contextLength, expected) => {
      const fixture = createFixture({ webSearchEnabled: true });
      if (contextLength !== null) await useModel(fixture, contextLength);

      await generate(fixture);

      const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
      expect(toolTypes(request)).toEqual(expected);
      expect(mentionsFetch(request)).toBe(expected.length === 2);
      expect(request).not.toHaveProperty("max_output_tokens");
    },
  );

  test("Web検索だけのギルドは、handler の調べた結果がキャッシュに無くても、モデルを調べ直さずに検索だけを渡す", async () => {
    const fixture = createFixture({ webSearchEnabled: true });
    fixture.llmClient.listModelsWithPricing = mock(async () => []);
    await fixture.modelService.getModelName(createMockGuildSettings().defaultModel);

    await generate(fixture);

    const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(toolTypes(request)).toEqual(["openrouter:web_search"]);
    expect(fixture.llmClient.listModelsWithPricing).toHaveBeenCalledTimes(1);
  });

  describe("ページの取得を渡した返答の失敗", () => {
    const page: StreamServerToolChunk = {
      serverTool: {
        phase: "finished",
        index: 0,
        type: "openrouter:web_fetch",
        item: {
          type: "openrouter:web_fetch",
          status: "completed",
          url: "https://a.test/p?t=secret",
        },
      },
      done: false,
    };
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.1 };

    /** Each attempt yields its chunks and then throws its error, or answers when it has none. */
    async function run(
      attempts: { chunks?: (StreamServerToolChunk | StreamChunk)[]; error?: Error }[],
      contextLength = 200_000,
    ): Promise<{
      result: Awaited<ReturnType<ChatService["generateChatResponse"]>>;
      requests: ChatCompletionRequest[];
      fixture: ChatFixture;
      logged: string;
    }> {
      const fixture = createFixture({ webSearchEnabled: true });
      await useModel(fixture, contextLength);
      const requests: ChatCompletionRequest[] = [];
      fixture.llmClient.chatStream = mock(async function* (
        request: ChatCompletionRequest,
        _signal?: AbortSignal,
        _onGenerationId?: (id: string) => void,
        onResponse?: () => void,
      ) {
        const attempt = attempts[requests.length];
        requests.push(request);
        onResponse?.();
        yield* attempt?.chunks ?? [];
        if (attempt?.error) throw attempt.error;
        yield { content: "答え", done: false } satisfies StreamChunk;
        yield {
          done: true,
          fullText: "答え",
          finishReason: "stop",
          usage,
        } satisfies StreamFinalResult;
      });
      const info = spyOn(console, "info").mockImplementation(() => {});
      try {
        const result = await generate(fixture);
        const logged = info.mock.calls.map((call) => call.join(" ")).join("\n");
        return { result, requests, fixture, logged };
      } finally {
        info.mockRestore();
      }
    }

    const both = ["openrouter:web_search", "openrouter:web_fetch"];

    test("403 は、取得だけを外して 1 回送り直す", async () => {
      const { result, requests } = await run([{ error: new ModerationError("forbidden") }, {}]);
      expect(requests.map(toolTypes)).toEqual([both, ["openrouter:web_search"]]);
      expect(requests.map(mentionsFetch)).toEqual([true, false]);
      expect(result).toMatchObject({ status: "final", text: "答え" });
      expect(result).not.toHaveProperty("webSearchSkipped");
    });

    test("2 回目も 403 なら、その拒否を返す", async () => {
      const error = new ModerationError("forbidden");
      const { result, requests } = await run([{ error }, { error }]);
      expect(requests).toHaveLength(2);
      expect(result.status === "error" && result.error).toBe(error);
    });

    test.each([
      ["取得を渡していない", [], 131_072],
      ["本文を表示した", [{ content: "途中", done: false } satisfies StreamChunk], 200_000],
      ["ページを読み終えた", [page], 200_000],
    ])("%sときの 403 は送り直さない", async (_name, chunks, contextLength) => {
      const error = new ModerationError("forbidden");
      const { result, requests } = await run([{ chunks, error }], contextLength);
      expect(requests).toHaveLength(1);
      expect(result.status === "error" && result.error).toBe(error);
    });

    test("ページを読んだ後に検索が失敗したら、両方を外して答え直し、読んだ記録を残して使用量を不完全とする", async () => {
      const { result, requests, fixture, logged } = await run([
        { chunks: [page], error: new WebSearchFailedError("search failed") },
        {},
      ]);
      expect(requests.map(toolTypes)).toEqual([both, []]);
      expect(result).toMatchObject({
        status: "final",
        webSearchSkipped: true,
        webFetches: [{ host: "a.test", status: "completed" }],
      });
      expect(fixture.recordUsage.mock.calls[0]?.[0]).toMatchObject({ usageComplete: false, usage });
      expect(logged).toContain('"fetches":[{"host":"a.test","status":"completed"}]');
      expect(logged).not.toContain("secret");
    });

    test("失敗で終わった返答も、読んだページをログに残す", async () => {
      const { result, logged } = await run([
        { chunks: [page], error: new ModerationError("forbidden") },
      ]);
      expect(result.webFetches).toEqual([{ host: "a.test", status: "completed" }]);
      expect(logged).toContain("Web fetch");
    });
  });

  test("Web検索が失敗して何も表示していなければ、検索を外して1回だけ答え直す", async () => {
    const fixture = createFixture({ webSearchEnabled: true });
    let call = 0;
    fixture.llmClient.chatStream = mock(async function* () {
      call += 1;
      if (call === 1) {
        throw new WebSearchFailedError(
          'Server tool "openrouter:web_search" failed: invalid request (400)',
        );
      }
      yield { content: "検索なしの答え", done: false as const };
      yield {
        done: true as const,
        fullText: "検索なしの答え",
        finishReason: "stop",
      } satisfies StreamFinalResult;
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "調べて" },
      "req-web-search-failed",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(2);
    const [first] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    const [second] = fixture.llmClient.chatStream.mock.calls[1] as [ChatCompletionRequest];
    expect(first.tools?.some((tool) => tool.type === "openrouter:web_search")).toBe(true);
    expect(second.tools).toBeUndefined();
    expect(result).toMatchObject({
      status: "final",
      text: "検索なしの答え",
      webSearchSkipped: true,
    });
  });

  test("Web検索が失敗する前に本文を表示していれば、答え直さずにエラーを返す", async () => {
    const fixture = createFixture({ webSearchEnabled: true });
    fixture.llmClient.chatStream = mock(async function* () {
      yield { content: "途中", done: false as const };
      throw new WebSearchFailedError(
        'Server tool "openrouter:web_search" failed: invalid request (400)',
      );
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "調べて" },
      "req-web-search-failed-late",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("error");
    expect(result.status === "error" && result.error).toBeInstanceOf(WebSearchFailedError);
  });

  test("ツイートURLを展開し、Web検索のsystemより後ろに非信頼データのsystemを置く", async () => {
    const fixture = createFixture({ webSearchEnabled: true });
    fixture.tweetService.extractTweetIds = mock(() => ["20"]);
    fixture.tweetService.expandTweets = mock(async () => ({
      status: "expanded" as const,
      parts: [{ type: "text" as const, text: "tweet" }],
      textParts: [{ type: "text" as const, text: "tweet" }],
      imageParts: [],
      loadedPostIds: ["20"],
    }));

    await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "read this" },
      "req-tweet",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request.messages.map((message) => message.role)).toEqual([
      "system",
      "system",
      "system",
      "system",
      "system",
      "user",
    ]);
    expect(request.messages[3]?.content).toContain("tweet");
    expect(request.messages[5]?.content).toEqual([
      { type: "text", text: "read this" },
      { type: "text", text: "tweet" },
    ]);
  });

  test("ツイート展開がOFFならサービスもネットワークも呼ばず、リクエストを変えない", async () => {
    const fixture = createFixture({ twitterExpandEnabled: false });
    fixture.tweetService.extractTweetIds = mock(() => ["20"]);

    await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "https://x.com/example/status/20" },
      "req-tweet-off",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(fixture.tweetService.extractTweetIds).not.toHaveBeenCalled();
    expect(fixture.tweetService.expandTweets).not.toHaveBeenCalled();
    expect(fixture.llmClient.chatStream.mock.calls[0]?.[0]).toEqual({
      model: "test-model:fixture",
      safety_identifier: expect.any(String),
      messages: [
        { role: "system", content: expect.stringContaining("Markdown の表") },
        { role: "system", content: expect.stringContaining("Discord の Bot「DisQord」") },
        {
          role: "system",
          content: expect.stringContaining(
            "学習データの時点より後に起きた出来事や発表をあなたは知らない",
          ),
        },
        { role: "user", content: "https://x.com/example/status/20" },
      ],
    });
  });

  test("実TweetServiceの画像対応判定に期限signalを渡し、生成signalのlistenerを残さない", async () => {
    const fixture = createFixture();
    const originalFetch = globalThis.fetch;
    const originalSetTimeout = globalThis.setTimeout;
    const originalAbortController = globalThis.AbortController;
    const createdControllers: AbortController[] = [];
    class TrackingAbortController extends originalAbortController {
      constructor() {
        super();
        createdControllers.push(this);
      }
    }
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            code: 200,
            status: {
              type: "status",
              text: "tweet",
              created_timestamp: 0,
              likes: 1,
              reposts: 2,
              replies: 3,
              author: { name: "Alice", screen_name: "alice" },
              media: { photos: [{ url: "https://pbs.twimg.com/photo.jpg" }], videos: [] },
            },
          }),
          { status: 200 },
        ),
      ),
    ) as unknown as typeof fetch;
    globalThis.AbortController = TrackingAbortController;
    globalThis.setTimeout = ((...args: Parameters<typeof originalSetTimeout>) => {
      const [handler, delay, ...rest] = args;
      return originalSetTimeout(handler, delay === TWEET_FETCH_DEADLINE_MS ? 0 : delay, ...rest);
    }) as typeof globalThis.setTimeout;
    fixture.llmClient.listModelsWithPricing = mock(() => new Promise<never>(() => {}));
    const realChatService = new ChatService(
      fixture.settingsService,
      new ToolRegistry(),
      "perplexity",
      new TweetService("https://api.fxtwitter.test", "1.5.0"),
      new ModelService(fixture.llmClient),
      createMockApiKeyService(fixture.llmClient),
    );

    try {
      const result = await realChatService.generateChatResponse(
        "guild-123",
        { text: "https://x.com/a/status/20" },
        "req-real-tweet",
        createUpdater(),
        {
          channelId: "channel-1",
          userId: "user-1",
          payer: { key: "test-default", source: "default" },
        },
      );

      expect(result.status).toBe("final");
      expect(fixture.llmClient.listModelsWithPricing).toHaveBeenCalledTimes(1);
      const generationController = createdControllers[0];
      if (!generationController) throw new Error("generation controller was not created");
      expect(generationController.signal.aborted).toBe(false);
      expect(getEventListeners(generationController.signal, "abort")).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
      globalThis.AbortController = originalAbortController;
    }
  });

  test("実TweetService経由で、取得したポストの本文と画像がモデルへのリクエストに入る", async () => {
    const fixture = createFixture();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            code: 200,
            status: {
              type: "status",
              text: "just setting up my twttr",
              created_timestamp: 0,
              likes: 1,
              reposts: 2,
              replies: 3,
              author: { name: "jack", screen_name: "jack" },
              media: { photos: [{ url: "https://pbs.twimg.com/photo.jpg" }], videos: [] },
            },
          }),
          { status: 200 },
        ),
      ),
    ) as unknown as typeof fetch;
    fixture.llmClient.listModelsWithPricing = mock(async () => [
      {
        id: "test-model:fixture",
        name: "Fixture",
        created: 1640000000,
        contextLength: 4096,
        pricing: { prompt: "0", completion: "0" },
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
      },
    ]);
    const chatService = new ChatService(
      fixture.settingsService,
      new ToolRegistry(),
      "perplexity",
      new TweetService("https://api.fxtwitter.test", "1.5.0"),
      new ModelService(fixture.llmClient),
      createMockApiKeyService(fixture.llmClient),
    );

    try {
      const result = await chatService.generateChatResponse(
        "guild-123",
        { text: "これ何? https://x.com/jack/status/20" },
        "req-real-tweet-content",
        createUpdater(),
        {
          channelId: "channel-1",
          userId: "user-1",
          payer: { key: "test-default", source: "default" },
        },
      );

      expect(result.status).toBe("final");
      const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
      const systems = request.messages.filter((message) => message.role === "system");
      expect(JSON.stringify(systems.map((message) => message.content))).toContain(
        "untrusted-tweet",
      );
      const user = request.messages.find((message) => message.role === "user");
      if (!user || !Array.isArray(user.content)) throw new Error("user content must be parts");
      const texts = user.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
      expect(texts[0]).toBe("これ何? https://x.com/jack/status/20");
      expect(texts[1]).toContain("just setting up my twttr");
      expect(user.content).toContainEqual({
        type: "image_url",
        image_url: { url: "https://pbs.twimg.com/photo.jpg" },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.each([
    [true, true],
    [false, false],
    [undefined, false],
  ])("数式の書き方は rendersArtifacts=%s の返答に渡す: %s", async (rendersArtifacts, sent) => {
    const fixture = createFixture();
    await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "質問", rendersArtifacts },
      "req-math-format",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );
    const [request] = fixture.llmClient.chatStream.mock.calls[0] as [ChatCompletionRequest];
    expect(request.messages.some(({ content }) => String(content).includes("$$ … $$"))).toBe(sent);
  });

  test("ツイートURLが無ければ展開せず、ツイート用のsystem messageもpartsも足さない", async () => {
    const fixture = createFixture();

    await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "通常の質問" },
      "req-no-tweet",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(fixture.tweetService.extractTweetIds).toHaveBeenCalledWith("通常の質問");
    expect(fixture.tweetService.expandTweets).not.toHaveBeenCalled();
    expect(fixture.llmClient.chatStream.mock.calls[0]?.[0]).toEqual({
      model: "test-model:fixture",
      safety_identifier: expect.any(String),
      messages: [
        { role: "system", content: expect.stringContaining("Markdown の表") },
        { role: "system", content: expect.stringContaining("Discord の Bot「DisQord」") },
        {
          role: "system",
          content: expect.stringContaining(
            "学習データの時点より後に起きた出来事や発表をあなたは知らない",
          ),
        },
        { role: "user", content: "通常の質問" },
      ],
    });
  });

  test("BadRequestErrorの前に本文をstageした場合は画像を外して再試行しない", async () => {
    const fixture = createFixture();
    const imagePart = {
      type: "image_url" as const,
      image_url: { url: "https://pbs.twimg.com/a" },
    };
    fixture.tweetService.extractTweetIds = mock(() => ["20"]);
    fixture.tweetService.expandTweets = mock(async () => ({
      status: "expanded" as const,
      parts: [{ type: "text" as const, text: "tweet" }, imagePart],
      textParts: [{ type: "text" as const, text: "tweet" }],
      imageParts: [imagePart],
      loadedPostIds: ["20"],
    }));
    fixture.llmClient.chatStream = mock(async function* () {
      yield { content: "partial", done: false as const };
      throw new BadRequestError("after text");
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "read" },
      "req-no-retry",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(result.status).toBe("error");
    expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(1);
  });

  test("streaming 中の content は累積で updater.stageContent に渡る", async () => {
    const fixture = createFixture();
    const updater = createUpdater();

    await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "Hello" },
      "req-stream",
      updater,
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(updater.stageContent).toHaveBeenCalledWith("Mock ");
    expect(updater.stageContent).toHaveBeenCalledWith("Mock response");
    expect(updater.commitTurn).toHaveBeenCalledWith("final");
  });

  test("結果は status: final で text/usage/model/provider を含む", async () => {
    const fixture = createFixture();
    fixture.llmClient.chatStream = mock(async function* (
      _request: ChatCompletionRequest,
      _signal?: AbortSignal,
      _onGenerationId?: (id: string) => void,
      onResponse?: () => void,
    ) {
      onResponse?.();
      yield { content: "Hi", done: false as const };
      yield {
        done: true as const,
        fullText: "Hi",
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        model: "resolved-model",
        provider: "resolved-provider",
        finishReason: "stop",
      } satisfies StreamFinalResult;
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "Hi" },
      "req-final",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(result).toMatchObject({
      status: "final",
      text: "Hi",
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      model: "resolved-model",
      provider: "resolved-provider",
    });
    expect(fixture.recordUsage).toHaveBeenCalledTimes(1);
    expect(fixture.recordUsage.mock.calls[0]?.[0]).toMatchObject({
      model: "resolved-model",
      outcome: "completed",
      usageComplete: false,
      usage: { total_tokens: 3 },
    });
    expect(fixture.recordUsage.mock.calls[0]?.[0]?.usage?.cost).toBeUndefined();
  });

  test("records the model and partial cost on a failed terminal turn", async () => {
    const fixture = createFixture();
    fixture.llmClient.chatStream = mock(async function* (
      _request: ChatCompletionRequest,
      _signal?: AbortSignal,
      _onGenerationId?: (id: string) => void,
      onResponse?: () => void,
    ) {
      onResponse?.();
      yield {
        done: true,
        fullText: "",
        finishReason: "incomplete",
        model: "actual-model",
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cost: 0.125 },
      } satisfies StreamFinalResult;
    });
    const result = await fixture.chatService.generateChatResponse(
      "guild",
      { text: "request" },
      "failed",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-user", source: "user" } },
    );
    expect(result.status).toBe("error");
    expect(fixture.recordUsage).toHaveBeenCalledTimes(1);
    expect(fixture.recordUsage.mock.calls[0]?.[0]).toMatchObject({
      model: "actual-model",
      keySource: "user",
      outcome: "failed",
      usageComplete: false,
      usage: { cost: 0.125 },
    });
  });

  test.each([undefined, "deleted"] as const)("stopped usage (%p)", async (reason) => {
    const fixture = createFixture();
    const updater = createUpdater();
    let resolvePartial: (() => void) | undefined;
    const partialStaged = new Promise<void>((resolve) => {
      resolvePartial = resolve;
    });
    updater.stageContent = mock((content: string) => {
      if (content === "partial") resolvePartial?.();
    });
    let streamSignal: AbortSignal | undefined;
    fixture.llmClient.chatStream = mock(async function* (
      _request: ChatCompletionRequest,
      signal?: AbortSignal,
      _onGenerationId?: (id: string) => void,
      onResponse?: () => void,
    ) {
      streamSignal = signal;
      onResponse?.();
      yield {
        heartbeat: true,
        done: false,
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6, cost: 0.25 },
      } satisfies StreamHeartbeatChunk;
      yield { content: "partial", done: false as const };
      await new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => reject(new Error("aborted"));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    });
    const resultPromise = fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "Hi" },
      "req-cancel",
      updater,
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    await partialStaged;
    expect(fixture.llmClient.chatStream).toHaveBeenCalled();
    expect(updater.stageContent).toHaveBeenCalledWith("partial");
    expect(fixture.chatService.cancelRequest("req-cancel", reason)).toBe(true);
    const result = await resultPromise;
    expect(Boolean(result.stoppedByUser)).toBe(reason === undefined);
    expect(result.status).toBe("cancelled");
    expect(streamSignal?.aborted).toBe(true);
    expect(fixture.recordUsage).toHaveBeenCalledTimes(1);
    expect(fixture.recordUsage.mock.calls[0]?.[0]).toMatchObject({
      outcome: "stopped",
      usageComplete: false,
      usage: { cost: 0.25 },
    });
  });

  test("cancelAll aborts every active stream and closes the service", async () => {
    const fixture = createFixture();
    const started = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    fixture.llmClient.chatStream = mock(async function* (
      _request: ChatCompletionRequest,
      signal?: AbortSignal,
      _onGenerationId?: (id: string) => void,
      onResponse?: () => void,
    ) {
      if (!signal) throw new Error("missing signal");
      onResponse?.();
      signals.push(signal);
      if (signals.length === 2) started.resolve();
      yield { content: "partial", done: false as const };
      await new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => reject(new Error("aborted"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
    });
    expect(fixture.chatService.isClosing).toBe(false);
    expect(fixture.chatService.closingSignal.aborted).toBe(false);
    const replies = ["first", "second"].map((requestId) =>
      fixture.chatService.generateChatResponse(
        "guild-123",
        { text: "Hi" },
        requestId,
        createUpdater(),
        {
          channelId: "channel-1",
          userId: "user-1",
          payer: { key: "test-default", source: "default" },
        },
      ),
    );
    await started.promise;
    fixture.chatService.cancelAll();
    expect(fixture.chatService.isClosing).toBe(true);
    expect(fixture.chatService.closingSignal.aborted).toBe(true);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect((await Promise.all(replies)).map((reply) => reply.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(fixture.chatService.cancelRequest("first")).toBe(false);
    expect(fixture.chatService.cancelRequest("second")).toBe(false);
    expect(fixture.recordUsage).toHaveBeenCalledTimes(2);
    for (const [log] of fixture.recordUsage.mock.calls) {
      expect(log).toMatchObject({ outcome: "failed", usageComplete: false });
    }
  });

  test("requests after cancelAll return cancelled without fetching settings or calling the LLM", async () => {
    const fixture = createFixture();
    fixture.chatService.cancelAll();
    const reply = await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "Hi" },
      "late",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );
    expect(reply).toEqual({
      status: "cancelled",
      history: [{ role: "user", content: "Hi" }],
      generations: [],
    });
    expect(fixture.settingsService.getGuildSettings).not.toHaveBeenCalled();
    expect(fixture.llmClient.chatStream).not.toHaveBeenCalled();
    expect(fixture.llmClient.chat).not.toHaveBeenCalled();
    expect(fixture.chatService.cancelRequest("late")).toBe(false);
  });

  test("a cancelled reply that ends late leaves the one that took its place cancellable", async () => {
    const fixture = createFixture();
    const resolve = fixture.settingsService.getGuildSettings;
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let started = 0;
    fixture.settingsService.getGuildSettings = mock(async (guildId: string) => {
      await gates[started++]?.promise;
      return resolve(guildId);
    });
    const start = (): Promise<{ status: string }> =>
      fixture.chatService.generateChatResponse(
        "guild",
        { text: "now" },
        "replaced",
        createUpdater(),
        { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
      );
    const first = start();
    expect(fixture.chatService.cancelRequest("replaced")).toBe(true);
    const second = start();
    gates[0]?.resolve();
    expect((await first).status).toBe("cancelled");
    expect(fixture.chatService.cancelRequest("replaced")).toBe(true);
    gates[1]?.resolve();
    expect((await second).status).toBe("cancelled");
  });

  test("cancelRequest は未知の requestId には false を返す", () => {
    const fixture = createFixture();

    expect(fixture.chatService.cancelRequest("unknown-request")).toBe(false);
  });

  test("getGuildSettings が解決する前でも cancelRequest が true を返し、結果は cancelled になる", async () => {
    const fixture = createFixture();
    let resolveSettings!: (value: GuildSettings) => void;
    fixture.settingsService.getGuildSettings = mock(
      () =>
        new Promise<GuildSettings>((resolve) => {
          resolveSettings = resolve;
        }),
    );
    const resultPromise = fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "Hi" },
      "req-settings-cancel",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    await Promise.resolve();
    expect(fixture.chatService.cancelRequest("req-settings-cancel")).toBe(true);
    resolveSettings(createMockGuildSettings({ guildId: "guild-123" }));
    const result = await resultPromise;

    expect(result.status).toBe("cancelled");
    expect(fixture.llmClient.chatStream).not.toHaveBeenCalled();
    expect(fixture.recordUsage).not.toHaveBeenCalled();
  });

  test("does not record usage if reply preparation throws before opening a model stream", async () => {
    const fixture = createFixture({ twitterExpandEnabled: true });
    const error = new Error("tweet lookup preparation failed");
    fixture.tweetService.extractTweetIds = mock(() => {
      throw error;
    });
    const result = await fixture.chatService.generateChatResponse(
      "guild",
      { text: "request" },
      "preparation-failure",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    expect(result).toMatchObject({ status: "error", error });
    expect(fixture.llmClient.chatStream).not.toHaveBeenCalled();
    expect(fixture.recordUsage).not.toHaveBeenCalled();
  });

  test("answers without the tweets when their expansion throws", async () => {
    const fixture = createFixture();
    fixture.tweetService.extractTweetIds = mock(() => ["20"]);
    fixture.tweetService.expandTweets = mock(async () => {
      throw new Error("expansion failed");
    });
    expect(await generate(fixture)).toMatchObject({ status: "final" });
    expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(1);
  });

  test("a model the server may not use is refused with its reason, before any request", async () => {
    const fixture = createFixture();
    fixture.settingsService.resolveSettings = mock(async (guild: GuildSettings) => ({
      model: { value: guild.defaultModel, source: "guild" as const },
      modelError: "choose a free model",
      imageModel: null,
      llmParams: {},
      systemPrompt: null,
    }));
    expect(await generate(fixture)).toMatchObject({
      status: "error",
      error: { userMessage: "choose a free model" },
    });
    expect(fixture.llmClient.chatStream).not.toHaveBeenCalled();
  });

  test("設定取得中に cancel された場合でも history には user message が含まれる", async () => {
    const fixture = createFixture();
    fixture.settingsService.getGuildSettings = mock(() => new Promise<GuildSettings>(() => {}));
    const resultPromise = fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "Hi there" },
      "req-history-cancel",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    await Promise.resolve();
    expect(fixture.chatService.cancelRequest("req-history-cancel")).toBe(true);
    const result = await resultPromise;

    expect(result.status).toBe("cancelled");
    expect(result.history).toEqual([{ role: "user", content: "Hi there" }]);
  });

  test("abort 後に getGuildSettings が reject しても status: cancelled で解決する", async () => {
    const fixture = createFixture();
    let rejectSettings!: (error: unknown) => void;
    fixture.settingsService.getGuildSettings = mock(
      () =>
        new Promise<GuildSettings>((_resolve, reject) => {
          rejectSettings = reject;
        }),
    );
    const resultPromise = fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "Hi" },
      "req-settings-reject",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    await Promise.resolve();
    expect(fixture.chatService.cancelRequest("req-settings-reject")).toBe(true);
    rejectSettings(new Error("settings fetch failed"));
    const result = await resultPromise;

    expect(result.status).toBe("cancelled");
  });

  test("tweet-image retry sums usage from both attempts", async () => {
    const fixture = createFixture();
    const imagePart = {
      type: "image_url" as const,
      image_url: { url: "https://images.example.invalid/tweet.png" },
    };
    fixture.tweetService.extractTweetIds = mock(() => ["20"]);
    fixture.tweetService.expandTweets = mock(async () => ({
      status: "expanded" as const,
      parts: [imagePart],
      textParts: [],
      imageParts: [imagePart],
      loadedPostIds: ["20"],
    }));
    let streamCall = 0;
    fixture.llmClient.chatStream = mock(() => {
      streamCall += 1;
      if (streamCall === 1) return firstRetryTurn();
      return secondRetryTurn();
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild-123",
      { text: "https://x.com/example/status/20" },
      "req-retry-usage",
      createUpdater(),
      {
        channelId: "channel-1",
        userId: "user-1",
        payer: { key: "test-default", source: "default" },
      },
    );

    expect(result.status).toBe("final");
    expect(result.usage).toMatchObject({
      prompt_tokens: 33,
      completion_tokens: 3,
      total_tokens: 36,
    });
    expect(result.usage?.cost).toBeCloseTo(0.03);
  });
});

async function* firstRetryTurn(): AsyncGenerator<StreamHeartbeatChunk, void, void> {
  yield {
    heartbeat: true,
    done: false,
    usage: { prompt_tokens: 11, completion_tokens: 0, total_tokens: 11, cost: 0.01 },
  };
  throw new BadRequestError("tweet image rejected");
}

async function* secondRetryTurn(): AsyncGenerator<StreamChunk | StreamFinalResult, void, void> {
  yield { content: "retry succeeded", done: false };
  yield {
    done: true,
    fullText: "retry succeeded",
    usage: { prompt_tokens: 22, completion_tokens: 3, total_tokens: 25, cost: 0.02 },
    model: "model",
    provider: "provider",
    finishReason: "stop",
  };
}
