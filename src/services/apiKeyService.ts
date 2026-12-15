import { createHash, randomBytes } from "node:crypto";
import type { ApiKeyRecord, IApiKeyRepository } from "../db/repositories/apiKey";
import { ApiKeyUnreadableError } from "../errors";
import { OpenRouterClient } from "../llm/openrouter";
import { buildAuthorizationUrl, exchangeCode, getKeyInfo, OAuthError } from "../llm/openrouterAuth";
import type { ResolvedApiKey } from "../types";
import { logger } from "../utils/logger";
import type { ICryptoService } from "./cryptoService";

export type ConnectionTarget =
  | { scope: "user"; userId: string }
  | { scope: "guild"; guildId: string };
export interface ConnectionHooks {
  authorize(): Promise<boolean>;
  report(result: ConnectionOutcome): Promise<void>;
}
export type ConnectionOutcome = "connected" | "failed" | "not_saved";
export type CallbackOutcome = ConnectionOutcome | "invalid" | "already_used";
export class ConnectionSaveError extends OAuthError {}
export class StaleConnectionError extends OAuthError {}
export type ConnectionStatus =
  | { status: "disconnected"; revision: null }
  | { status: "unreadable"; revision: string }
  | { status: "connected"; revision: string; keyHash: string };
export interface IApiKeyService {
  readonly enabled: boolean;
  readonly connectionMode: "paste" | "callback";
  resolveForMention(userId: string, guildId: string): ResolvedApiKey | null;
  resolveForGuild(guildId: string): ResolvedApiKey | null;
  clientFor(resolved: ResolvedApiKey): OpenRouterClient;
  startConnection(
    actorId: string,
    target: ConnectionTarget,
    hooks: ConnectionHooks,
    revision: string | null,
  ): { url: string; requestId: string };
  hasPendingConnection(actorId: string, target: ConnectionTarget, requestId?: string): boolean;
  completeConnection(
    actorId: string,
    target: ConnectionTarget,
    code: string,
    requestId: string,
  ): Promise<"connected" | "processing">;
  completeCallback(state: string | null, code: string | null): Promise<CallbackOutcome>;
  disconnect(target: ConnectionTarget): { removed: boolean; keyHash: string | null };
  getConnection(target: ConnectionTarget): ConnectionStatus;
  removeGuild(guildId: string): void;
  removeGuildsNotIn(guildIds: readonly string[]): void;
}
interface PendingConnection {
  actorId: string;
  target: ConnectionTarget;
  verifier: string;
  requestId: string;
  revision: string | null;
  state?: string;
  expiresAt: number;
  processing: boolean;
  hooks: ConnectionHooks;
}
function owner(target: ConnectionTarget): string {
  return target.scope === "user" ? target.userId : target.guildId;
}
function targetId(target: ConnectionTarget): string {
  return `${target.scope}:${owner(target)}`;
}
function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class ApiKeyService implements IApiKeyService {
  readonly enabled: boolean;
  readonly connectionMode: "paste" | "callback";
  private readonly pending = new Map<string, PendingConnection>();
  private readonly usedStates = new Map<string, number>();
  constructor(
    private readonly repository: IApiKeyRepository,
    private readonly crypto: ICryptoService | null,
    private readonly defaultClient: OpenRouterClient,
    private readonly defaultKey: string,
    private readonly allowUnauthenticated: boolean,
    private readonly callbackUrl?: string,
    private readonly now: () => number = Date.now,
  ) {
    this.enabled = crypto !== null;
    this.connectionMode = callbackUrl ? "callback" : "paste";
  }
  private decrypt(record: ApiKeyRecord): ResolvedApiKey {
    try {
      if (!this.crypto) throw new Error("Encryption disabled");
      return {
        key: this.crypto.decrypt(
          record.encryptedKey,
          record.iv,
          record.authTag,
          `${record.scope}:${record.ownerId}`,
        ),
        source: record.scope,
      };
    } catch {
      throw new ApiKeyUnreadableError(record.scope);
    }
  }
  resolveForMention(userId: string, guildId: string): ResolvedApiKey | null {
    const record = this.enabled ? this.repository.find(userId, "user") : null;
    return record ? this.decrypt(record) : this.resolveForGuild(guildId);
  }
  resolveForGuild(guildId: string): ResolvedApiKey | null {
    const record = this.enabled ? this.repository.find(guildId, "guild") : null;
    if (record) return this.decrypt(record);
    return !this.enabled || this.allowUnauthenticated
      ? { key: this.defaultKey, source: "default" }
      : null;
  }
  clientFor(resolved: ResolvedApiKey): OpenRouterClient {
    return resolved.source === "default"
      ? this.defaultClient
      : new OpenRouterClient(resolved.key, resolved.source);
  }
  private prune(): void {
    for (const [id, pending] of this.pending)
      if (pending.expiresAt <= this.now()) this.pending.delete(id);
    for (const [state, expiresAt] of this.usedStates)
      if (expiresAt <= this.now()) this.usedStates.delete(state);
  }
  private revision(target: ConnectionTarget): string | null {
    return this.repository.find(owner(target), target.scope)?.iv ?? null;
  }
  startConnection(
    actorId: string,
    target: ConnectionTarget,
    hooks: ConnectionHooks,
    revision: string | null,
  ): { url: string; requestId: string } {
    if (!this.enabled) throw new OAuthError();
    if (this.revision(target) !== revision) throw new StaleConnectionError();
    this.prune();
    const verifier = randomBytes(32).toString("base64url");
    const requestId = randomBytes(16).toString("base64url");
    const state = this.callbackUrl ? randomBytes(32).toString("base64url") : undefined;
    this.pending.set(targetId(target), {
      actorId,
      target,
      verifier,
      requestId,
      revision,
      state,
      expiresAt: this.now() + 15 * 60_000,
      processing: false,
      hooks,
    });
    return {
      url: buildAuthorizationUrl(
        createHash("sha256").update(verifier).digest("base64url"),
        this.callbackUrl,
        state,
      ),
      requestId,
    };
  }
  hasPendingConnection(actorId: string, target: ConnectionTarget, requestId?: string): boolean {
    this.prune();
    const pending = this.pending.get(targetId(target));
    return (
      pending?.actorId === actorId &&
      (requestId === undefined || pending.requestId === requestId) &&
      !pending.processing &&
      this.revision(target) === pending.revision
    );
  }
  async completeConnection(
    actorId: string,
    target: ConnectionTarget,
    code: string,
    requestId: string,
  ): Promise<"connected" | "processing"> {
    this.prune();
    const pending = this.pending.get(targetId(target));
    if (
      !pending ||
      pending.actorId !== actorId ||
      pending.requestId !== requestId ||
      this.connectionMode !== "paste" ||
      !code.trim()
    )
      throw new OAuthError();
    if (pending.processing) return "processing";
    pending.processing = true;
    await this.complete(pending, code);
    return "connected";
  }
  private async complete(pending: PendingConnection, code: string): Promise<void> {
    const id = targetId(pending.target);
    let stage = "exchange";
    try {
      this.assertPending(pending);
      const key = await exchangeCode(code, pending.verifier);
      stage = "verify";
      await getKeyInfo(key);
      stage = "encrypt";
      if (!this.crypto) throw new OAuthError();
      const encrypted = this.crypto.encrypt(key, id);
      stage = "authorize_save";
      if (pending.target.scope === "guild" && !(await this.authorize(pending)))
        throw new OAuthError();
      stage = "validate_pending";
      this.assertPending(pending);
      stage = "save";
      this.repository.upsert({
        ownerId: owner(pending.target),
        scope: pending.target.scope,
        encryptedKey: encrypted.ciphertext,
        iv: encrypted.iv,
        authTag: encrypted.authTag,
      });
      this.pending.delete(id);
    } catch (error) {
      logger.warn("OAuth connection failed", {
        stage,
        status: error instanceof OAuthError ? error.statusCode : undefined,
        errorType:
          error instanceof OAuthError
            ? "OAuthError"
            : error instanceof Error
              ? "Error"
              : typeof error,
      });
      if (this.pending.get(id) === pending) {
        if (stage === "exchange" && !(error instanceof StaleConnectionError))
          pending.processing = false;
        else this.pending.delete(id);
      }
      if (stage !== "exchange") throw new ConnectionSaveError();
      throw error instanceof OAuthError ? error : new OAuthError();
    }
  }
  private assertPending(pending: PendingConnection): void {
    if (
      this.pending.get(targetId(pending.target)) !== pending ||
      pending.expiresAt <= this.now() ||
      this.revision(pending.target) !== pending.revision
    )
      throw new StaleConnectionError();
  }
  private authorize(pending: PendingConnection): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => reject(new OAuthError()), 5_000);
      Promise.resolve()
        .then(() => pending.hooks.authorize())
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
  }
  async completeCallback(state: string | null, code: string | null): Promise<CallbackOutcome> {
    this.prune();
    if (!state || !code || this.connectionMode !== "callback") return "invalid";
    if (this.usedStates.has(state)) return "already_used";
    const pending = [...this.pending.values()].find((item) => item.state === state);
    if (!pending) return "invalid";
    if (pending.processing) return "already_used";
    pending.processing = true;
    this.usedStates.set(state, pending.expiresAt);
    let outcome: ConnectionOutcome = "failed";
    let stage = "authorize";
    try {
      if (pending.target.scope === "guild" && !(await this.authorize(pending)))
        throw new OAuthError();
      stage = "complete";
      await this.complete(pending, code);
      outcome = "connected";
    } catch (error) {
      if (error instanceof ConnectionSaveError) outcome = "not_saved";
      if (stage !== "complete")
        logger.warn("OAuth connection failed", {
          stage,
          status: error instanceof OAuthError ? error.statusCode : undefined,
          errorType:
            error instanceof OAuthError
              ? "OAuthError"
              : error instanceof Error
                ? "Error"
                : typeof error,
        });
      if (this.pending.get(targetId(pending.target)) === pending)
        this.pending.delete(targetId(pending.target));
    }
    void Promise.resolve()
      .then(() => pending.hooks.report(outcome))
      .catch((error: unknown) =>
        logger.warn("OAuth connection failed", {
          stage: "report",
          errorType: error instanceof Error ? "Error" : typeof error,
        }),
      );
    return outcome;
  }
  disconnect(target: ConnectionTarget): { removed: boolean; keyHash: string | null } {
    this.pending.delete(targetId(target));
    const status = this.getConnection(target);
    return {
      removed: this.repository.delete(owner(target), target.scope),
      keyHash: status.status === "connected" ? status.keyHash : null,
    };
  }
  getConnection(target: ConnectionTarget): ConnectionStatus {
    const record = this.repository.find(owner(target), target.scope);
    if (!record) return { status: "disconnected", revision: null };
    try {
      return { status: "connected", revision: record.iv, keyHash: hash(this.decrypt(record).key) };
    } catch {
      return { status: "unreadable", revision: record.iv };
    }
  }
  removeGuild(guildId: string): void {
    this.disconnect({ scope: "guild", guildId });
  }
  removeGuildsNotIn(guildIds: readonly string[]): void {
    for (const [id, pending] of this.pending)
      if (pending.target.scope === "guild" && !guildIds.includes(pending.target.guildId))
        this.pending.delete(id);
    this.repository.deleteGuildsNotIn(guildIds);
  }
}
