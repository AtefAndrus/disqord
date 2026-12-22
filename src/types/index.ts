export type GuildId = string;
export type ChannelId = string;
export type UserId = string;
export type MessageId = string;

export type ApiKeyScope = "user" | "guild";
export type ApiKeySource = ApiKeyScope | "default";
export interface ResolvedApiKey {
  key: string;
  source: ApiKeySource;
}

export interface GuildSettings {
  guildId: GuildId;
  adminRoleId: string | null;
  releaseAnnounceChannelId: ChannelId | null;
  allowedChannels: ChannelId[] | null;
  settingsVersion: number;
  updatedBy: string | null;
  defaultModel: string;
  /** Null when the guild has not chosen one, and then the deployment's model is used. */
  imageModel: string | null;
  /** Null when the guild has not chosen one, and then the built-in default is used. */
  transcriptionModel: string | null;
  llmParams: string | null;
  systemPrompt: string | null;
  freeModelsOnly: boolean;
  showLlmDetails: boolean;
  autoReplyChannels: ChannelId[];
  webSearchEnabled: boolean;
  reasoningDisplayEnabled: boolean;
  twitterExpandEnabled: boolean;
  historyEnabled: boolean;
  messageSearchEnabled: boolean;
  discordToolsEnabled: boolean;
  cronEnabled: boolean;
  replyGateEnabled: boolean;
  imageGenerationEnabled: boolean;
  codeExecutionEnabled: boolean;
  codeExecutionNetworkEnabled: boolean;
  transcriptionEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Something the bot attaches to a reply. Only checked bytes become one: the
 * layout and rendering code never sees a URL, a data URL, or base64, for which
 * it could not apply the producer's own checks.
 */
export interface ResponseArtifact {
  kind: "image" | "file";
  bytes: Uint8Array;
  /** An ASCII name, unique within the reply. */
  filename: string;
  /** Alternative text, at most 1024 UTF-16 code units. */
  description?: string;
  /** The model that made an image. */
  model?: string;
}

export interface OpenRouterModel {
  id: string;
  name: string;
  created: number;
  contextLength: number;
  pricing: {
    prompt: string;
    completion: string;
    image?: string;
    request?: string;
    /** Per token written to the prompt cache; absent or "0" when writing is not charged. */
    input_cache_write?: string;
  };
  inputModalities: string[];
  outputModalities: string[];
  supportedParameters?: string[];
  defaultParameters?: OpenRouterDefaultParameters;
  /** `top_provider.max_completion_tokens`; null or absent when OpenRouter does not state one. */
  maxCompletionTokens?: number | null;
}

export interface OpenRouterDefaultParameters {
  temperature?: number | null;
  top_p?: number | null;
  top_k?: number | null;
  frequency_penalty?: number | null;
  presence_penalty?: number | null;
  repetition_penalty?: number | null;
}

/** `ttl` is left out: Anthropic's 5 minutes and OpenAI's 30 minutes are the cheapest writes. */
export interface PromptCacheBreakpoint {
  mode: "explicit";
}

export interface TextContentPart {
  type: "text";
  text: string;
  /** Marks the end of a prefix for the provider to cache. */
  prompt_cache_breakpoint?: PromptCacheBreakpoint;
}

export interface ImageContentPart {
  type: "image_url";
  image_url: { url: string };
}

export interface FileContentPart {
  type: "file";
  file: { filename: string; file_data: string };
}

export interface VideoContentPart {
  type: "video_url";
  video_url: { url: string };
}

export type ChatMessageContent =
  | TextContentPart
  | ImageContentPart
  | FileContentPart
  | VideoContentPart;

export interface FileParserPlugin {
  id: "file-parser";
  pdf?: { engine: "cloudflare-ai" | "mistral-ocr" | "native" };
}

export type ChatPlugin = FileParserPlugin;

export interface FunctionToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface FunctionTool {
  type: "function";
  function: FunctionToolDefinition;
}

/** server tool（openrouter:web_search 等）は opaque に透過させる */
export interface ServerTool {
  type: string;
  [key: string]: unknown;
}

export type Tool = FunctionTool | ServerTool;

export type ToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } };

export interface ToolCallFunction {
  name: string;
  arguments: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: ToolCallFunction;
}

