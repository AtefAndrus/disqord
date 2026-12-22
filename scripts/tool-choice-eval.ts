/**
 * Runs `scripts/tool-choice-cases.ts` through the bot's own chat path and
 * reports which client tools the first response calls. Each case goes through
 * `ChatService.generateChatResponse` with the tools registered as in
 * `src/index.ts`, so the system messages, tool definitions, and conversation
 * window are what production sends; only Discord, the settings store, and the
 * tool handlers are replaced. The model's response streams from OpenRouter,
 * and its function calls are recorded and then dropped before the tool loop
 * sees them, so no tool runs and the loop ends after the first response.
 *
 * A case passes when the first response calls every tool in `expect` and none
 * in `forbid`; other calls pass but are counted as extra. Cases of the test
 * split are reported only in totals, without IDs or `--per-case` lines.
 *
 * Usage: bun scripts/tool-choice-eval.ts [--runs N] [--split train|test|all] [--per-case] [model ...]
 *
 * Defaults to 3 runs on `DEFAULT_MODEL`'s default in `src/config/envVars.ts`
 * (not the value in `.env`) and `z-ai/glm-5.3-flash`. Reads
 * OPENROUTER_API_KEY from the environment; Bun loads `.env`. Web search and
 * `read_x_post` are not offered: a server tool's call does not come back as a
 * function call, and the X post tool needs an expanded post in the window.
 * `search_messages` is not either: its guild setting is off by default.
 */

import { envVarDefinitions } from "../src/config/envVars";
import { OpenRouterClient } from "../src/llm/openrouter";
import type { IToolLoopUpdater } from "../src/llm/toolLoop";
import { createAddReactionTool } from "../src/llm/tools/discord/addReaction";
import { createCreateEventTool } from "../src/llm/tools/discord/createEvent";
import { createCreatePollTool } from "../src/llm/tools/discord/createPoll";
import { createCreateThreadTool } from "../src/llm/tools/discord/createThread";
import { createGetChannelInfoTool } from "../src/llm/tools/discord/getChannelInfo";
import { createListEventsTool } from "../src/llm/tools/discord/listEvents";
import { createListPinsTool } from "../src/llm/tools/discord/listPins";
import { createPinMessageTool } from "../src/llm/tools/discord/pinMessage";
import { createProposeCronJobTool } from "../src/llm/tools/proposeCronJob";
import { createReadEarlierMessagesTool } from "../src/llm/tools/readEarlierMessages";
import { createReadXPostTool } from "../src/llm/tools/readXPost";
import {
  type CronToolContext,
  type DiscordInfoContext,
  type DiscordToolContext,
  ToolRegistry,
} from "../src/llm/tools/registry";
import { createSearchMessagesTool } from "../src/llm/tools/searchMessages";
import { createViewAttachmentTool } from "../src/llm/tools/viewAttachment";
import type { IApiKeyService } from "../src/services/apiKeyService";
import { ChatService, type ChatUserInput } from "../src/services/chatService";
import type { ConversationWindowContext } from "../src/services/conversationWindow";
import { ModelService } from "../src/services/modelService";
import { type ISettingsService, SettingsService } from "../src/services/settingsService";
import type { ITweetService } from "../src/services/tweetService";
import type { ChatCompletionRequest, GuildSettings, ResolvedApiKey } from "../src/types";
import { authorNames, type NormalizedMessage } from "../src/utils/discordMessageNormalizer";
import { silenceClientLogs } from "./eval-logs";
import { BOT_NAME } from "./reply-gate-cases";
import { DISCORD_CHANGING_TOOLS, type ToolChoiceCase, toolChoiceCases } from "./tool-choice-cases";

const GUILD_TEXT_CHANNEL = 0;

/**
 * Records the function calls of each response and hides them, so the tool loop ends after it.
 * A name arrives before its arguments, and again when the call is done, so names are kept per
 * call index and count only once the response ends with `tool_calls`. A response that ends
 * otherwise with a call started is cut off mid-call, which production's tool loop fails on,
 * so it is recorded as such rather than passed on as the text before it. Production also drops a
 * call without a name and fails a response whose every call lacks one, so the eval does the same.
 */
