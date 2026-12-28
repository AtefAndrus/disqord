import {
  type CallToolResult,
  Client,
  extractWWWAuthenticateParams,
  InsufficientScopeError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  type Tool,
} from "@modelcontextprotocol/client";
import packageJson from "../../package.json";
import { abortable } from "../utils/abortable";
import {
  createPublicFetch,
  type FetchRefusal,
  type FetchRefusedError,
  type PublicFetchOptions,
} from "../utils/publicFetch";

/** Covers the connection and the tool list together. */
export const MCP_OPEN_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 3_000;
/** Each page can be as large as a whole response may be. */
const MAX_LIST_PAGES = 20;

export interface McpEndpoint {
  url: string;
  token?: string;
  /** Set only for an origin that the operator allowed for the guild. */
  allowPrivate: boolean;
}

/** The parts of a tool's definition that the bot stores, shows, and compares. */
export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Tool["inputSchema"];
  annotations?: Tool["annotations"];
}

export interface McpCallResult {
  isError: boolean;
  text: string;
  /** Images, audio, and other content left out of `text`. */
  omitted: number;
}

export type McpFailure =
  | FetchRefusal
  | "cancelled"
  /** The stored token cannot be decrypted, so nothing was sent. */
  | "token_unreadable"
  | "timeout"
  | "unauthorized"
  /** The registrant has to sign in again, so nothing was sent. */
  | "signin_required"
  | "input_required"
  | "failed";

/** How a server that answered 401 says to sign in. */
export interface McpChallenge {
  resourceMetadataUrl?: URL;
  scope?: string;
}

/** The failure and the status hold no text from the server, so that they can be logged. */
export class McpClientError extends Error {
  constructor(
    readonly failure: McpFailure,
    readonly status?: number,
    /** Written by the server. Only of an `unauthorized` connection. */
    readonly challenge?: McpChallenge,
  ) {
    super(`MCP request failed: ${failure}`);
    this.name = "McpClientError";
  }
}

export interface IMcpConnection {
  /** What the server listed when the connection was opened. */
  readonly tools: readonly McpToolDefinition[];
  /**
   * A rejection does not tell whether the server ran the tool, and leaves the
   * connection unusable.
   */
  callTool(
    definition: McpToolDefinition,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<McpCallResult>;
  /** Never rejects. */
  close(): Promise<void>;
}

export interface IMcpClient {
  open(endpoint: McpEndpoint, signal?: AbortSignal): Promise<IMcpConnection>;
}

function toDefinition(tool: Tool): McpToolDefinition {
  return {
    name: tool.name,
    ...(tool.description !== undefined && { description: tool.description }),
    inputSchema: tool.inputSchema,
    ...(tool.annotations !== undefined && { annotations: tool.annotations }),
  };
}

function toCallResult(result: CallToolResult): McpCallResult {
  const texts: string[] = [];
  let omitted = 0;
  for (const part of result.content) {
    if (part.type === "text") texts.push(part.text);
    else if (part.type === "resource" && "text" in part.resource) texts.push(part.resource.text);
    else omitted++;
  }
  if (texts.length === 0 && result.structuredContent !== undefined)
    texts.push(JSON.stringify(result.structuredContent));
  return { isError: result.isError === true, text: texts.join("\n"), omitted };
}

function toClientError(
  error: unknown,
  refused: AbortSignal,
  deadline: AbortSignal,
  signal: AbortSignal | undefined,
): McpClientError {
  if (signal?.aborted) return new McpClientError("cancelled");
  if (refused.aborted) return new McpClientError((refused.reason as FetchRefusedError).refusal);
  if (deadline.aborted) return new McpClientError("timeout");
  if (error instanceof SdkHttpError)
    return new McpClientError(error.status === 401 ? "unauthorized" : "failed", error.status);
  if (error instanceof InsufficientScopeError) return new McpClientError("failed", 403);
  if (error instanceof SdkError) {
    if (error.code === SdkErrorCode.RequestTimeout) return new McpClientError("timeout");
    if (
      error.code === SdkErrorCode.UnsupportedResultType &&
      (error.data as { resultType?: unknown } | undefined)?.resultType === "input_required"
    )
      return new McpClientError("input_required");
  }
  return new McpClientError("failed");
}

export class McpClient implements IMcpClient {
  constructor(
    private readonly fetchOptions: Omit<PublicFetchOptions, "allowPrivate"> = {},
    private readonly openTimeoutMs = MCP_OPEN_TIMEOUT_MS,
  ) {}