export interface UserChatMessage {
  role: "user";
  content: string | ChatMessageContent[];
}

export interface SystemChatMessage {
  role: "system";
  content: string | ChatMessageContent[];
}

export interface AssistantChatMessage {
  role: "assistant";
  content: string | null;
  reasoningItems?: ResponsesReasoningItem[];
  tool_calls?: ToolCall[];
}

export interface ToolChatMessage {
  role: "tool";
  content: string | ResponsesInputContentPart[];
  tool_call_id: string;
}

/** Only within one generation: `runToolLoop()` never returns it in its history. */
export interface ServerToolItemMessage {
  role: "server_tool_item";
  item: Record<string, unknown>;
  /** Never set; it lets `content` be read off any `ChatMessage`. */
  content?: undefined;
}

export type ChatMessage =
  | UserChatMessage
  | SystemChatMessage
  | AssistantChatMessage
  | ToolChatMessage
  | ServerToolItemMessage;

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  include?: "reasoning.encrypted_content"[];
  reasoning?: ResponsesReasoningConfig;
  plugins?: ChatPlugin[];
  tools?: Tool[];
  tool_choice?: ToolChoice;
  /** Server tool runs this one request may make; client tool calls do not count. */
  max_tool_calls?: number;
  parallel_tool_calls?: boolean;
  session_id?: string;
  safety_identifier?: string;
  max_output_tokens?: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  text?: { verbosity: "low" | "medium" | "high" | "xhigh" | "max" };
}

export interface ChatCompletionResponse {
  id?: string;
  model?: string;
  provider?: string;
  webSearch?: WebSearchTrace;
  webFetches?: WebFetchCall[];
  choices: {
    message: {
      role: "assistant";
      content: string;
    };
  }[];
  /**
   * Chat Completions field names are kept as the internal shape even though
   * the wire is the Responses API: the footer and the usage accounting of
   * later changes read these names, so `OpenRouterClient` maps
   * `input_tokens`/`output_tokens` onto them at the boundary. Optional keys
   * are absent when the API did not report them; absent is "unknown", not 0.
   */
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
      cache_write_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
    cost_details?: {
      upstream_inference_cost?: number;
      upstream_inference_prompt_cost?: number;
      upstream_inference_completions_cost?: number;
      server_tool_cost?: number;
    };
    is_byok?: boolean;
    server_tool_use_details?: ServerToolUseDetails;
  };
}

/**
 * Omitted from `usage` entirely when no server tool ran in the request.
 * A type alias rather than an interface: `toolLoop.ts` sums usage detail
 * objects generically, and only an alias is assignable to a string-keyed record.
 */
export type ServerToolUseDetails = {
  tool_calls_requested?: number;
  tool_calls_executed?: number;
  web_search_requests?: number;
};

// ---- Responses API wire shapes (`POST /api/v1/responses`). Only
// `OpenRouterClient` sees these; everything else keeps the
// `ChatCompletionRequest` / `ChatCompletionResponse` shapes above. ----

export type ResponsesInputContentPart =
  | { type: "input_text"; text: string; prompt_cache_breakpoint?: PromptCacheBreakpoint }
  | { type: "input_image"; image_url: string; detail: "auto" }
  | { type: "input_file"; filename: string; file_data: string }
  | { type: "input_video"; video_url: string };

/** An opaque Responses reasoning text part; unknown fields are preserved when the item is resent. */
export interface ResponsesReasoningTextPart {
  text: string;
  [key: string]: unknown;
}

/** A complete reasoning output item, kept exactly as received for a tool-loop continuation. */
export interface ResponsesReasoningItem {
  type: "reasoning";
  id: string;
  summary: ResponsesReasoningTextPart[];
  content?: ResponsesReasoningTextPart[] | null;
  [key: string]: unknown;
}

export interface ResponsesReasoningConfig {
  summary?: "auto";
  effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  max_tokens?: number;
}

/** Provider-authored reasoning text extracted for the final attachment. */
export type ReasoningDisplayText = string;

export type ResponsesInputItem =
  | { role: "system" | "user"; content: string | ResponsesInputContentPart[] }
  | { role: "assistant"; content: string }
  | ResponsesReasoningItem
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string | ResponsesInputContentPart[] }
  | Record<string, unknown>;