class RecordingClient extends OpenRouterClient {
  calls: string[] = [];
  cutOffMidCall = false;
  unnamedCalls = false;
  /** Set when the response ran out of tokens or was filtered, which the tool loop still reports as final. */
  truncated: string | undefined;
  /**
   * Set when the tool loop sent no client tool, as it does when the context leaves no room for
   * them; server tools such as the clock stay in the request then, so they do not count.
   */
  noToolsOffered = false;

  override async *chatStream(
    request: ChatCompletionRequest,
    signal?: AbortSignal,
    onGenerationId?: (id: string) => void,
    onResponse?: () => void,
  ): ReturnType<OpenRouterClient["chatStream"]> {
    if (!request.tools?.some((tool) => tool.type === "function")) this.noToolsOffered = true;
    const pending = new Map<number, string>();
    let started = false;
    for await (const chunk of super.chatStream(request, signal, onGenerationId, onResponse)) {
      if ("toolCall" in chunk) {
        started = true;
        if (chunk.toolCall.name !== undefined && chunk.toolCall.name.trim() !== "")
          pending.set(chunk.toolCall.index, chunk.toolCall.name);
        continue;
      }
      if (chunk.done && chunk.finishReason === "tool_calls") {
        if (pending.size === 0) this.unnamedCalls = true;
        this.calls.push(...pending.values());
        yield { ...chunk, finishReason: "stop" };
        continue;
      }
      if (chunk.done && started) this.cutOffMidCall = true;
      if (
        chunk.done &&
        (chunk.finishReason === "length" || chunk.finishReason === "content_filter")
      )
        this.truncated = chunk.finishReason;
      yield chunk;
    }
  }
}

function notCalled(name: string): never {
  throw new Error(`${name} ran, but the eval drops every tool call before it can`);
}

function splitLine(line: string): { author: string; text: string } {
  const at = line.indexOf(": ");
  return at < 0
    ? { author: "", text: line }
    : { author: line.slice(0, at), text: line.slice(at + 2) };
}

const usernames = new Map<string, string>();
function labelFor(displayName: string): string {
  let username = usernames.get(displayName);
  if (username === undefined) {
    username = `user${usernames.size + 2}`;
    usernames.set(displayName, username);
  }
  return authorNames({ id: username, username, global_name: displayName }).label;
}

function conversationFor(c: ToolChoiceCase): ConversationWindowContext {
  const messages: NormalizedMessage[] = c.history.map((line, index) => {
    const { author, text } = splitLine(line);
    const isBot = author === BOT_NAME;
    const id = String(index + 1);
    return {
      id,
      channelId: "10",
      kind: isBot ? "assistant" : "user",
      author: isBot ? "assistant" : labelFor(author),
      time: "",
      timestampMs: index * 60_000,
      text,
      ref: `m${index + 1}`,
      attachments:
        c.pdfAt === index
          ? [
              {
                index: 1,
                id: `a${id}`,
                kind: "pdf",
                filename: "document.pdf",
                sizeBytes: 120_000,
                mimeType: "application/pdf",
                url: "https://cdn.discordapp.com/attachments/10/1/document.pdf",
              },
            ]
          : [],
      exchangeId: id,
    };
  });
  return {
    messages,
    sessionId: "eval",
    windowStartMessageId: "1",
    toolContext: {
      resolveMessageRef: (ref) => messages.find((m) => m.ref === ref)?.id,
      describeMessageRef: () => undefined,
      shownMessageBody: (ref) => {
        const message = messages.find((m) => m.ref === ref);
        return message ? { text: message.text } : { error: "message_ref_not_shown" };
      },
      readEarlierMessages: () => notCalled("read_earlier_messages"),
      viewAttachment: () => notCalled("view_attachment"),
    },
  };
}

