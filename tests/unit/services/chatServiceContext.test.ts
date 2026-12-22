import { describe, expect, mock, test } from "bun:test";
import { BadRequestError, ModerationError, WebSearchFailedError } from "../../../src/errors";
import type { IToolLoopUpdater } from "../../../src/llm/toolLoop";
import { createAddReactionTool } from "../../../src/llm/tools/discord/addReaction";
import { createCreateEventTool } from "../../../src/llm/tools/discord/createEvent";
import { createCreatePollTool } from "../../../src/llm/tools/discord/createPoll";
import { createCreateThreadTool } from "../../../src/llm/tools/discord/createThread";
import { createGetChannelInfoTool } from "../../../src/llm/tools/discord/getChannelInfo";
import { createListEventsTool } from "../../../src/llm/tools/discord/listEvents";
import { createListPinsTool } from "../../../src/llm/tools/discord/listPins";
import { createPinMessageTool } from "../../../src/llm/tools/discord/pinMessage";
import { createReadEarlierMessagesTool } from "../../../src/llm/tools/readEarlierMessages";
import { ToolRegistry } from "../../../src/llm/tools/registry";
import { createSearchMessagesTool } from "../../../src/llm/tools/searchMessages";
import { PDF_PARSER_PLUGIN } from "../../../src/services/attachmentParser";
import { buildChatRequest, ChatService } from "../../../src/services/chatService";
import { ModelService } from "../../../src/services/modelService";
import type { ChatCompletionRequest, FunctionTool } from "../../../src/types";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockLLMClient,
  createMockSettingsService,
  createMockTweetService,
} from "../../helpers/mockFactories";

async function* toolCallTurn(): AsyncGenerator<
  | { toolCall: { index: number; id: string; name: string; argumentsDelta: string }; done: false }
  | {
      done: true;
      fullText: string;
      finishReason: "tool_calls";
    },
  void,
  void
> {
  yield {
    toolCall: {
      index: 0,
      id: "call-1",
      name: "read_earlier_messages",
      argumentsDelta: '{"count":1}',
    },
    done: false,
  };
  yield { done: true, fullText: "", finishReason: "tool_calls" };
}

async function* webSearchFailedTurn(): AsyncGenerator<never, void, void> {
  yield* [];
  throw new WebSearchFailedError(
    'Server tool "openrouter:web_search" failed: invalid request (400)',
  );
}

async function* badRequestTurn(): AsyncGenerator<never, void, void> {
  yield* [];
  throw new BadRequestError("tweet image rejected");
}

async function* finalTurn(
  text: string,
): AsyncGenerator<
  { content: string; done: false } | { done: true; fullText: string; finishReason: "stop" },
  void,
  void
> {
  yield { content: text, done: false };
  yield { done: true, fullText: text, finishReason: "stop" };
}

function createUpdater(): IToolLoopUpdater {
  return {
    beginTurn: mock(() => {}),
    stageContent: mock(() => {}),
    commitTurn: mock(() => {}),
    abortTurn: mock(() => {}),
    beginToolBlock: mock(() => {}),
    endToolBlock: mock(() => {}),
  };
}

