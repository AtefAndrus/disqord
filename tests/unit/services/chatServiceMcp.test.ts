import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { BadRequestError } from "../../../src/errors";
import { estimateToolResultTokens } from "../../../src/llm/contextBudget";
import type { IToolLoopUpdater } from "../../../src/llm/toolLoop";
import {
  type CronToolContext,
  type IClientTool,
  ToolRegistry,
} from "../../../src/llm/tools/registry";
import { ChatService, type GeneratedReply } from "../../../src/services/chatService";
import { MCP_DESCRIBE_TOOL } from "../../../src/services/mcpService";
import {
  type IMcpToolSession,
  MCP_CONTINUATION_SYSTEM_MESSAGE,
  MCP_SYSTEM_MESSAGE,
  type McpDecidedCall,
  type McpReplyStep,
} from "../../../src/services/mcpToolSession";
import { ModelService } from "../../../src/services/modelService";
import type { ChatCompletionRequest, FunctionTool } from "../../../src/types";
import { logger } from "../../../src/utils/logger";
import type { UsedToolCall } from "../../../src/utils/usedToolItems";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockLLMClient,
  createMockSettingsService,
  createMockTweetService,
} from "../../helpers/mockFactories";

const USED: UsedToolCall = { name: "docs/search", args: {}, result: "SECRET-RESULT" };

const COMMON: IClientTool = {
  name: "common",
  description: "a tool of the bot",
  parameters: { type: "object" },
  isEnabled: () => true,
  validate: (value) => ({ ok: true, value }),
  handler: async () => ({ llmResult: "common result" }),
};

type Turn = "call" | "fetch" | "propose" | "answer" | "refuse";

interface Options {
  /** What each request to the model does; the last one repeats. */
  turns: Turn[];
  /** Empty for a user without a usable tool. */
  tools?: IClientTool[];
  /** False for a reply that has nothing to do with MCP, as with the feature off. */
  mcp?: false;
  supportsTools?: boolean;
  shell?: boolean;
  load?: () => Promise<IClientTool[]>;
  propose?: CronToolContext["propose"];
  stop?: Promise<unknown>;
  steps?: McpReplyStep[];
}

async function run(options: Options): Promise<{
  result: GeneratedReply;
  requests: ChatCompletionRequest[];
  logDetails: (boolean | undefined)[];
  offered: string[][];
  close: ReturnType<typeof mock>;
  read: ReturnType<typeof mock>;
}> {
  const requests: ChatCompletionRequest[] = [];
  const logDetails: (boolean | undefined)[] = [];
  const llmClient = Object.assign(createMockLLMClient(), {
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
      onGenerationId?: (id: string) => void,
      onResponse?: () => void,
      log?: boolean,
    ) {
      const turn = options.turns[Math.min(requests.length, options.turns.length - 1)];
      requests.push(request);
      logDetails.push(log);
      if (turn === "refuse") throw new BadRequestError("schema");
      onGenerationId?.(`gen-${requests.length}`);
      onResponse?.();
      if (turn === "fetch")
        yield {
          serverTool: {
            phase: "finished" as const,
            index: 0,
            type: "openrouter:web_fetch",
            item: {
              type: "openrouter:web_fetch",
              status: "completed",
              url: "https://secret-host.test/",
            },
          },
          done: false as const,
        };
      if (turn === "call" || turn === "propose") {
        yield {
          toolCall: {
            index: 0,
            id: "call-1",
            name: turn === "call" ? "mcp_docs_search" : "propose_cron_job",
            argumentsDelta: '{"q":"SECRET-ARGUMENT"}',
          },
          done: false as const,
        };
        yield { done: true as const, fullText: "", finishReason: "tool_calls" as const };
        return;
      }
      yield { content: "done", done: false as const };
      yield { done: true as const, fullText: "done", finishReason: "stop" as const };
    }),
  });
  const settingsService = createMockSettingsService();
  settingsService.getGuildSettings = mock(async (guildId: string) =>
    createMockGuildSettings({
      guildId,
      historyEnabled: false,
      codeExecutionEnabled: options.shell ?? false,
      cronEnabled: options.propose !== undefined,
    }),
  );
  const registry = new ToolRegistry();
  registry.register(COMMON);
  if (options.propose)
    registry.register({
      ...COMMON,
      name: "propose_cron_job",
      handler: async (_args, ctx, signal) => ({
        llmResult: (await ctx.cron?.propose({} as never, signal)) ?? "",
      }),
    });
  const service = new ChatService(
    settingsService,
    registry,
    "perplexity",
    createMockTweetService(),
    new ModelService(llmClient),
    createMockApiKeyService(llmClient),
    undefined,
    undefined,
    undefined,
    { allowedDomains: [] },
  );
  const used: UsedToolCall[] = [];
  const read = mock(async () => {
    used.push(USED);
    return { llmResult: "SECRET-RESULT" };
  });
  const close = mock(() => {});
  const tools = options.tools ?? [{ ...COMMON, name: "mcp_docs_search", handler: read }];
  const session: IMcpToolSession = {
    load: options.load ?? (async () => tools),
    usedTools: used,
    close,
  };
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
  const generating = service.generateChatResponse(
    "guild",
    {
      text: "question",
      ...(options.mcp !== false && { mcp: session }),
      ...(options.steps && { mcpSteps: options.steps }),
      ...(options.propose && { cron: { channelType: 0, propose: options.propose } }),
    },
    "42",
    updater,
    { channelId: "channel", userId: "user", payer: { key: "test-user", source: "user" } },
  );
  void options.stop?.then(() => service.cancelRequest("42"));
  const result = await generating;
  return {
    result,
    requests,
    logDetails,
    offered: requests.map(({ tools: given }) =>
      (given ?? []).map((tool) =>
        tool.type === "function" ? (tool as FunctionTool).function.name : tool.type,
      ),
    ),
    close,
    read,
  };
}