  async open(endpoint: McpEndpoint, signal?: AbortSignal): Promise<IMcpConnection> {
    // The SDK wraps or drops a refusal, and keeps waiting for a stream that one cut off.
    const refused = new AbortController();
    const publicFetch = createPublicFetch({
      ...this.fetchOptions,
      allowPrivate: endpoint.allowPrivate,
      onRefused: (error) => refused.abort(error),
    });
    // Until the handshake ends, closing the SDK's client does not stop the transport's requests.
    const closed = new AbortController();
    let challenge: McpChallenge | undefined;
    const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
      fetch: async (url, init) => {
        // The stream for notifications, which the bot does not use. 405 is how a server says it
        // has none. A stream that resumes a response has this header.
        if (init?.method === "GET" && !new Headers(init.headers).has("last-event-id"))
          return new Response(null, { status: 405 });
        const response = await publicFetch(url, {
          ...init,
          signal: AbortSignal.any([closed.signal, ...(init?.signal ? [init.signal] : [])]),
        });
        if (response.status === 401) {
          const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
          challenge = { resourceMetadataUrl, scope };
        }
        return response;
      },
      ...(endpoint.token !== undefined && {
        requestInit: { headers: { Authorization: `Bearer ${endpoint.token}` } },
      }),
    });
    const client = new Client(
      { name: packageJson.name, version: packageJson.version },
      {
        versionNegotiation: { mode: "auto" },
        inputRequired: { autoFulfill: false },
        listMaxPages: MAX_LIST_PAGES,
        // The default sink is the console, and the messages can quote the server.
        logger: {},
      },
    );
    const close = async (): Promise<void> => {
      // Only a server of an earlier protocol version holds a session to end.
      if (transport.sessionId)
        await Promise.race([
          transport.terminateSession().catch(() => {}),
          Bun.sleep(CLOSE_TIMEOUT_MS),
        ]);
      await client.close().catch(() => {});
      closed.abort();
    };

    const deadline = AbortSignal.timeout(this.openTimeoutMs);
    const options = {
      signal: AbortSignal.any([deadline, refused.signal, ...(signal ? [signal] : [])]),
      timeout: this.openTimeoutMs,
    };
    const connectAndList = async (): Promise<McpToolDefinition[]> => {
      await client.connect(transport, options);
      const listed = await client.listTools(undefined, { ...options, cacheMode: "refresh" });
      return listed.tools.map(toDefinition);
    };
    let tools: McpToolDefinition[];
    try {
      // Parts of the SDK's handshake do not watch the signal or the time limit they are given.
      tools = await abortable(connectAndList(), options.signal);
    } catch (error) {
      void close();
      const { failure, status } = toClientError(error, refused.signal, deadline, signal);
      throw new McpClientError(failure, status, failure === "unauthorized" ? challenge : undefined);
    }

    return {
      tools,
      callTool: async (definition, args, { signal: callSignal, timeoutMs }) => {
        const callDeadline = AbortSignal.timeout(timeoutMs);
        try {
          const result = await client.callTool(
            { name: definition.name, arguments: args },
            {
              // Without it the SDK can send the call twice after a header mismatch.
              toolDefinition: definition,
              signal: AbortSignal.any([
                callDeadline,
                refused.signal,
                ...(callSignal ? [callSignal] : []),
              ]),
              timeout: timeoutMs,
            },
          );
          return toCallResult(result);
        } catch (error) {
          throw toClientError(error, refused.signal, callDeadline, callSignal);
        }
      },
      close,
    };
  }
}