export interface ResponsesFunctionTool extends FunctionToolDefinition {
  type: "function";
}

export type ResponsesToolChoice = "auto" | "none" | "required" | { type: "function"; name: string };

export interface ResponsesOutputItem {
  type: string;
  [key: string]: unknown;
}

export interface ResponsesResult {
  id?: string;
  model?: string;
  status?: string;
  error?: { code?: number | string; message: string } | null;
  incomplete_details?: { reason?: string } | null;
  output?: ResponsesOutputItem[];
  usage?: unknown;
  openrouter_metadata?: unknown;
}

export interface OpenRouterError {
  code: number;
  message: string;
  metadata?: {
    headers?: {
      "X-RateLimit-Limit"?: string;
      "X-RateLimit-Remaining"?: string;
      "X-RateLimit-Reset"?: string;
    };
  };
}

export interface StreamChunk {
  content: string;
  done: false;
}

export interface StreamToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
}

export interface StreamToolCallChunk {
  toolCall: StreamToolCallDelta;
  done: false;
}

export interface StreamReasoningItemChunk {
  reasoningItem: ResponsesReasoningItem;
  done: false;
}

/**
 * `started` and `finished` are the output item of an `openrouter:shell` run,
 * whose results are shown, or of an `openrouter:web_fetch`, yielded as it
 * arrives so that a run that finished is known even when the stream fails
 * afterwards. `index` is its `output_index`. The client checks only the item's
 * envelope; `item` is unvalidated beyond its `type`.
 * `seen` is any event of another server tool's item: it says that the model
 * has called the tool, and nothing about how many times.
 */
export type StreamServerToolChunk = {
  serverTool:
    | { phase: "seen"; type: string }
    | { phase: "started"; index: number; type: string }
    | { phase: "finished"; index: number; type: string; item: Record<string, unknown> };
  done: false;
};

/**
 * Yielded for an SSE comment line (e.g. OpenRouter's `: OPENROUTER PROCESSING`
 * keep-alive), a non-`data:` field line, or an accepted event that carries
 * no content/tool_call for the caller (lifecycle events, reasoning deltas,
 * the terminal event, ...) — it exists so a consumer
 * measuring inter-chunk gaps (e.g. an idle timeout) observes stream liveness
 * during a heartbeat-only lull instead of mistaking it for a stalled
 * connection. `usage` is populated on the heartbeat yielded for the terminal
 * event (`response.completed` / `response.incomplete`), sent right before
 * `[DONE]`.
 * Without this, that usage is otherwise only observable via the terminal
 * `StreamFinalResult` — unreachable if the caller cancels or the stream
 * errors between this heartbeat and the terminal chunk — so surfacing it
 * here lets a caller keep the last-known usage even when the turn never
 * reaches completion.
 */
export interface StreamHeartbeatChunk {
  heartbeat: true;
  done: false;
  usage?: ChatCompletionResponse["usage"];
}

export interface StreamFinalResult {
  done: true;
  fullText: string;
  usage?: ChatCompletionResponse["usage"];
  model?: string;
  provider?: string;
  finishReason?: string | null;
  /** Absent when no web search ran in the turn. */
  webSearch?: WebSearchTrace;
  /** Absent when the turn returned no displayable reasoning text. */
  reasoningText?: ReasoningDisplayText;
}

/** One `openrouter:web_search` call as the stream reported it. */
export interface WebSearchCall {
  query: string;
  /** Result URLs; OpenRouter omits them for a call refused past `max_uses`. */
  sources: string[];
}

/**
 * A `url_citation` annotation. OpenRouter attaches one per search result
 * handed to the model (all with `start_index`/`end_index` 0 as of
 * 2026-09-22), so it lists the pages the model was given, not the spans of
 * the answer that quote them.
 */
export interface WebSearchResultLink {
  url: string;
  title?: string;
}

export interface WebSearchTrace {
  calls: WebSearchCall[];
  results: WebSearchResultLink[];
}

/** One `openrouter:web_fetch` call, reduced to what may be logged. */
export interface WebFetchCall {
  host: string;
  status: string;
  /** Absent on a fetch refused before any HTTP response. */
  httpStatus?: number;
}