function createRetryFixture(
  webSearchEnabled = false,
  discordToolsEnabled = false,
  contextLength = 128_000,
  model = "test-model:fixture",
): {
  chatService: ChatService;
  llmClient: ReturnType<typeof createMockLLMClient>;
  requests: ChatCompletionRequest[];
  readEarlier: ReturnType<typeof mock>;
  registry: ToolRegistry;
  settingsService: ReturnType<typeof createMockSettingsService>;
} {
  const llmClient = createMockLLMClient();
  llmClient.listModelsWithPricing = mock(async () => [
    {
      id: model,
      name: "Fixture",
      created: 0,
      contextLength,
      pricing: { prompt: "0", completion: "0" },
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportedParameters: ["tools"],
    },
  ]);
  const settingsService = createMockSettingsService();
  settingsService.getGuildSettings = mock(async (guildId: string) =>
    createMockGuildSettings({
      guildId,
      defaultModel: model,
      historyEnabled: true,
      webSearchEnabled,
      discordToolsEnabled,
    }),
  );
  const tweetService = createMockTweetService();
  const imagePart = {
    type: "image_url" as const,
    image_url: { url: "https://images.example.invalid/tweet.png" },
  };
  tweetService.extractTweetIds = mock(() => ["20"]);
  tweetService.expandTweets = mock(async () => ({
    status: "expanded" as const,
    parts: [imagePart],
    textParts: [],
    imageParts: [imagePart],
    loadedPostIds: ["20"],
  }));
  const readEarlier = mock(async () => '{"messages":[]}');
  const registry = new ToolRegistry();
  registry.register(createReadEarlierMessagesTool());
  registry.register(createAddReactionTool());
  registry.register(createCreatePollTool());
  registry.register(createCreateEventTool());
  registry.register(createCreateThreadTool());
  registry.register(createPinMessageTool());
  const requests: ChatCompletionRequest[] = [];
  const chatService = new ChatService(
    llmClient,
    settingsService,
    registry,
    "perplexity",
    tweetService,
    new ModelService(llmClient),
    createMockApiKeyService(llmClient),
  );
  return { chatService, llmClient, requests, readEarlier, registry, settingsService };
}

function retryInput(readEarlier: ReturnType<typeof mock>): {
  text: string;
  conversation: {
    messages: [];
    sessionId: string;
    windowStartMessageId: string;
    toolContext: {
      shownMessageBody: () => { error: "message_ref_not_shown" };
      describeMessageRef: () => undefined;
      resolveMessageRef: (ref: string) => string | undefined;
      readEarlierMessages: typeof readEarlier;
      viewAttachment: () => Promise<string>;
    };
  };
} {
  return {
    text: "https://x.com/example/status/20",
    conversation: {
      messages: [],
      sessionId: "session",
      windowStartMessageId: "start",
      toolContext: {
        shownMessageBody: () => ({ error: "message_ref_not_shown" }),
        describeMessageRef: () => undefined,
        resolveMessageRef: () => undefined,
        readEarlierMessages: readEarlier,
        viewAttachment: async () => '{"error":"unused"}',
      },
    },
  };
}

