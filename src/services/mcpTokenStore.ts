import type {
  EncryptedToken,
  IMcpServerRepository,
  McpServerRecord,
} from "../db/repositories/mcpServer";
import { type IMcpClient, type IMcpConnection, McpClientError } from "../llm/mcpClient";
import { type IMcpOAuth, McpOAuthError, type McpOAuthGrant, type McpTokens } from "../llm/mcpOAuth";
import { abortable } from "../utils/abortable";
import { errorName } from "../utils/errorName";
import { logger } from "../utils/logger";
import type { ICryptoService } from "./cryptoService";

/** An access token this close to its end is replaced before a connection. */
const REFRESH_BEFORE_MS = 5 * 60_000;
/** A server that refuses a token this new would refuse the next one as well. */
const NEW_TOKEN_MS = 60_000;

/** Encrypted as one JSON, so that the tokens are always replaced together. */
interface StoredSignIn {
  grant: McpOAuthGrant;
  /** Missing once the authorization server ended the sign-in. */
  accessToken?: string;
  refreshToken?: string;
  /** Missing when the authorization server did not say it. */
  expiresAt?: number;
  obtainedAt: number;
}
type SignedIn = StoredSignIn & { accessToken: string };
/** `refreshFailed`: the refresh before the connection failed, so the same use does not repeat it. */
type InUse = SignedIn & { refreshFailed?: true };

/** Bound to the row, so that a ciphertext moved to another row cannot be decrypted. */
function fixedTokenContext(guildId: string, serverId: string): string {
  return `mcp:${guildId}:${serverId}`;
}

/** Another context than a fixed token has: a version that knows only those would send the whole JSON. */
function signInContext(guildId: string, serverId: string): string {
  return `mcp-oauth:${guildId}:${serverId}`;
}

/** Stores the tokens of the MCP servers, opens connections with them, and renews those of a sign-in. */
export class McpTokenStore {
  private readonly refreshes = new Map<string, Promise<SignedIn>>();

  constructor(
    private readonly repository: IMcpServerRepository,
    private readonly client: IMcpClient,
    private readonly crypto: ICryptoService | null,
    private readonly oauth: IMcpOAuth,
    private readonly allowsPrivate: (guildId: string, url: string) => boolean,
    private readonly now: () => number,
    private readonly track: (work: Promise<unknown>) => void,
  ) {}

  sealFixed(guildId: string, serverId: string, token: string): EncryptedToken {
    return this.encrypt(token, fixedTokenContext(guildId, serverId));
  }

  sealSignIn(
    guildId: string,
    serverId: string,
    grant: McpOAuthGrant,
    tokens: McpTokens,
    receivedAt: number,
  ): EncryptedToken {
    return this.seal(guildId, serverId, toSignedIn(grant, tokens, receivedAt));
  }

  /** Whether the registrant has to sign in again. False for a token that cannot be read. */
  isSignedOut(server: McpServerRecord): boolean {
    if (server.signInId === null) return false;
    try {
      return this.read(server).accessToken === undefined;
    } catch {
      return false;
    }
  }

  /** Rejects with `McpClientError`. */
  async open(server: McpServerRecord, signal?: AbortSignal): Promise<IMcpConnection> {
    const connect = (token?: string): Promise<IMcpConnection> =>
      this.client.open(
        {
          url: server.url,
          allowPrivate: this.allowsPrivate(server.guildId, server.url),
          ...(token !== undefined && { token }),
        },
        signal,
      );
    if (!server.token) return connect();
    if (server.signInId === null)
      return connect(this.decrypt(server.token, fixedTokenContext(server.guildId, server.id)));

    let used: InUse = await this.current(server, signal);
    let connection: IMcpConnection;
    try {
      connection = await connect(used.accessToken);
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
      used = await this.renew(server, used, signal);
      connection = await connect(used.accessToken);
    }
    return {
      tools: connection.tools,
      close: () => connection.close(),
      callTool: async (definition, args, options) => {
        try {
          return await connection.callTool(definition, args, options);
        } catch (error) {
          // The call is not repeated. The next connection has the new token.
          if (isUnauthorized(error)) await this.renew(server, used, options.signal);
          throw error;
        }
      },
    };
  }

