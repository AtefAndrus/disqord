import {
  type AuthorizationServerMetadata,
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  OAuthError,
  OAuthErrorCode,
  type OAuthTokens,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/client";
import packageJson from "../../package.json";
import {
  createPublicFetch,
  type FetchRefusal,
  FetchRefusedError,
  type PublicFetchOptions,
} from "../utils/publicFetch";
import type { McpChallenge } from "./mcpClient";

/**
 * Nothing listens here: the browser stays on the address, which the user copies back. The port is
 * one that no common software uses, so that no other page takes the place of the browser's error.
 */
export const MCP_CALLBACK_URL = "http://127.0.0.1:47631/callback";
const REQUEST_TIMEOUT_MS = 10_000;
/** Leaves room for the rest of the panel that shows it. */
const MAX_AUTHORIZATION_URL_CHARS = 2_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type McpOAuthFailure =
  | FetchRefusal
  /** The servers do not offer what the bot needs. Trying again does not help. */
  | "signin_unsupported"
  /** The authorization server no longer accepts the client or the refresh token. */
  | "signin_rejected"
  /** Any other failure, after which another try can succeed. */
  | "signin_failed";

/** Carries no text from a server, so that it can be logged. */
export class McpOAuthError extends Error {
  constructor(
    readonly failure: McpOAuthFailure,
    readonly status?: number,
  ) {
    super(`MCP sign-in failed: ${failure}`);
    this.name = "McpOAuthError";
  }
}

/**
 * What every token request needs. It is stored with the tokens, so that a refresh token never goes
 * to another server than the one that issued it, whatever the MCP server says later.
 */
export interface McpOAuthGrant {
  client: { client_id: string; client_secret?: string; token_endpoint_auth_method?: string };
  server: Pick<
    AuthorizationServerMetadata,
    | "issuer"
    | "authorization_endpoint"
    | "token_endpoint"
    | "response_types_supported"
    | "token_endpoint_auth_methods_supported"
    | "authorization_response_iss_parameter_supported"
  >;
  /** The MCP server that the tokens are for (RFC 8707). */
  resource: string;
  scope?: string;
}

/** One attempt of the user to sign in. Neither value is used twice. */
export interface McpAuthorizationRequest {
  url: string;
  state: string;
  codeVerifier: string;
}

export interface McpTokens {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds?: number;
}

/** Whether the operator lifted the address check for the origin of a URL. */
export type AllowsPrivate = (url: string) => boolean;

/** Every method rejects with `McpOAuthError` alone. */
export interface IMcpOAuth {
  /** Finds the authorization server of an MCP server, and registers the bot there. */
  prepare(
    serverUrl: string,
    challenge: McpChallenge,
    allowsPrivate: AllowsPrivate,
  ): Promise<McpOAuthGrant>;
  authorize(grant: McpOAuthGrant): Promise<McpAuthorizationRequest>;
  exchange(
    grant: McpOAuthGrant,
    answer: { code: string; iss: string; codeVerifier: string },
    allowsPrivate: AllowsPrivate,
  ): Promise<McpTokens>;
  refresh(
    grant: McpOAuthGrant,
    refreshToken: string,
    allowsPrivate: AllowsPrivate,
  ): Promise<McpTokens>;
}

/** The last answer or failure of a request, which the errors of the SDK do not tell. */
interface Trace {
  status?: number;
  error?: unknown;
}

function toTokens(tokens: OAuthTokens): McpTokens {
  return {
    accessToken: tokens.access_token,
    ...(tokens.refresh_token !== undefined && { refreshToken: tokens.refresh_token }),
    ...(tokens.expires_in !== undefined && { expiresInSeconds: tokens.expires_in }),
  };
}

/** `otherwise` is for an answer that arrived and that no later try would change. */
function toFailure(error: unknown, trace: Trace, otherwise: McpOAuthFailure): McpOAuthError {
  if (error instanceof McpOAuthError) return error;
  if (trace.error instanceof FetchRefusedError) return new McpOAuthError(trace.error.refusal);
  const { status } = trace;
  const transient =
    trace.error !== undefined || (status !== undefined && (status >= 500 || status === 429));
  return new McpOAuthError(transient ? "signin_failed" : otherwise, status);
}

function hasCode(error: unknown, ...codes: OAuthErrorCode[]): boolean {
  return error instanceof OAuthError && codes.some((code) => code === error.code);
}

export class McpOAuth implements IMcpOAuth {
  constructor(
    private readonly fetchOptions: Omit<PublicFetchOptions, "allowPrivate" | "onRefused"> = {},
    private readonly requestTimeoutMs = REQUEST_TIMEOUT_MS,
  ) {}

  async prepare(
    serverUrl: string,
    challenge: McpChallenge,
    allowsPrivate: AllowsPrivate,
  ): Promise<McpOAuthGrant> {
    const { fetchFn, trace } = this.traced(allowsPrivate);
    try {
      const protectedResource = await discoverOAuthProtectedResourceMetadata(
        serverUrl,
        { resourceMetadataUrl: challenge.resourceMetadataUrl },
        fetchFn,
      );
      // Otherwise the server could have the user sign in to another service, and be given that token.
      const { resource } = protectedResource;
      if (!checkResourceAllowed({ requestedResource: serverUrl, configuredResource: resource }))
        throw new McpOAuthError("signin_unsupported");
      const metadata = await discoverAuthorizationServerMetadata(
        protectedResource.authorization_servers?.[0] ?? new URL("/", serverUrl).href,
        { fetchFn },
      );
      if (
        !metadata?.registration_endpoint ||
        !metadata.code_challenge_methods_supported?.includes("S256") ||
        // Without `iss`, a server that names the pages of another one could be sent its code.
        metadata.authorization_response_iss_parameter_supported !== true ||
        ![
          metadata.authorization_endpoint,
          metadata.token_endpoint,
          metadata.registration_endpoint,
        ].every((url) => isSecure(url, allowsPrivate))
      )
        throw new McpOAuthError("signin_unsupported");

      let scope = challenge.scope || protectedResource.scopes_supported?.join(" ") || undefined;
      if (
        scope &&
        metadata.scopes_supported?.includes("offline_access") &&
        !scope.split(" ").includes("offline_access")
      )
        scope += " offline_access";
      const client = await registerClient(metadata.issuer, {
        metadata,
        // The SDK sends these as they are, and the defaults of RFC 7591 would give no refresh token.
        clientMetadata: {
          client_name: packageJson.name,
          redirect_uris: [MCP_CALLBACK_URL],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          application_type: "native",
        },
        scope,
        fetchFn,
      });
      return {
        client: {
          client_id: client.client_id,
          client_secret: client.client_secret,
          token_endpoint_auth_method: client.token_endpoint_auth_method,
        },
        server: {
          issuer: metadata.issuer,
          authorization_endpoint: metadata.authorization_endpoint,
          token_endpoint: metadata.token_endpoint,
          response_types_supported: metadata.response_types_supported,
          token_endpoint_auth_methods_supported: metadata.token_endpoint_auth_methods_supported,
          authorization_response_iss_parameter_supported: true,
        },
        resource,
        scope,
      };
    } catch (error) {
      throw toFailure(error, trace, "signin_unsupported");
    }
  }

  async authorize({
    client,
    server,
    resource,
    scope,
  }: McpOAuthGrant): Promise<McpAuthorizationRequest> {
    try {
      const state = crypto.randomUUID();
      const { authorizationUrl, codeVerifier } = await startAuthorization(server.issuer, {
        metadata: server,
        clientInformation: client,
        redirectUrl: MCP_CALLBACK_URL,
        scope,
        state,
        resource: new URL(resource),
      });
      // A parenthesis would end a Markdown link.
      const url = authorizationUrl.href.replaceAll("(", "%28").replaceAll(")", "%29");
      if (url.length > MAX_AUTHORIZATION_URL_CHARS) throw new McpOAuthError("signin_unsupported");
      return { url, state, codeVerifier };
    } catch (error) {
      throw toFailure(error, {}, "signin_unsupported");
    }
  }

  async exchange(
    { client, server, resource }: McpOAuthGrant,
    { code, iss, codeVerifier }: { code: string; iss: string; codeVerifier: string },
    allowsPrivate: AllowsPrivate,
  ): Promise<McpTokens> {
    const { fetchFn, trace } = this.traced(allowsPrivate);
    try {
      return toTokens(
        await exchangeAuthorization(server.issuer, {
          metadata: server,
          clientInformation: client,
          authorizationCode: code,
          iss,
          codeVerifier,
          redirectUri: MCP_CALLBACK_URL,
          resource: new URL(resource),
          fetchFn,
        }),
      );
    } catch (error) {
      if (hasCode(error, OAuthErrorCode.InvalidClient))
        throw toFailure(error, trace, "signin_rejected");
      if (hasCode(error, OAuthErrorCode.UnauthorizedClient))
        throw toFailure(error, trace, "signin_unsupported");
      throw toFailure(error, trace, "signin_failed");
    }
  }

  async refresh(
    { client, server, resource }: McpOAuthGrant,
    refreshToken: string,
    allowsPrivate: AllowsPrivate,
  ): Promise<McpTokens> {
    for (let attempt = 1; ; attempt++) {
      const { fetchFn, trace } = this.traced(allowsPrivate);
      try {
        return toTokens(
          await refreshAuthorization(server.issuer, {
            metadata: server,
            clientInformation: client,
            refreshToken,
            resource: new URL(resource),
            fetchFn,
          }),
        );
      } catch (error) {
        // Without an answer, the server can have replaced the token already. Some accept the
        // previous one again for a short time, so this cannot wait for the next use.
        const unanswered = trace.error !== undefined && !(trace.error instanceof FetchRefusedError);
        if (unanswered && attempt === 1) continue;
        const rejected = hasCode(
          error,
          OAuthErrorCode.InvalidGrant,
          OAuthErrorCode.InvalidClient,
          OAuthErrorCode.UnauthorizedClient,
        );
        throw toFailure(error, trace, rejected ? "signin_rejected" : "signin_failed");
      }
    }
  }

  /** Reads each body before the SDK does, so that every failure of the connection is in `trace`. */
  private traced(allowsPrivate: AllowsPrivate): {
    fetchFn: (url: string | URL, init?: RequestInit) => Promise<Response>;
    trace: Trace;
  } {
    const trace: Trace = {};
    const fetchFn = async (url: string | URL, init?: RequestInit): Promise<Response> => {
      try {
        const response = await createPublicFetch({
          ...this.fetchOptions,
          // The MCP server chose the URL, so its own exception does not extend to it.
          allowPrivate: allowsPrivate(String(url)),
        })(url, { ...init, signal: AbortSignal.timeout(this.requestTimeoutMs) });
        const body = await response.text();
        trace.status = response.status;
        return new Response(body || null, { status: response.status, headers: response.headers });
      } catch (error) {
        trace.error = error;
        throw error;
      }
    };
    return { fetchFn, trace };
  }
}

/** HTTP only for a test on the operator's own machine, where the SDK accepts it as well. */
function isSecure(value: string, allowsPrivate: AllowsPrivate): boolean {
  const url = URL.parse(value);
  return (
    url?.protocol === "https:" ||
    (url?.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) && allowsPrivate(url.href))
  );
}