describe("conversation-context request construction", () => {
  test("does not offer Discord tools when guild settings disable them even if input supplies a context", async () => {
    const fixture = createRetryFixture(false, false);
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      return finalTurn("answer");
    });
    await fixture.chatService.generateChatResponse(
      "guild",
      {
        ...retryInput(fixture.readEarlier),
        discord: {
          channelType: 0,
          addReaction: async () => '{"ok":true}',
          createPoll: async () => '{"ok":true}',
          createThread: async () => '{"ok":true}',
          pinMessage: async () => '{"ok":true}',
          createEvent: async () => '{"ok":true}',
        },
      },
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    expect(
      fixture.requests[0]?.tools?.some(
        (tool) =>
          tool.type === "function" &&
          ["add_reaction", "create_event"].includes((tool as FunctionTool).function.name),
      ) ?? false,
    ).toBe(false);
  });
  test("attaches file-parser from the first request when view_attachment is offered without a file part", () => {
    const request = buildChatRequest("model", { text: "question" }, [], undefined, true);

    expect(request.plugins).toEqual([PDF_PARSER_PLUGIN]);
    expect(request.messages).toEqual([{ role: "user", content: "question" }]);
  });

  test.each([
    [true, true],
    [false, false],
  ])("with history, autoReply %s sends the auto-reply instruction: %s", async (autoReply, sent) => {
    const fixture = createRetryFixture(false, false);
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      return finalTurn("answer");
    });
    await fixture.chatService.generateChatResponse(
      "guild",
      { ...retryInput(fixture.readEarlier), text: "question", autoReply },
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    const system = (fixture.requests[0]?.messages ?? []).filter((m) => m.role === "system");
    expect(system.some((m) => String(m.content).includes("自動応答の判定"))).toBe(sent);
  });

  test.each([true, false])(
    "a missed message carries its posting time next to the current time (history %s)",
    async (withHistory) => {
      const fixture = createRetryFixture(false, false);
      fixture.llmClient.chatStream = mock((request) => {
        fixture.requests.push(request);
        return finalTurn("answer");
      });
      const input = retryInput(fixture.readEarlier);
      await fixture.chatService.generateChatResponse(
        "guild",
        {
          ...input,
          text: "question",
          ...(!withHistory && { conversation: undefined }),
          missedAt: Date.UTC(2026, 11, 22, 3, 4, 0),
        },
        "request",
        createUpdater(),
        { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
      );
      const system = (fixture.requests[0]?.messages ?? [])
        .filter((m) => m.role === "system")
        .map((m) => String(m.content));
      expect(system.filter((text) => text.startsWith("現在日時"))).toHaveLength(1);
      const missed = system.find((text) => text.includes("Bot の停止中に届いた"));
      expect(missed).toContain("2026/12/22");
      expect(missed).toContain("12:04");
    },
  );

  test("without history, an auto-reply still gets the instruction", async () => {
    const llmClient = createMockLLMClient();
    const chatService = new ChatService(
      llmClient,
      createMockSettingsService(),
      new ToolRegistry(),
      "perplexity",
      createMockTweetService(),
      new ModelService(llmClient),
      createMockApiKeyService(llmClient),
    );
    await chatService.generateChatResponse(
      "guild",
      { text: "question", autoReply: true },
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    const [request] = (llmClient.chatStream as ReturnType<typeof mock>).mock.calls[0] as [
      ChatCompletionRequest,
    ];
    expect(
      request.messages.some(
        (m) => m.role === "system" && String(m.content).includes("自動応答の判定"),
      ),
    ).toBe(true);
  });

  test.each([true, false])(
    "passes guild emoji names as a system message (history %s)",
    async (withHistory) => {
      const fixture = createRetryFixture();
      fixture.llmClient.chatStream = mock((request) => {
        fixture.requests.push(request);
        return finalTurn("answer");
      });
      await fixture.chatService.generateChatResponse(
        "guild",
        {
          ...(withHistory && retryInput(fixture.readEarlier)),
          text: "question",
          customEmojiNames: ["okay", "dance"],
        },
        "request",
        createUpdater(),
        { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
      );
      expect(fixture.requests[0]?.messages).toContainEqual({
        role: "system",
        content: expect.stringContaining(":okay: :dance:"),
      });
    },
  );

  test("history-off construction retains the no-history request shape", () => {
    expect(buildChatRequest("model", { text: "question" })).toEqual({
      model: "model",
      messages: [{ role: "user", content: "question" }],
    });
  });

  test("history-off generation does not forward a supplied window, tools, or session_id", async () => {
    const llmClient = createMockLLMClient();
    const chatService = new ChatService(
      llmClient,
      createMockSettingsService(),
      new ToolRegistry(),
      "perplexity",
      createMockTweetService(),
      new ModelService(llmClient),
      createMockApiKeyService(llmClient),
    );
    const updater = {
      beginTurn: mock(() => {}),
      stageContent: mock(() => {}),
      commitTurn: mock(() => {}),
      abortTurn: mock(() => {}),
      beginToolBlock: mock(() => {}),
      endToolBlock: mock(() => {}),
    };

    await chatService.generateChatResponse(
      "guild",
      {
        text: "question",
        conversation: {
          messages: [],
          sessionId: "must-not-be-sent",
          windowStartMessageId: "start",
          toolContext: {
            shownMessageBody: () => ({ error: "message_ref_not_shown" }),
            describeMessageRef: () => undefined,
            resolveMessageRef: () => undefined,
            readEarlierMessages: async () => "history",
            viewAttachment: async () => "attachment",
          },
        },
      },
      "request",
      updater,
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );

    expect(llmClient.chatStream).toHaveBeenCalledTimes(1);
    const [request] = (llmClient.chatStream as ReturnType<typeof mock>).mock.calls[0] as [
      ChatCompletionRequest,
      AbortSignal,
    ];
    const expected = buildChatRequest("test-model:fixture", { text: "question" });
    expect(request).toEqual({
      ...expected,
      messages: [
        { role: "system", content: expect.stringContaining("Markdown の表") },
        { role: "system", content: expect.stringContaining("Discord の Bot「DisQord」") },
        { role: "system", content: expect.stringContaining("現在日時") },
        ...expected.messages,
      ],
    });
  });

  test("does not retry without web search after a client tool was invoked", async () => {
    const fixture = createRetryFixture(true);
    let streamCall = 0;
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      streamCall += 1;
      return streamCall === 1 ? toolCallTurn() : webSearchFailedTurn();
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild",
      retryInput(fixture.readEarlier),
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );

    expect(fixture.readEarlier).toHaveBeenCalledTimes(1);
    expect(fixture.requests).toHaveLength(2);
    expect(result.status === "error" && result.error).toBeInstanceOf(WebSearchFailedError);
  });

  test("drops tweet images and then web search when each fails before anything is shown", async () => {
    const fixture = createRetryFixture(true);
    let streamCall = 0;
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      streamCall += 1;
      if (streamCall === 1) return badRequestTurn();
      if (streamCall === 2) return webSearchFailedTurn();
      return finalTurn("answer");
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild",
      retryInput(fixture.readEarlier),
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );

    expect(fixture.requests).toHaveLength(3);
    const images = (request: ChatCompletionRequest): number =>
      request.messages
        .flatMap((message) =>
          message.role === "user" && Array.isArray(message.content) ? message.content : [],
        )
        .filter((part) => part.type === "image_url").length;
    const searches = (request: ChatCompletionRequest): boolean =>
      request.tools?.some((tool) => tool.type === "openrouter:web_search") ?? false;
    const instructed = (request: ChatCompletionRequest): boolean =>
      request.messages.some(
        (message) =>
          message.role === "system" && String(message.content).includes("Web 検索ツールを使える"),
      );
    const [first, second, third] = fixture.requests;
    expect(first && [images(first), searches(first), instructed(first)]).toEqual([1, true, true]);
    expect(second && [images(second), searches(second), instructed(second)]).toEqual([
      0,
      true,
      true,
    ]);
    expect(third && [images(third), searches(third), instructed(third)]).toEqual([0, false, false]);
    expect(result).toMatchObject({ status: "final", webSearchSkipped: true });
  });

  test("drops web search and then tweet images when they fail in that order", async () => {
    const fixture = createRetryFixture(true);
    let streamCall = 0;
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      streamCall += 1;
      if (streamCall === 1) return webSearchFailedTurn();
      if (streamCall === 2) return badRequestTurn();
      return finalTurn("answer");
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild",
      retryInput(fixture.readEarlier),
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );

    expect(fixture.requests).toHaveLength(3);
    const images = (request: ChatCompletionRequest): number =>
      request.messages
        .flatMap((message) =>
          message.role === "user" && Array.isArray(message.content) ? message.content : [],
        )
        .filter((part) => part.type === "image_url").length;
    const searches = (request: ChatCompletionRequest): boolean =>
      request.tools?.some((tool) => tool.type === "openrouter:web_search") ?? false;
    const instructed = (request: ChatCompletionRequest): boolean =>
      request.messages.some(
        (message) =>
          message.role === "system" && String(message.content).includes("Web 検索ツールを使える"),
      );
    const [first, second, third] = fixture.requests;
    expect(first && [images(first), searches(first), instructed(first)]).toEqual([1, true, true]);
    expect(second && [images(second), searches(second), instructed(second)]).toEqual([
      1,
      false,
      false,
    ]);
    expect(third && [images(third), searches(third), instructed(third)]).toEqual([0, false, false]);
    expect(result).toMatchObject({ status: "final", webSearchSkipped: true });
  });

  test.each([
    [20_480, 5_120, ["read_earlier_messages", "openrouter:web_search"]],
    [32_768, 8_192, ["read_earlier_messages", "openrouter:web_search"]],
    [199_999, 16_384, ["read_earlier_messages", "openrouter:web_search"]],
    [200_000, 16_384, ["read_earlier_messages", "openrouter:web_search", "openrouter:web_fetch"]],
  ])(
    "at context length %d a history reply sends max_output_tokens %d and offers %p",
    async (contextLength, maxOutputTokens, expected) => {
      const fixture = createRetryFixture(true, false, contextLength);
      fixture.llmClient.chatStream = mock((request) => {
        fixture.requests.push(request);
        return finalTurn("answer");
      });
      await fixture.chatService.generateChatResponse(
        "guild",
        retryInput(fixture.readEarlier),
        "request",
        createUpdater(),
        { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
      );
      const [request] = fixture.requests;
      expect(
        request?.tools?.map((tool) =>
          tool.type === "function" ? (tool as FunctionTool).function.name : tool.type,
        ),
      ).toEqual(expected);
      expect(request?.max_output_tokens).toBe(maxOutputTokens);
    },
  );

  test("does not retry a 403 after a client tool was invoked", async () => {
    const fixture = createRetryFixture(true, false, 200_000);
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      if (fixture.requests.length === 1) return toolCallTurn();
      throw new ModerationError("forbidden");
    });
    const result = await fixture.chatService.generateChatResponse(
      "guild",
      retryInput(fixture.readEarlier),
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    expect(fixture.requests).toHaveLength(2);
    expect(result.status === "error" && result.error).toBeInstanceOf(ModerationError);
  });

  test("a tweet image rejected after a page was read is retried without the image and the fetch tool", async () => {
    const fixture = createRetryFixture(true, false, 200_000);
    fixture.llmClient.chatStream = mock(async function* (request: ChatCompletionRequest) {
      fixture.requests.push(request);
      if (fixture.requests.length === 1) {
        const type = "openrouter:web_fetch";
        const item = { type, status: "completed", url: "https://a.test/" };
        yield {
          serverTool: { phase: "finished" as const, index: 0, type, item },
          done: false as const,
        };
        throw new BadRequestError("tweet image rejected");
      }
      yield* finalTurn("answer");
    });
    const result = await fixture.chatService.generateChatResponse(
      "guild",
      retryInput(fixture.readEarlier),
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    const offered = fixture.requests.map(
      (request) => request.tools?.some(({ type }) => type === "openrouter:web_fetch") ?? false,
    );
    expect(offered).toEqual([true, false]);
    expect(JSON.stringify(fixture.requests[1]?.messages)).not.toContain("images.example.invalid");
    expect(result).toMatchObject({
      status: "final",
      webFetches: [{ host: "a.test", status: "completed" }],
    });
  });

  test.each([
    ["test-model:fixture", false, ["read_earlier_messages", "openrouter:datetime"]],
    ["test-model:fixture", true, ["read_earlier_messages", "openrouter:web_search"]],
    ["anthropic/claude-haiku-5.5", false, ["read_earlier_messages"]],
    ["anthropic/claude-haiku-5.5", true, ["read_earlier_messages", "openrouter:web_search"]],
  ])("sends the server tools of %s (web search %p)", async (model, webSearch, expected) => {
    const fixture = createRetryFixture(webSearch, false, 128_000, model);
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      return finalTurn("answer");
    });

    await fixture.chatService.generateChatResponse(
      "guild",
      retryInput(fixture.readEarlier),
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );

    const names = fixture.requests[0]?.tools?.map((tool) =>
      tool.type === "function" ? (tool as FunctionTool).function.name : tool.type,
    );
    expect(names).toEqual(expected);
  });

  test("does not retry tweet images after a client tool was invoked", async () => {
    const fixture = createRetryFixture();
    let streamCall = 0;
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      streamCall += 1;
      return streamCall === 1 ? toolCallTurn() : badRequestTurn();
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild",
      retryInput(fixture.readEarlier),
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.error).toBeInstanceOf(BadRequestError);
    expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(2);
    expect(fixture.readEarlier).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["add_reaction", "addReaction", '{"emoji":"👍"}'],
    ["create_poll", "createPoll", '{"question":"q","answers":["a","b"]}'],
    ["create_thread", "createThread", '{"name":"t"}'],
    ["pin_message", "pinMessage", "{}"],
    [
      "create_event",
      "createEvent",
      '{"kind":"external","name":"Meet","start":"2099-01-01T20:00:00+09:00","end":"2099-01-01T21:00:00+09:00","location":"Park"}',
    ],
  ] as const)("does not retry web search after %s", async (toolName, method, argumentsDelta) => {
    const fixture = createRetryFixture(true, true);
    const actions = {
      addReaction: mock(async () => '{"ok":true}'),
      createPoll: mock(async () => '{"ok":true}'),
      createThread: mock(async () => '{"ok":true}'),
      pinMessage: mock(async () => '{"ok":true}'),
      createEvent: mock(async () => '{"ok":true,"url":"https://discord.com/events/guild/event"}'),
    };
    let calls = 0;
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      calls += 1;
      if (calls === 1)
        return (async function* () {
          yield {
            toolCall: {
              index: 0,
              id: "call-1",
              name: toolName,
              argumentsDelta,
            },
            done: false as const,
          };
          yield { done: true as const, fullText: "", finishReason: "tool_calls" as const };
        })();
      return webSearchFailedTurn();
    });
    const result = await fixture.chatService.generateChatResponse(
      "guild",
      {
        ...retryInput(fixture.readEarlier),
        discord: { channelType: 0, ...actions },
      },
      "discord-side-effect",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    expect(result.status).toBe("error");
    expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(2);
    expect(actions[method]).toHaveBeenCalledTimes(1);
  });

  test("still retries tweet images when the first attempt invokes no client tool", async () => {
    const fixture = createRetryFixture();
    let streamCall = 0;
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      streamCall += 1;
      return streamCall === 1 ? badRequestTurn() : finalTurn("retry succeeded");
    });

    const result = await fixture.chatService.generateChatResponse(
      "guild",
      retryInput(fixture.readEarlier),
      "request",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );

    expect(result.status).toBe("final");
    if (result.status === "final") expect(result.text).toBe("retry succeeded");
    expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(fixture.requests[0]?.messages)).toContain("image_url");
    expect(JSON.stringify(fixture.requests[1]?.messages)).not.toContain("image_url");
  });
});