  private async current(server: McpServerRecord, signal?: AbortSignal): Promise<InUse> {
    const stored = requireSignedIn(this.read(server));
    const left = this.timeLeft(stored);
    if (left >= REFRESH_BEFORE_MS || (left > 0 && stored.refreshToken === undefined)) return stored;
    try {
      return await this.refresh(server, stored.accessToken, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      // Read again: the sign-in can have ended, or been replaced by one to another account.
      const latest = this.reread(server.id);
      if (this.timeLeft(latest) <= 0) throw error;
      return { ...latest, refreshFailed: true };
    }
  }

  private timeLeft({ expiresAt }: SignedIn): number {
    return (expiresAt ?? Number.POSITIVE_INFINITY) - this.now();
  }

  /** After the MCP server refused `used`. */
  private async renew(
    server: McpServerRecord,
    used: InUse,
    signal?: AbortSignal,
  ): Promise<SignedIn> {
    if (used.refreshFailed || this.now() - used.obtainedAt < NEW_TOKEN_MS)
      throw new McpClientError("unauthorized", 401);
    return this.refresh(server, used.accessToken, signal);
  }

  /**
   * One refresh at a time for each sign-in, because the refresh token is valid only once. It goes
   * on when `signal` aborts: the server can have replaced the token already.
   */
  private async refresh(
    server: McpServerRecord,
    usedToken: string,
    signal: AbortSignal | undefined,
  ): Promise<SignedIn> {
    const key = `${server.id}:${server.signInId}`;
    let running = this.refreshes.get(key);
    if (!running) {
      running = this.runRefresh(server, usedToken).finally(() => this.refreshes.delete(key));
      this.refreshes.set(key, running);
      this.track(running);
    }
    try {
      return await abortable(running, signal);
    } catch (error) {
      throw signal?.aborted ? new McpClientError("cancelled") : error;
    }
  }

  private async runRefresh(
    { id: serverId, signInId }: McpServerRecord,
    usedToken: string,
  ): Promise<SignedIn> {
    const server = this.repository.find(serverId);
    if (!server?.token) throw new McpClientError("failed");
    const stored = requireSignedIn(this.read(server));
    // Another reply or a new sign-in replaced it in the meantime.
    if (server.signInId !== signInId || stored.accessToken !== usedToken) return stored;
    const { grant, refreshToken } = stored;
    if (refreshToken === undefined) return this.signOut(server, server.token, grant);
    let tokens: McpTokens;
    try {
      tokens = await this.oauth.refresh(grant, refreshToken, (url) =>
        this.allowsPrivate(server.guildId, url),
      );
    } catch (error) {
      const failure = error instanceof McpOAuthError ? error.failure : "signin_failed";
      logger.warn("Refreshing the token of an MCP server failed", {
        serverId,
        failure,
        status: error instanceof McpOAuthError ? error.status : undefined,
      });
      if (failure === "signin_rejected") return this.signOut(server, server.token, grant);
      throw new McpClientError(
        failure === "signin_failed" || failure === "signin_unsupported" ? "failed" : failure,
      );
    }
    const next = toSignedIn(grant, { refreshToken, ...tokens }, this.now());
    return this.replace(server, server.token, next) ? next : this.reread(serverId);
  }

  /** Keeps the ciphertext, without which an earlier version would connect without a token. */
  private signOut(server: McpServerRecord, token: EncryptedToken, grant: McpOAuthGrant): SignedIn {
    this.replace(server, token, { grant, obtainedAt: this.now() });
    // Rejects with `signin_required`, unless a new sign-in was saved first.
    return this.reread(server.id);
  }

  /** False when the server was removed or signed in to again since `token` was read. */
  private replace(server: McpServerRecord, token: EncryptedToken, next: StoredSignIn): boolean {
    try {
      return this.repository.replaceToken(
        server.id,
        token.iv,
        this.seal(server.guildId, server.id, next),
      );
    } catch (error) {
      logger.warn("Saving the token of an MCP server failed", {
        serverId: server.id,
        errorType: errorName(error),
      });
      throw error;
    }
  }

  private reread(serverId: string): SignedIn {
    const server = this.repository.find(serverId);
    if (!server) throw new McpClientError("failed");
    return requireSignedIn(this.read(server));
  }

  private seal(guildId: string, serverId: string, signIn: StoredSignIn): EncryptedToken {
    return this.encrypt(JSON.stringify(signIn), signInContext(guildId, serverId));
  }

  private read({ guildId, id, token }: McpServerRecord): StoredSignIn {
    if (!token) throw new McpClientError("token_unreadable");
    return JSON.parse(this.decrypt(token, signInContext(guildId, id))) as StoredSignIn;
  }

  private encrypt(text: string, context: string): EncryptedToken {
    if (!this.crypto) throw new Error("ENCRYPTION_KEY is required to store a token");
    return this.crypto.encrypt(text, context);
  }

  private decrypt({ ciphertext, iv, authTag }: EncryptedToken, context: string): string {
    if (!this.crypto) throw new McpClientError("token_unreadable");
    try {
      return this.crypto.decrypt(ciphertext, iv, authTag, context);
    } catch {
      throw new McpClientError("token_unreadable");
    }
  }
}

function toSignedIn(grant: McpOAuthGrant, tokens: McpTokens, obtainedAt: number): SignedIn {
  return {
    grant,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    ...(tokens.expiresInSeconds !== undefined && {
      expiresAt: obtainedAt + tokens.expiresInSeconds * 1000,
    }),
    obtainedAt,
  };
}

function requireSignedIn(stored: StoredSignIn): SignedIn {
  const { accessToken } = stored;
  if (accessToken === undefined) throw new McpClientError("signin_required");
  return { ...stored, accessToken };
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof McpClientError && error.failure === "unauthorized";
}
