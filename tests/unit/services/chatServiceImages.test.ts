import { describe, expect, mock, test } from "bun:test";
import { WebSearchFailedError } from "../../../src/errors";
import type { ImageRequest, ImageResult } from "../../../src/llm/openrouter";
import type { IToolLoopUpdater } from "../../../src/llm/toolLoop";
import { createGenerateImageTool } from "../../../src/llm/tools/generateImage";
import { ToolRegistry } from "../../../src/llm/tools/registry";
import { ChatService, type GeneratedReply } from "../../../src/services/chatService";
import { ModelService } from "../../../src/services/modelService";
import type { ChatCompletionRequest, FunctionTool } from "../../../src/types";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockLLMClient,
  createMockSettingsService,
  createMockTweetService,
} from "../../helpers/mockFactories";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

interface Options {
  enabled?: boolean;
  model?: string | undefined;
  rendersArtifacts?: boolean;
  supportsTools?: boolean;
  image?: () => Promise<ImageResult>;
  /** Web search is on, and the turn after the image fails because of it. */
  webSearchFails?: boolean;
  transcription?: { seconds?: number; cost?: number };
  /** What the model's response reports; null leaves the cost out. */
  modelCost?: number | null;
  /** What the model writes after the image. */
  answer?: string;
  finishReason?: "stop" | "length";
  /** The image model the settings resolve to. */
  chosen?: string;
}

async function run(options: Options = {}): Promise<{
  result: GeneratedReply;
  offered: string[];
  insert: ReturnType<typeof mock>;
  requests: ChatCompletionRequest[];
  imageModels: string[];
}> {
  const requests: ChatCompletionRequest[] = [];
  let turn = 0;
  const llmClient = Object.assign(createMockLLMClient(), {
    generateImage: mock(options.image ?? (async () => ({ base64: PNG, cost: 0.02 }))),
    listModelsWithPricing: mock(async () => [
      {
        id: "test-model:fixture",
        name: "Fixture",
        created: 0,
        contextLength: 128_000,
        pricing: { prompt: "0", completion: "0" },
        inputModalities: ["text"],
        outputModalities: ["text"],
        supportedParameters: options.supportsTools === false ? [] : ["tools"],
      },
    ]),
    chatStream: mock(async function* (
      request: ChatCompletionRequest,
      _signal?: AbortSignal,
      _onGenerationId?: (id: string) => void,
      onResponse?: () => void,
    ) {
      requests.push(request);
      onResponse?.();
      const cost = options.modelCost === undefined ? 0.001 : (options.modelCost ?? undefined);
      const usage = {
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
        cost,
        prompt_tokens_details: { cache_write_tokens: 3 },
      };
      if (turn++ === 0 && request.tools?.length) {
        yield {
          toolCall: {
            index: 0,
            id: "call-1",
            name: "generate_image",
            argumentsDelta: '{"prompt":"a cat"}',
          },
          done: false as const,
        };
        yield { done: true as const, fullText: "", usage, finishReason: "tool_calls" as const };
        return;
      }
      if (options.webSearchFails) throw new WebSearchFailedError("search failed");
      const fullText = options.answer ?? "done";
      if (fullText) yield { content: fullText, done: false as const };
      yield { done: true as const, fullText, usage, finishReason: options.finishReason ?? "stop" };
    }),
  });
  const settingsService = createMockSettingsService();
  settingsService.getGuildSettings = mock(async (guildId: string) =>
    createMockGuildSettings({
      guildId,
      historyEnabled: false,
      imageGenerationEnabled: options.enabled ?? true,
      webSearchEnabled: options.webSearchFails ?? false,
    }),
  );
  settingsService.resolveSettings = mock(async (guild) => ({
    model: { value: guild.defaultModel, source: "guild" as const },
    imageModel: options.chosen ? { value: options.chosen, source: "user" as const } : null,
    llmParams: {},
    systemPrompt: null,
  }));
  const registry = new ToolRegistry();
  registry.register(createGenerateImageTool());
  const insert = mock(() => {});
  // The bot's own key, which must not pay for a member's or a guild's image.
  const defaultClient = Object.assign(createMockLLMClient(), {
    listModelsWithPricing: llmClient.listModelsWithPricing,
    generateImage: mock(async () => ({ base64: PNG, cost: 0.02 })),
  });
  const service = new ChatService(
    defaultClient,
    settingsService,
    registry,
    "perplexity",
    createMockTweetService(),
    new ModelService(llmClient),
    createMockApiKeyService(llmClient),
    { insert } as never,
    undefined,
    "model" in options ? options.model : "demo/image",
  );
  const updater: IToolLoopUpdater = {
    beginTurn: () => {},
    stageContent: () => {},
    commitTurn: () => {},
    abortTurn: () => {},
    beginToolBlock: () => {},
    endToolBlock: () => {},
    beginServerToolBlock: () => {},
    endServerToolBlock: () => {},
  };
  const result = await service.generateChatResponse(
    "guild",
    {
      text: "draw a cat",
      rendersArtifacts: options.rendersArtifacts ?? true,
      ...(options.transcription && { transcription: { usage: options.transcription } }),
    },
    "42",
    updater,
    { channelId: "channel", userId: "user", payer: { key: "test-user", source: "user" } },
  );
  expect(defaultClient.generateImage).not.toHaveBeenCalled();
  return {
    result,
    offered: (requests[0]?.tools ?? []).map((tool) =>
      tool.type === "function" ? (tool as FunctionTool).function.name : tool.type,
    ),
    insert,
    requests,
    imageModels: (
      llmClient.generateImage as unknown as ReturnType<
        typeof mock<(request: ImageRequest) => Promise<ImageResult>>
      >
    ).mock.calls.map(([request]) => request.model),
  };
}

