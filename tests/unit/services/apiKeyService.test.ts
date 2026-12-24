import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { ApiKeyRepository } from "../../../src/db/repositories/apiKey";
import { applyMigrations } from "../../../src/db/schema";
import { ApiKeyUnreadableError } from "../../../src/errors";
import { OpenRouterClient } from "../../../src/llm/openrouter";
import { OAuthError } from "../../../src/llm/openrouterAuth";
import {
  ApiKeyService,
  type ConnectionHooks,
  type ConnectionOutcome,
  ConnectionSaveError,
  type ConnectionTarget,
  StaleConnectionError,
} from "../../../src/services/apiKeyService";
import { CryptoService } from "../../../src/services/cryptoService";
import { logger } from "../../../src/utils/logger";

const hooks = (): {
  authorize: ReturnType<typeof mock<() => Promise<boolean>>>;
  report: ReturnType<typeof mock<(result: ConnectionOutcome) => Promise<void>>>;
} => ({ authorize: mock(async () => true), report: mock(async () => {}) });
describe("ApiKeyService", () => {
  let db: Database;
  let repo: ApiKeyRepository;
  let service: ApiKeyService;
  let now: number;
  const crypto = new CryptoService("12".repeat(32));
  const shared = new OpenRouterClient("default-fixture");
  const originalFetch = globalThis.fetch;
  const user: ConnectionTarget = { scope: "user", userId: "u" };
  const guild: ConnectionTarget = { scope: "guild", guildId: "g" };
  function save(ownerId: string, scope: "user" | "guild", value: string): string {
    const encrypted = crypto.encrypt(value, `${scope}:${ownerId}`);
    repo.upsert({
      ownerId,
      scope,
      encryptedKey: encrypted.ciphertext,
      iv: encrypted.iv,
      authTag: encrypted.authTag,
    });
    return encrypted.iv;
  }
  function mockExchange(): ReturnType<typeof mock> {
    const fetch = mock(
      async (input: string | URL | Request) =>
        new Response(
          JSON.stringify(
            String(input).endsWith("/auth/keys")
              ? { key: "connected-fixture" }
              : { data: { limit_remaining: null } },
          ),
        ),
    );
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    return fetch;
  }
  beforeEach(() => {
    db = new Database(":memory:");
    applyMigrations(db);
    repo = new ApiKeyRepository(db);
    now = 1_000_000;
    service = new ApiKeyService(
      repo,
      crypto,
      shared,
      "default-fixture",
      true,
      undefined,
      () => now,
    );
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  test("mention selects user, guild and default while guild resolution never selects user", () => {
    expect(service.resolveForMention("u", "g")).toEqual({
      key: "default-fixture",
      source: "default",
    });
    save("g", "guild", "guild-fixture");
    expect(service.resolveForMention("u", "g")?.source).toBe("guild");
    save("u", "user", "user-fixture");
    expect(service.resolveForMention("u", "g")).toEqual({ key: "user-fixture", source: "user" });
    expect(service.resolveForGuild("g")).toEqual({ key: "guild-fixture", source: "guild" });
    service.disconnect(guild);
    expect(service.resolveForGuild("g")?.source).toBe("default");
    expect(service.clientFor({ key: "default-fixture", source: "default" })).toBe(shared);
    expect(service.clientFor({ key: "user-fixture", source: "user" })).not.toBe(
      service.clientFor({ key: "user-fixture", source: "user" }),
    );
  });
  test("missing connection returns null and disabled feature uses default", () => {
    expect(
      new ApiKeyService(repo, crypto, shared, "default-fixture", false).resolveForGuild("g"),
    ).toBeNull();
    expect(
      new ApiKeyService(repo, null, shared, "default-fixture", true).resolveForMention("u", "g")
        ?.source,
    ).toBe("default");
  });
  test("the disabled feature starts no connection, whose key could not be stored", () => {
    const disabled = new ApiKeyService(repo, null, shared, "default-fixture", true);
    expect(() => disabled.startConnection("u", user, hooks(), null)).toThrow(OAuthError);
    expect(disabled.hasPendingConnection("u", user)).toBe(false);
  });
  test("disconnect names the removed key by its SHA-256, as the link to OpenRouter's key page needs", () => {
    save("u", "user", "user-fixture");
    expect(service.disconnect(user)).toEqual({
      removed: true,
      keyHash: "bac55fa0e58238ee32995c530a1a8db817230b80a9015358e160f2df06992930",
    });
    expect(service.disconnect(user)).toEqual({ removed: false, keyHash: null });
  });
  test("unreadable user and guild rows never fall back; disconnect still removes the row", () => {
    save("g", "guild", "guild-fixture");
    const revision = save("u", "user", "user-fixture");
    db.run("UPDATE api_keys SET auth_tag = 'invalid' WHERE scope = 'user'");
    expect(() => service.resolveForMention("u", "g")).toThrow(ApiKeyUnreadableError);
    expect(service.getConnection(user)).toEqual({ status: "unreadable", revision });
    expect(service.disconnect(user)).toEqual({ removed: true, keyHash: null });
    db.run("UPDATE api_keys SET auth_tag = 'invalid' WHERE scope = 'guild'");
    expect(() => service.resolveForGuild("g")).toThrow(ApiKeyUnreadableError);
  });
  test("headless PKCE verifies and saves an exchanged key, without Authorization on exchange", async () => {
    const fetch = mockExchange();
    const { url: authorization, requestId } = service.startConnection("u", user, hooks(), null);
    const url = new URL(authorization);
    expect(url.searchParams.has("callback_url")).toBe(false);
    expect(url.searchParams.has("state")).toBe(false);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    await service.completeConnection("u", user, "code-fixture", requestId);
    const request = fetch.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(request.body)) as { code_verifier: string };
    expect(body.code_verifier).toMatch(/^[\w-]{43,128}$/);
    expect(createHash("sha256").update(body.code_verifier).digest("base64url")).toBe(
      url.searchParams.get("code_challenge") ?? "",
    );
    expect((request.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(service.resolveForMention("u", "g")?.key).toBe("connected-fixture");
    expect(service.hasPendingConnection("u", user)).toBe(false);
    expect(repo.find("u", "user")?.encryptedKey).not.toContain("connected-fixture");
  });
  test("pending expires with injected time and rejects another actor", async () => {
    const fetch = mockExchange();
    const { requestId } = service.startConnection("u", user, hooks(), null);
    await expect(
      service.completeConnection("other", user, "code-fixture", requestId),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    now += 15 * 60_000;
    expect(service.hasPendingConnection("u", user)).toBe(false);
    await expect(
      service.completeConnection("u", user, "code-fixture", requestId),
    ).rejects.toThrow();
  });
  test("a code pasted fourteen minutes after the start still connects", async () => {
    mockExchange();
    const { requestId } = service.startConnection("u", user, hooks(), null);
    now += 14 * 60_000;
    expect(service.hasPendingConnection("u", user, requestId)).toBe(true);
    await expect(service.completeConnection("u", user, "code-fixture", requestId)).resolves.toBe(
      "connected",
    );
  });
  test("concurrent paste submissions exchange once and report processing for the second", async () => {
    const exchange = Promise.withResolvers<Response>();
    const fetch = mockExchange();
    fetch.mockImplementationOnce(() => exchange.promise);
    const { requestId } = service.startConnection("u", user, hooks(), null);
    const first = service.completeConnection("u", user, "code-fixture", requestId);
    try {
      await expect(service.completeConnection("u", user, "code-fixture", requestId)).resolves.toBe(
        "processing",
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(repo.find("u", "user")).toBeNull();
    } finally {
      exchange.resolve(Response.json({ key: "connected-fixture" }));
      await first;
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(service.getConnection(user).status).toBe("connected");
  });
  test("does not save when the pending connection expires during exchange", async () => {
    const exchange = Promise.withResolvers<Response>();
    const fetch = mockExchange();
    fetch.mockImplementationOnce(() => exchange.promise);
    const { requestId } = service.startConnection("u", user, hooks(), null);
    const completion = service.completeConnection("u", user, "code-fixture", requestId);
    now += 15 * 60_000;
    exchange.resolve(Response.json({ key: "connected-fixture" }));
    await expect(completion).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(repo.find("u", "user")).toBeNull();
  });
  test("a failed exchange allows a corrected code on the same request", async () => {
    const { requestId } = service.startConnection("u", user, hooks(), null);
    const failed = mock(async () => new Response("", { status: 403 }));
    globalThis.fetch = failed as unknown as typeof globalThis.fetch;
    await expect(
      service.completeConnection("u", user, "typo-fixture", requestId),
    ).rejects.toThrow();
    expect(service.hasPendingConnection("u", user, requestId)).toBe(true);
    mockExchange();
    await service.completeConnection("u", user, "corrected-fixture", requestId);
    expect(service.hasPendingConnection("u", user, requestId)).toBe(false);
    expect(service.resolveForMention("u", "g")?.key).toBe("connected-fixture");
  });
  test("key verification failure consumes the request and keeps the previous connection", async () => {
    const revision = save("u", "user", "old-key");
    const { requestId } = service.startConnection("u", user, hooks(), revision);
    const fetch = mock(async (input: unknown) =>
      String(input).endsWith("/auth/keys")
        ? Response.json({ key: "new-key" })
        : new Response("", { status: 403 }),
    );
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    await expect(service.completeConnection("u", user, "code", requestId)).rejects.toBeInstanceOf(
      ConnectionSaveError,
    );
    expect(service.hasPendingConnection("u", user, requestId)).toBe(false);
    expect(service.getConnection(user).revision).toBe(revision);
    expect(service.resolveForMention("u", "g")?.key).toBe("old-key");
    // Refused, not "processing", which would leave the user waiting for a result that never comes.
    await expect(service.completeConnection("u", user, "code", requestId)).rejects.toBeInstanceOf(
      OAuthError,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  test("a new paste flow for the same actor cannot be completed through an earlier modal", async () => {
    const fetch = mockExchange();
    const old = service.startConnection("u", user, hooks(), null);
    const next = service.startConnection("u", user, hooks(), null);
    await expect(service.completeConnection("u", user, "code", old.requestId)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(service.hasPendingConnection("u", user, old.requestId)).toBe(false);
    expect(service.hasPendingConnection("u", user, next.requestId)).toBe(true);
  });
  test("a connection saved after the page was shown refuses a new and a started connection", () => {
    const { requestId } = service.startConnection("u", user, hooks(), null);
    expect(service.hasPendingConnection("u", user, requestId)).toBe(true);
    const revision = save("u", "user", "other-connection");
    expect(service.hasPendingConnection("u", user, requestId)).toBe(false);
    expect(() => service.startConnection("u", user, hooks(), null)).toThrow(StaleConnectionError);
    expect(() => service.startConnection("u", user, hooks(), revision)).not.toThrow();
  });
  test("reconciling the guilds deletes the keys and requests of the guilds left only", () => {
    // Without a key, so that only the removal of the request can end it.
    const left: ConnectionTarget = { scope: "guild", guildId: "left-without-key" };
    const [revision] = ["g", "left"].map((id) => save(id, "guild", "key"));
    save("left", "user", "user-key");
    service.startConnection("admin", guild, hooks(), revision ?? null);
    service.startConnection("admin", left, hooks(), null);
    service.removeGuildsNotIn(["g"]);
    expect(repo.find("left", "guild")).toBeNull();
    expect(repo.find("g", "guild")).not.toBeNull();
    expect(repo.find("left", "user")).not.toBeNull();
    expect(service.hasPendingConnection("admin", guild)).toBe(true);
    expect(service.hasPendingConnection("admin", left)).toBe(false);
  });
  test("reconciling the guilds keeps the connection that a user is making", () => {
    const { requestId } = service.startConnection("u", user, hooks(), null);
    service.removeGuildsNotIn(["g"]);
    expect(service.hasPendingConnection("u", user, requestId)).toBe(true);
  });
  test("a callback that fails after its request was replaced leaves the new request usable", async () => {
    mockExchange();
    const callback = new ApiKeyService(
      repo,
      crypto,
      shared,
      "default-fixture",
      true,
      "https://example.com/auth/callback",
      () => now,
    );
    const begin = (actorId: string, connectionHooks: ConnectionHooks): string | null =>
      new URL(callback.startConnection(actorId, guild, connectionHooks, null).url).searchParams.get(
        "state",
      );
    const authorization = Promise.withResolvers<boolean>();
    const first = callback.completeCallback(
      begin("actor-a", { ...hooks(), authorize: () => authorization.promise }),
      "code",
    );
    const next = begin("actor-b", hooks());
    authorization.resolve(true);
    expect(await first).toBe("failed");
    expect(callback.getConnection(guild).status).toBe("disconnected");
    expect(await callback.completeCallback(next, "code")).toBe("connected");
  });
  test("callback mode refuses a pasted code and gives up on authorization after five seconds", async () => {
    const fetch = mockExchange();
    const callback = new ApiKeyService(
      repo,
      crypto,
      shared,
      "default-fixture",
      true,
      "https://example.com/auth/callback",
      () => now,
    );
    const waiting = { ...hooks(), authorize: mock(() => new Promise<boolean>(() => {})) };
    const { requestId } = callback.startConnection("u", user, hooks(), null);
    await expect(callback.completeConnection("u", user, "code", requestId)).rejects.toThrow();
    const { url } = callback.startConnection("admin", guild, waiting, null);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    jest.useFakeTimers();
    try {
      let outcome: string | undefined;
      void callback
        .completeCallback(new URL(url).searchParams.get("state"), "code")
        .then((result) => {
          outcome = result;
        });
      const settle = async (): Promise<void> => {
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      };
      jest.advanceTimersByTime(4_999);
      await settle();
      expect(outcome).toBeUndefined();
      jest.advanceTimersByTime(1);
      await settle();
      expect(outcome).toBe("failed");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      warn.mockRestore();
    }
  });
  test("a new connection saved elsewhere during exchange is preserved", async () => {
    const verification = Promise.withResolvers<Response>();
    const fetch = mockExchange();
    fetch.mockImplementationOnce(async () => Response.json({ key: "exchanged-key" }));
    fetch.mockImplementationOnce(() => verification.promise);
    const { requestId } = service.startConnection("u", user, hooks(), null);
    const completion = service.completeConnection("u", user, "code", requestId);
    save("u", "user", "other-connection");
    verification.resolve(Response.json({ data: { limit_remaining: null } }));
    await expect(completion).rejects.toBeInstanceOf(ConnectionSaveError);
    expect(service.resolveForMention("u", "g")?.key).toBe("other-connection");
  });
  test("paste rechecks guild authorization after exchanging the code", async () => {
    const fetch = mockExchange();
    const denied = { ...hooks(), authorize: mock(async () => false) };
    const { requestId } = service.startConnection("admin", guild, denied, null);
    await expect(
      service.completeConnection("admin", guild, "code", requestId),
    ).rejects.toBeInstanceOf(ConnectionSaveError);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(denied.authorize).toHaveBeenCalledTimes(1);
    expect(repo.find("g", "guild")).toBeNull();
  });
  test.each(["encrypt", "save"])("logs only safe failure metadata at %s", async (stage) => {
    mockExchange();
    const { requestId } = service.startConnection("u", user, hooks(), null);
    const failure = Object.assign(new Error("secret-key code state verifier"), {
      name: "secret-name",
    });
    const broken =
      stage === "encrypt"
        ? spyOn(crypto, "encrypt").mockImplementation(() => {
            throw failure;
          })
        : spyOn(repo, "upsert").mockImplementation(() => {
            throw failure;
          });
    const logs = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await expect(
        service.completeConnection("u", user, "secret-code", requestId),
      ).rejects.toThrow();
      expect(logs.mock.calls).toEqual([
        ["OAuth connection failed", { stage, status: undefined, errorType: "Error" }],
      ]);
      expect(JSON.stringify(logs.mock.calls)).not.toContain("secret");
      expect(repo.find("u", "user")).toBeNull();
    } finally {
      logs.mockRestore();
      broken.mockRestore();
    }
  });
  test.each(["disconnect", "replace", "removeGuild", "reconcile"])(
    "does not save when %s occurs during exchange",
    async (change) => {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetch = mock(async (input: string | URL | Request) => {
        if (String(input).endsWith("/auth/keys")) {
          await wait;
          return Response.json({ key: "connected-fixture" });
        }
        return Response.json({ data: { limit_remaining: null } });
      });
      globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
      const { requestId } = service.startConnection("actor-a", guild, hooks(), null);
      const completion = service.completeConnection("actor-a", guild, "code-fixture", requestId);
      if (change === "disconnect") service.disconnect(guild);
      if (change === "replace") service.startConnection("actor-b", guild, hooks(), null);
      if (change === "removeGuild") service.removeGuild("g");
      if (change === "reconcile") service.removeGuildsNotIn([]);
      release();
      await expect(completion).rejects.toThrow();
      expect(repo.find("g", "guild")).toBeNull();
      expect(service.hasPendingConnection("actor-b", guild)).toBe(change === "replace");
    },
  );
  test("invalid connected key is kept and never invokes the shared default client", async () => {
    save("u", "user", "invalid-fixture");
    const fetch = mock(async (_input: unknown, init?: RequestInit) => {
      expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe(
        "Bearer invalid-fixture",
      );
      return Response.json({ error: { message: "invalid" } }, { status: 401 });
    });
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    const payer = service.resolveForMention("u", "g");
    if (!payer) throw new Error("fixture missing");
    await expect(
      service.clientFor(payer).chat({ model: "fixture", messages: [] }),
    ).rejects.toMatchObject({
      statusCode: 401,
      userMessage: expect.stringContaining("/account"),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(repo.find("u", "user")).not.toBeNull();
  });
});