test.each([
  ["list_pins", "listPins"],
  ["get_channel_info", "getChannelInfo"],
  ["list_events", "listEvents"],
] as const)("does not retry web search after read tool %s", async (toolName, method) => {
  const fixture = createRetryFixture(true, false);
  const registry = fixture.registry;
  registry.register(createListPinsTool());
  registry.register(createGetChannelInfoTool());
  registry.register(createListEventsTool());
  const info = {
    channelType: 0,
    listPins: mock(async () => '{"pins":[]}'),
    getChannelInfo: mock(async () => '{"name":"channel"}'),
    listEvents: mock(async () => '{"active":{"events":[]},"scheduled":{"events":[]}}'),
  };
  let calls = 0;
  fixture.llmClient.chatStream = mock((request) => {
    fixture.requests.push(request);
    calls += 1;
    if (calls === 1)
      return (async function* () {
        yield {
          toolCall: { index: 0, id: "call-info", name: toolName, argumentsDelta: "{}" },
          done: false as const,
        };
        yield { done: true as const, fullText: "", finishReason: "tool_calls" as const };
      })();
    return webSearchFailedTurn();
  });
  const result = await fixture.chatService.generateChatResponse(
    "guild",
    { ...retryInput(fixture.readEarlier), discordInfo: info },
    "info-request",
    createUpdater(),
    { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
  );
  expect(result.status).toBe("error");
  expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(2);
  expect(info[method]).toHaveBeenCalledTimes(1);
});

test.each(["history-off", "tools-unsupported", "voice"])(
  "chat does not offer read tools for %s",
  async (kind) => {
    const fixture = createRetryFixture(false, false);
    fixture.registry.register(createListPinsTool());
    fixture.registry.register(createGetChannelInfoTool());
    fixture.registry.register(createListEventsTool());
    if (kind === "history-off") {
      const service = fixture.settingsService;
      service.getGuildSettings = mock(async (guildId: string) =>
        createMockGuildSettings({ guildId, historyEnabled: false }),
      );
    }
    if (kind === "tools-unsupported")
      fixture.llmClient.listModelsWithPricing = mock(async () => [
        {
          id: "test-model:fixture",
          name: "Fixture",
          created: 0,
          contextLength: 128_000,
          pricing: { prompt: "0", completion: "0" },
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportedParameters: [],
        },
      ]);
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      return finalTurn("answer");
    });
    await fixture.chatService.generateChatResponse(
      "guild",
      {
        ...retryInput(fixture.readEarlier),
        discordInfo: {
          channelType: kind === "voice" ? 2 : 0,
          listPins: async () => '{"pins":[]}',
          getChannelInfo: async () => '{"name":"channel"}',
          listEvents: async () => '{"active":{"events":[]},"scheduled":{"events":[]}}',
        },
      },
      "info-off",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    const names =
      fixture.requests[0]?.tools?.map((tool) =>
        tool.type === "function" ? (tool as FunctionTool).function.name : tool.type,
      ) ?? [];
    for (const name of ["list_pins", "get_channel_info", "list_events"])
      expect(names).not.toContain(name);
  },
);