describe("ChatService image generation", () => {
  test("returns the image and adds its cost to the reply's usage", async () => {
    const { result, offered, insert } = await run();
    expect(offered).toEqual(["generate_image"]);
    expect(result.status).toBe("final");
    expect(result.artifacts?.map(({ filename }) => filename)).toEqual(["img_42_1.png"]);
    expect(result.warnings).toEqual([]);
    expect(result.usage?.cost).toBeCloseTo(0.022);
    // The image adds a cost without being a turn that failed to report its cache writes.
    expect(result.usage?.prompt_tokens_details?.cache_write_tokens).toBe(6);
    expect(insert.mock.calls[0]?.[0]).toMatchObject({ usageComplete: true });
  });

  test.each([
    [undefined, "demo/image"],
    ["chosen/image", "chosen/image"],
  ])("with the choice %s, draws with %s", async (chosen, expected) => {
    expect((await run({ chosen })).imageModels).toEqual([expected]);
  });

  test.each(["stop", "length"] as const)(
    "a model that ends without text (%s) still delivers its image",
    async (finishReason) => {
      const { result } = await run({ answer: "", finishReason });
      expect(result).toMatchObject({ status: "final", text: "" });
      expect(result.artifacts).toHaveLength(1);
    },
  );

  test("an empty answer after a failed image is still an error", async () => {
    const { result } = await run({ answer: "", image: async () => ({ cost: 0.02 }) });
    expect(result.status).toBe("error");
  });

  test("a failed image is a warning, and a cost it may have caused marks the usage incomplete", async () => {
    const { result, insert } = await run({
      image: async () => {
        throw new TypeError("connection reset");
      },
    });
    expect(result.artifacts).toEqual([]);
    expect(result.warnings).toEqual(["画像を 1 枚生成できませんでした"]);
    expect(result.usage?.cost).toBeUndefined();
    expect(insert.mock.calls[0]?.[0]).toMatchObject({ usageComplete: false });
  });

  test("the answer is not started over after an image was made, and a failed reply shows none", async () => {
    const { result, insert, requests } = await run({ webSearchFails: true });
    expect(requests).toHaveLength(2);
    expect(result.status).toBe("error");
    expect(result.artifacts).toBeUndefined();
    expect(insert.mock.calls[0]?.[0]).toMatchObject({
      outcome: "failed",
      usage: { cost: expect.closeTo(0.021) },
    });
  });

  test.each<[string, Options]>([
    ["the guild setting is off", { enabled: false }],
    ["the deployment has no image model", { model: undefined }],
    ["the deployment has it off, whatever is chosen", { model: undefined, chosen: "x/image" }],
    ["the caller cannot show images", { rendersArtifacts: false }],
    ["the model takes no tools", { supportsTools: false }],
  ])("is not offered when %s", async (_name, options) => {
    const { result, offered } = await run(options);
    expect(offered).toEqual([]);
    expect(result).toMatchObject({ status: "final", text: "done" });
    expect(result.artifacts).toBeUndefined();
  });
});

describe("ChatService transcription cost", () => {
  test("is shown as part of the reply's cost, and logged apart from the model's", async () => {
    const transcription = { seconds: 12, cost: 0.5 };
    const { result, insert } = await run({ enabled: false, transcription });
    expect(result.usage?.cost).toBeCloseTo(0.501);
    expect(result.audioSeconds).toBe(12);
    expect(insert.mock.calls[0]?.[0]).toMatchObject({
      usageComplete: true,
      usage: { cost: 0.001 },
      transcription,
    });
  });

  test.each<[string, Options, object]>([
    ["the transcription's", { transcription: { seconds: 12 } }, { cost: 0.001 }],
    ["the model's", { transcription: { seconds: 12, cost: 0.5 }, modelCost: null }, {}],
  ])(
    "no cost is shown when %s is not known, and the log keeps the rest",
    async (_name, options, usage) => {
      const { result, insert } = await run({ enabled: false, ...options });
      expect(result.usage).toMatchObject({ total_tokens: 2 });
      expect(result.usage?.cost).toBeUndefined();
      expect(insert.mock.calls[0]?.[0]).toMatchObject({
        usageComplete: false,
        usage,
        transcription: options.transcription,
      });
    },
  );
});