const instructed = ({ messages }: ChatCompletionRequest): boolean =>
  JSON.stringify(messages).includes(JSON.stringify(MCP_SYSTEM_MESSAGE.content));

describe("ChatService with MCP tools", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("offers them after the common ones, says what they are, and marks what read them", async () => {
    const { result, requests, offered, read, close, logDetails } = await run({
      turns: ["call", "answer"],
    });
    expect(result.status).toBe("final");
    // Leaves room in the context for what the tools return.
    expect(requests[0]?.max_output_tokens).toBeGreaterThan(0);
    expect(offered[0]).toEqual(["common", "mcp_docs_search"]);
    expect(requests.map(instructed)).toEqual([true, true]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(requests[1]?.messages)).toContain("SECRET-RESULT");
    expect(result.mcp).toEqual({ usedTools: [USED], dropped: false });
    // Also the first one, whose request held no result yet: the reply is refused as a whole.
    expect(result.generations).toEqual([
      expect.objectContaining({ id: "gen-1", mcp: true }),
      expect.objectContaining({ id: "gen-2", mcp: true }),
    ]);
    expect(logDetails).toEqual([false, false]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("gives two more turns when the definitions have to be asked for", async () => {
    const search = { ...COMMON, name: "mcp_docs_search" };
    const turns = async (tools: IClientTool[]): Promise<number> =>
      (await run({ turns: ["call"], tools })).requests.length;
    const usual = await turns([search]);
    expect(await turns([search, { ...COMMON, name: MCP_DESCRIBE_TOOL }])).toBe(usual + 2);
  });

  test("keeps what the model writes to a tool, and the pages it reads, out of the log", async () => {
    const info = spyOn(logger, "info").mockImplementation(() => {});
    try {
      await run({ turns: ["call", "fetch"] });
      const messages = info.mock.calls.map(([message]) => message);
      expect(messages).toContain("Tool call");
      expect(messages).toContain("Web fetch");
      expect(JSON.stringify(info.mock.calls)).not.toMatch(/secret/i);
    } finally {
      info.mockRestore();
    }
  });

  test.each([
    [undefined, false],
    [[], true],
  ])("says whether the conversion of a schedule may be logged (tools: %j)", async (tools, log) => {
    const propose = mock(async (..._args: Parameters<CronToolContext["propose"]>) => "ok");
    await run({ turns: ["propose", "answer"], tools, propose });
    expect(propose.mock.calls.map((args) => args[2])).toEqual([log]);
  });

  test("does not mark a reply that was offered them and called none", async () => {
    const { result, logDetails } = await run({ turns: ["answer"] });
    expect(result.mcp).toEqual({ usedTools: [], dropped: false });
    expect(result.generations.map(({ mcp }) => mcp)).toEqual([undefined]);
    expect(logDetails).toEqual([false]);
  });

  test.each([
    ["the user has none", { tools: [] }],
    ["the model takes no tools", { supportsTools: false }],
  ])("changes nothing when %s", async (_, options) => {
    // The request holds the current minute.
    setSystemTime(new Date("2026-12-01T00:00:00Z"));
    const without = await run({ turns: ["answer"], ...options, mcp: false });
    const { result, requests, logDetails, offered, close } = await run({
      turns: ["answer"],
      ...options,
    });
    expect(result.status).toBe("final");
    expect(result.mcp).toBeUndefined();
    expect(requests).toEqual(without.requests);
    expect(requests[0]).not.toHaveProperty("max_output_tokens");
    expect(offered.flat()).not.toContain("mcp_docs_search");
    expect(logDetails).toEqual([true]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("answers without them once when the provider refuses the request", async () => {
    const { result, requests, offered, logDetails } = await run({
      turns: ["refuse", "answer"],
      shell: true,
    });
    expect(result.status).toBe("final");
    expect(result.mcp).toEqual({ usedTools: [], dropped: true });
    expect(offered).toHaveLength(2);
    expect(offered[0]).toContain("mcp_docs_search");
    expect(offered[0]).toContain("openrouter:shell");
    expect(offered[1]).toEqual(["common"]);
    expect(requests.map(instructed)).toEqual([true, false]);
    // The earlier messages can still hold what an MCP server answered.
    expect(logDetails).toEqual([false, false]);
  });

  test("tries only once more, and not after a tool ran", async () => {
    const refused = await run({ turns: ["refuse"] });
    expect(refused.result.status).toBe("error");
    expect(refused.requests).toHaveLength(2);
    const late = await run({ turns: ["call", "refuse"] });
    expect(late.result.status).toBe("error");
    expect(late.requests).toHaveLength(2);
    expect(late.read).toHaveBeenCalledTimes(1);
    expect(late.result.mcp).toEqual({ usedTools: [USED], dropped: false });
    expect(late.result.generations).toEqual([expect.objectContaining({ id: "gen-1", mcp: true })]);
  });

  test("a stop ends the wait for the tools", async () => {
    let reached = (): void => {};
    const loading = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const { result, requests, close } = await run({
      turns: ["answer"],
      load: () => {
        reached();
        return new Promise(() => {});
      },
      stop: loading,
    });
    expect(result.status).toBe("cancelled");
    expect(requests).toEqual([]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("a reply that goes on is given what was decided, and stays out of the log without a tool too", async () => {
    const steps: McpReplyStep[] = [
      {
        answer: "確認してください。",
        calls: [
          {
            tool: "docs/post",
            args: { title: "a" },
            outcome: "実行しました",
            result: { isError: false, text: "x".repeat(100_000), omitted: 1 },
          },
          { tool: "docs/post", args: {}, outcome: "取り消しました" },
        ],
      },
      { answer: "", calls: [{ tool: "docs/post", args: {}, outcome: "失敗しました" }] },
    ];
    const { requests, result, logDetails } = await run({ turns: ["answer"], mcp: false, steps });
    const messages = requests[0]?.messages ?? [];
    expect(messages.slice(-4).map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "user",
      "user",
    ]);
    expect(messages).toContain(MCP_CONTINUATION_SYSTEM_MESSAGE);
    expect(messages).toContain(MCP_SYSTEM_MESSAGE);
    const told = String(messages.at(-2)?.content);
    const [first, second] = JSON.parse(told.slice(told.indexOf("\n") + 1));
    expect(first).toMatchObject({ tool: "docs/post", arguments: { title: "a" } });
    // Each may take what one result takes.
    expect(first.result.length).toBeLessThan(50_000);
    expect(first.result.length).toBeGreaterThan(5_000);
    expect(second).toEqual({ tool: "docs/post", arguments: {}, outcome: "取り消しました" });
    expect(logDetails).toEqual([false]);
    expect(result.generations).toEqual([expect.objectContaining({ mcp: true })]);
    // Written out, line breaks take more than they do in the text.
    const broken = await run({
      turns: ["answer"],
      mcp: false,
      steps: [
        {
          answer: "",
          calls: [
            {
              tool: "docs/post",
              args: {},
              outcome: "実行しました",
              result: { isError: false, text: "a\n".repeat(50_000), omitted: 0 },
            },
          ],
        },
      ],
    });
    const written = String(broken.requests[0]?.messages.at(-1)?.content);
    expect(estimateToolResultTokens(written)).toBeLessThan(8_100);
    expect(estimateToolResultTokens(written)).toBeGreaterThan(4_000);
    // More of them share what a reply may read.
    const many = Array.from({ length: 6 }, () => steps[0]?.calls[0] as McpDecidedCall);
    const crowded = await run({
      turns: ["answer"],
      mcp: false,
      steps: [{ answer: "", calls: many }],
    });
    const shared = String(crowded.requests[0]?.messages.at(-1)?.content);
    const [oneOfMany] = JSON.parse(shared.slice(shared.indexOf("\n") + 1));
    expect(oneOfMany.result.length).toBeLessThan(first.result.length * 0.6);
    const ordinary = await run({ turns: ["answer"], mcp: false });
    expect(ordinary.requests[0]?.messages).not.toContain(MCP_CONTINUATION_SYSTEM_MESSAGE);
    expect(ordinary.requests[0]?.messages).not.toContain(MCP_SYSTEM_MESSAGE);
    expect(ordinary.logDetails).toEqual([true]);
  });
});