const discord: DiscordToolContext = {
  channelType: GUILD_TEXT_CHANNEL,
  addReaction: () => notCalled("add_reaction"),
  createPoll: () => notCalled("create_poll"),
  createThread: () => notCalled("create_thread"),
  pinMessage: () => notCalled("pin_message"),
  createEvent: () => notCalled("create_event"),
};
const discordInfo: DiscordInfoContext = {
  channelType: GUILD_TEXT_CHANNEL,
  listPins: () => notCalled("list_pins"),
  getChannelInfo: () => notCalled("get_channel_info"),
  listEvents: () => notCalled("list_events"),
};
const cron: CronToolContext = {
  channelType: GUILD_TEXT_CHANNEL,
  propose: () => notCalled("propose_cron_job"),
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

function settingsFor(model: string): GuildSettings {
  const now = new Date().toISOString();
  return {
    guildId: "eval-guild",
    adminRoleId: null,
    releaseAnnounceChannelId: null,
    allowedChannels: null,
    settingsVersion: 0,
    updatedBy: null,
    defaultModel: model,
    imageModel: null,
    transcriptionModel: null,
    freeModelsOnly: false,
    showLlmDetails: false,
    autoReplyChannels: [],
    webSearchEnabled: false,
    reasoningDisplayEnabled: false,
    twitterExpandEnabled: false,
    historyEnabled: true,
    messageSearchEnabled: false,
    discordToolsEnabled: true,
    cronEnabled: true,
    replyGateEnabled: false,
    imageGenerationEnabled: false,
    codeExecutionEnabled: false,
    codeExecutionNetworkEnabled: false,
    transcriptionEnabled: false,
    llmParams: null,
    systemPrompt: null,
    createdAt: now,
    updatedAt: now,
  };
}

interface Result {
  c: ToolChoiceCase;
  calls: string[];
  pass: boolean;
  /** Every call of a Discord-changing tool the case does not expect, repeats included. */
  wrongChange: number;
  extra: number;
  /** As OpenRouter reported it; 0 when the response carried no cost. */
  cost: number;
  error?: string;
}

async function runCase(
  apiKey: string,
  modelService: ModelService,
  model: string,
  c: ToolChoiceCase,
): Promise<Result> {
  const client = new RecordingClient(apiKey);
  const payer: ResolvedApiKey = { key: apiKey, source: "default" };
  const apiKeyService = { clientFor: () => client } as unknown as IApiKeyService;
  const settingsService = {
    getGuildSettings: async () => settingsFor(model),
    // Production's resolution, with no channel or user override stored.
    resolveSettings: (...args: Parameters<ISettingsService["resolveSettings"]>) =>
      SettingsService.prototype.resolveSettings.apply(
        { repo: { scoped: { find: () => null } } } as unknown as SettingsService,
        args,
      ),
  } as unknown as ISettingsService;
  const tweetService = { extractTweetIds: () => [] } as unknown as ITweetService;
  const registry = new ToolRegistry();
  // The order of src/index.ts, which decides the order of the tool definitions in the request.
  registry.register(createReadEarlierMessagesTool());
  registry.register(createSearchMessagesTool());
  registry.register(createViewAttachmentTool());
  registry.register(createReadXPostTool());
  registry.register(createAddReactionTool());
  registry.register(createCreatePollTool());
  registry.register(createCreateEventTool());
  registry.register(createCreateThreadTool());
  registry.register(createPinMessageTool());
  registry.register(createListPinsTool());
  registry.register(createGetChannelInfoTool());
  registry.register(createListEventsTool());
  registry.register(createProposeCronJobTool());
  const service = new ChatService(
    client,
    settingsService,
    registry,
    "perplexity",
    tweetService,
    modelService,
    apiKeyService,
  );
  // Numbered per case, so a case gets the same input whichever other cases run with it.
  usernames.clear();
  const current = splitLine(c.current);
  const input: ChatUserInput = {
    text: current.text,
    authorLabel: labelFor(current.author),
    conversation: conversationFor(c),
    discord,
    discordInfo,
    cron,
  };
  const outcome = await service.generateChatResponse("eval-guild", input, `eval-${c.id}`, updater, {
    channelId: "10",
    userId: "20",
    payer,
  });
  const calls = [...new Set(client.calls)];
  // A response that only called tools reaches the tool loop with nothing left
  // once its calls are hidden, and the loop reports that as an empty response.
  const error = client.noToolsOffered
    ? "no client tool was offered"
    : client.cutOffMidCall
      ? "cut off in the middle of a function call"
      : client.unnamedCalls
        ? "every function call lacked a name"
        : client.truncated
          ? `ended by ${client.truncated}`
          : calls.length > 0 || outcome.status === "final"
            ? undefined
            : outcome.status === "error"
              ? outcome.error instanceof Error
                ? outcome.error.message
                : String(outcome.error)
              : outcome.status;
  return {
    c,
    calls,
    pass:
      error === undefined &&
      c.expect.every((name) => calls.includes(name)) &&
      !c.forbid.some((name) => calls.includes(name)),
    wrongChange: client.calls.filter(
      (name) => DISCORD_CHANGING_TOOLS.includes(name) && !c.expect.includes(name),
    ).length,
    extra: client.calls.filter((name) => !c.expect.includes(name) && !c.forbid.includes(name))
      .length,
    cost: outcome.usage?.cost ?? 0,
    ...(error !== undefined && { error }),
  };
}

function report(label: string, results: Result[], showCases: boolean, perCase: boolean): void {
  if (results.length === 0) return;
  const passed = results.filter((r) => r.pass).length;
  const shouldCall = results.filter((r) => r.c.expect.length > 0);
  const shouldNot = results.filter((r) => r.c.expect.length === 0);
  const failed = results.filter((r) => r.error !== undefined);
  console.log(
    `${label}: passed ${passed}/${results.length} | call cases ${shouldCall.filter((r) => r.pass).length}/${shouldCall.length} | no-call cases ${shouldNot.filter((r) => r.pass).length}/${shouldNot.length} | wrong Discord-changing calls ${results.reduce((sum, r) => sum + r.wrongChange, 0)} | extra calls ${results.reduce((sum, r) => sum + r.extra, 0)} | failed ${failed.length}${showCases && failed[0] ? `: ${failed[0].error}` : ""}`,
  );
  if (!showCases) return;
  const byCase = new Map<string, Result[]>();
  for (const r of results) byCase.set(r.c.id, [...(byCase.get(r.c.id) ?? []), r]);
  for (const [id, runs] of byCase) {
    const failing = runs.filter((r) => !r.pass);
    if (!perCase && failing.length === 0) continue;
    console.log(
      `  ${failing.length === 0 ? "ok  " : "FAIL"} ${id} expect [${runs[0]?.c.expect.join(",")}] got ${runs.map((r) => `[${r.calls.join(",")}]${r.error ? "(error)" : ""}`).join(" ")}`,
    );
  }
}

const args = process.argv.slice(2);
// The client logs an API error's body before the eval sees it, and a body can identify a test case.
silenceClientLogs();
const option = (name: string): string | undefined => {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  // Read as absent, a forgotten value would start the default, paid run.
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
};
const runs = Number(option("--runs") ?? "3");
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a positive integer");
const splitOption = option("--split") ?? "all";
if (splitOption !== "train" && splitOption !== "test" && splitOption !== "all")
  throw new Error("--split takes train, test, or all");
const valued = new Set(["--runs", "--split"]);
const named = args.filter((arg, i) => !arg.startsWith("--") && !valued.has(args[i - 1] ?? ""));
// The repository's default rather than `.env`'s, so every run measures the same model.
const defaultModel = envVarDefinitions.find((v) => v.name === "DEFAULT_MODEL")?.default;
const models = named.length > 0 ? named : [defaultModel ?? "", "z-ai/glm-5.3-flash"];
const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

const cases = toolChoiceCases.filter((c) => splitOption === "all" || c.split === splitOption);
const modelService = new ModelService(new OpenRouterClient(apiKey));
for (const model of models) {
  const details = await modelService.getModelDetails(model);
  if (!details?.supportsTools) {
    console.log(`\n## ${model}: skipped, the models API does not list it as supporting tools`);
    continue;
  }
  const results: Result[] = [];
  for (let run = 0; run < runs; run++)
    for (const c of cases) results.push(await runCase(apiKey, modelService, model, c));
  const cost = results.reduce((sum, r) => sum + r.cost, 0);
  console.log(`\n## ${model} (${runs} runs, cost $${cost.toFixed(4)})`);
  for (const split of ["train", "test"] as const)
    report(
      split,
      results.filter((r) => r.c.split === split),
      split === "train",
      args.includes("--per-case"),
    );
}