test.each([
  ["history and search on", true, true, ["tools"], true],
  ["search off", true, false, ["tools"], false],
  ["history off", false, true, ["tools"], false],
  ["a model without tools", true, true, [], false],
])(
  "search_messages with %s",
  async (_label, historyEnabled, messageSearchEnabled, supportedParameters, offered) => {
    const fixture = createRetryFixture();
    fixture.registry.register(createSearchMessagesTool());
    fixture.settingsService.getGuildSettings = mock(async (guildId: string) =>
      createMockGuildSettings({
        guildId,
        historyEnabled,
        messageSearchEnabled,
        discordToolsEnabled: true,
      }),
    );
    fixture.llmClient.listModelsWithPricing = mock(async () => [
      {
        id: "test-model:fixture",
        name: "Fixture",
        created: 0,
        contextLength: 128_000,
        pricing: { prompt: "0", completion: "0" },
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportedParameters,
      },
    ]);
    fixture.llmClient.chatStream = mock((request) => {
      fixture.requests.push(request);
      return finalTurn("answer");
    });
    const result = await fixture.chatService.generateChatResponse(
      "guild",
      {
        ...retryInput(fixture.readEarlier),
        messageSearch: { search: async () => '{"messages":[]}' },
      },
      "search-offer",
      createUpdater(),
      { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
    );
    expect(result.status).toBe("final");
    expect(fixture.requests).toHaveLength(1);
    expect(JSON.stringify(fixture.requests[0]?.tools ?? []).includes('"search_messages"')).toBe(
      offered,
    );
  },
);

test("a response that searched is not started over after a web search failure", async () => {
  const fixture = createRetryFixture(true);
  fixture.registry.register(createSearchMessagesTool());
  fixture.settingsService.getGuildSettings = mock(async (guildId: string) =>
    createMockGuildSettings({
      guildId,
      historyEnabled: true,
      messageSearchEnabled: true,
      webSearchEnabled: true,
    }),
  );
  const search = mock(async () => '{"messages":[{"ref":"m1"}]}');
  let calls = 0;
  fixture.llmClient.chatStream = mock(() => {
    calls += 1;
    if (calls === 1)
      return (async function* () {
        yield {
          toolCall: {
            index: 0,
            id: "call-search",
            name: "search_messages",
            argumentsDelta: '{"content":"plan"}',
          },
          done: false as const,
        };
        yield { done: true as const, fullText: "", finishReason: "tool_calls" as const };
      })();
    return webSearchFailedTurn();
  });
  const result = await fixture.chatService.generateChatResponse(
    "guild",
    { ...retryInput(fixture.readEarlier), messageSearch: { search } },
    "search-retry",
    createUpdater(),
    { channelId: "channel", userId: "user", payer: { key: "test-default", source: "default" } },
  );
  expect(result.status).toBe("error");
  expect(search).toHaveBeenCalledTimes(1);
  expect(fixture.llmClient.chatStream).toHaveBeenCalledTimes(2);
});
