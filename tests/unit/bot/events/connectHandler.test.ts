import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  InteractionContextType,
  MessageFlags,
  type ModalSubmitInteraction,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import { accountCommand } from "../../../../src/bot/commands/account";
import { createConnectHandler, openAccountPanel } from "../../../../src/bot/events/connectHandler";
import { OAuthError } from "../../../../src/llm/openrouterAuth";
import { type ConnectionHooks, ConnectionSaveError } from "../../../../src/services/apiKeyService";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function harness(
  customId: string,
  {
    manage = true,
    role,
    modal = false,
    dm = false,
  }: {
    manage?: boolean;
    role?: string;
    modal?: boolean;
    dm?: boolean;
  } = {},
) {
  const keys = createMockApiKeyService();
  const settings = createMockSettingsService();
  settings.getGuildSettings = mock(async () =>
    createMockGuildSettings({ adminRoleId: role ?? null }),
  );
  const reply = mock(async (_data: unknown) => {});
  const editReply = mock(async (_data: unknown) => {});
  const showModal = mock(async (_data: unknown) => {});
  const member = {
    permissions: new PermissionsBitField(manage ? PermissionFlagsBits.ManageGuild : 0n),
    roles: { cache: new Map(role ? [[role, {}]] : []) },
  };
  const fetchMember = mock(async () => member);
  const deferReply = mock(async (_data: unknown) => {
    interaction.deferred = true;
  });
  const interaction = {
    customId,
    guildId: dm ? null : "guild",
    user: { id: "actor" },
    member: { roles: role ? [role] : [] },
    memberPermissions: member.permissions,
    client: { guilds: { fetch: mock(async () => ({ members: { fetch: fetchMember } })) } },
    deferred: false,
    replied: false,
    fields: { getTextInputValue: () => "code" },
    isButton: () => !modal,
    isModalSubmit: () => modal,
    deferReply,
    reply,
    editReply,
    showModal,
  };
  const run = (): Promise<void> =>
    createConnectHandler(
      keys,
      settings,
    )(interaction as unknown as ButtonInteraction | ModalSubmitInteraction);
  return {
    keys,
    settings,
    member,
    interaction,
    run,
    reply,
    editReply,
    deferReply,
    showModal,
    fetchMember,
  };
}

function output(call: ReturnType<typeof mock>): string {
  return JSON.stringify(call.mock.calls[0]?.[0]);
}

function connected(keys: ReturnType<typeof createMockApiKeyService>): void {
  keys.getConnection = mock(() => ({
    status: "connected" as const,
    revision: "iv",
    keyHash: "hash",
  }));
  keys.resolveForGuild = mock(() => ({ key: "guild-key", source: "guild" as const }));
  keys.resolveForMention = mock(() => ({ key: "user-key", source: "user" as const }));
}

function fetchBalance() {
  const fetch = mock(async (_input: unknown, _options: RequestInit) =>
    Response.json({ data: { limit_remaining: 4.2, limit: 5 } }),
  );
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}

describe("/account", () => {
  test("uses server and bot DM contexts and opens privately with only a connect button when disconnected", async () => {
    expect(accountCommand.toJSON().contexts).toEqual([
      InteractionContextType.Guild,
      InteractionContextType.BotDM,
    ]);
    const h = harness("", { dm: true });
    await openAccountPanel(h.interaction as unknown as ChatInputCommandInteraction, h.keys);
    expect(output(h.reply)).toContain("connect:start:user:none");
    expect(output(h.reply)).toContain("未接続");
    expect(output(h.reply)).not.toContain("残額");
    expect(output(h.reply)).not.toContain("認可");
    expect(h.reply.mock.calls[0]?.[0]).toMatchObject({
      flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    });
  });

  test("renders the user's balance, named links, and revision-bound buttons", async () => {
    const h = harness("", { dm: true });
    connected(h.keys);
    const fetch = fetchBalance();
    await openAccountPanel(h.interaction as unknown as ChatInputCommandInteraction, h.keys);
    expect(h.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    const text = output(h.editReply);
    expect(text).toContain("$4.20（上限 $5.00）");
    expect(text).toContain("https://openrouter.ai/keys/hash");
    expect(text).toContain("connect:remove:user:iv");
    expect(text).toContain("connect:start:user:iv");
    expect(text).toContain("通知付きの返信");
    expect(fetch.mock.calls[0][1].headers).toMatchObject({ Authorization: "Bearer user-key" });
  });

  test("disabled or unreadable connections expose only the applicable actions", async () => {
    const h = harness("");
    await openAccountPanel(h.interaction as unknown as ChatInputCommandInteraction);
    expect(output(h.reply)).toContain("この Bot では使えません");
    expect(output(h.reply)).not.toContain("connect:");
    const unreadable = harness("");
    unreadable.keys.getConnection = mock(() => ({
      status: "unreadable" as const,
      revision: "broken",
    }));
    await openAccountPanel(
      unreadable.interaction as unknown as ChatInputCommandInteraction,
      unreadable.keys,
    );
    expect(output(unreadable.reply)).toContain("connect:remove:user:broken");
    expect(output(unreadable.reply)).toContain("取得できません");
    expect(output(unreadable.reply)).not.toContain("api_key_hash");
  });
});

describe("OpenRouter connection controls", () => {
  test("the private directions link to OAuth and bind paste controls to the originating request", async () => {
    const h = harness("connect:start:guild:none", { manage: false, role: "admin" });
    await h.run();
    expect(h.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(output(h.editReply)).toContain("https://openrouter.ai/auth");
    expect(output(h.editReply)).toContain("connect:enter:guild:request");
    expect(output(h.editReply)).toContain("リンクを他人に渡さない");
    expect(h.keys.startConnection).toHaveBeenCalledWith(
      "actor",
      { scope: "guild", guildId: "guild" },
      expect.anything(),
      null,
    );
    const hooks = (h.keys.startConnection as ReturnType<typeof mock>).mock
      .calls[0][2] as ConnectionHooks;
    expect(await hooks.authorize()).toBe(true);
    expect(h.fetchMember).toHaveBeenCalledWith({ user: "actor", force: true, cache: false });
  });

  test.each(["start", "remove"] as const)(
    "stale %s neither opens OAuth nor deletes the new key",
    async (action) => {
      const h = harness(`connect:${action}:guild:old`);
      connected(h.keys);
      await h.run();
      expect(output(h.reply)).toContain("パネルの表示後に接続が変わりました");
      expect(h.keys.startConnection).not.toHaveBeenCalled();
      expect(h.keys.disconnect).not.toHaveBeenCalled();
    },
  );

  test("disconnect with a matching revision updates storage and sends a private notice", async () => {
    const h = harness("connect:remove:guild:iv");
    connected(h.keys);
    h.keys.disconnect = mock(() => ({ removed: true, keyHash: "hash" }));
    await h.run();
    expect(h.keys.disconnect).toHaveBeenCalledWith({ scope: "guild", guildId: "guild" });
    expect(output(h.reply)).toContain("https://openrouter.ai/keys/hash");
    expect(h.reply.mock.calls[0]?.[0]).toMatchObject({
      flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    });
  });

  test.each(["start", "remove", "balance", "enter", "code"] as const)(
    "a non-admin cannot use the guild %s control",
    async (action) => {
      const h = harness(`connect:${action}:guild:none`, {
        modal: action === "code",
        manage: false,
      });
      await h.run();
      expect(output(h.reply)).toContain("「サーバーの管理」権限か管理ロール");
      expect(h.keys.startConnection).not.toHaveBeenCalled();
      expect(h.keys.completeConnection).not.toHaveBeenCalled();
      expect(h.keys.disconnect).not.toHaveBeenCalled();
      expect(h.keys.resolveForGuild).not.toHaveBeenCalled();
      expect(h.showModal).not.toHaveBeenCalled();
    },
  );

  test("paste opens a request-bound modal and submits the code with its request ID", async () => {
    const button = harness("connect:enter:user:request", { dm: true });
    button.keys.hasPendingConnection = mock(() => true);
    await button.run();
    expect(output(button.showModal)).toContain("connect:code:user:request");
    expect(button.keys.hasPendingConnection).toHaveBeenCalledWith(
      "actor",
      { scope: "user", userId: "actor" },
      "request",
    );
    const modal = harness("connect:code:user:request", { modal: true, dm: true });
    await modal.run();
    expect(modal.keys.completeConnection).toHaveBeenCalledWith(
      "actor",
      { scope: "user", userId: "actor" },
      "code",
      "request",
    );
    expect(output(modal.editReply)).toContain("接続済み");
    expect(output(modal.editReply)).not.toContain("接続し直す前のキー");
  });

  test("paste success shows the old key guidance when replacing a connection", async () => {
    const h = harness("connect:code:user:request", { modal: true });
    connected(h.keys);
    await h.run();
    expect(output(h.editReply)).toContain("接続し直す前のキー");
  });

  test.each([false, true])(
    "callback success uses old key guidance only when replacing = %s",
    async (replacing) => {
      const h = harness(`connect:start:user:${replacing ? "iv" : "none"}`);
      if (replacing) connected(h.keys);
      await h.run();
      const hooks = (h.keys.startConnection as ReturnType<typeof mock>).mock
        .calls[0][2] as ConnectionHooks;
      h.editReply.mockClear();
      await hooks.report("connected");
      expect(output(h.editReply)).toContain("接続済み");
      expect(output(h.editReply).includes("接続し直す前のキー")).toBe(replacing);
    },
  );

  test.each([false, true])(
    "paste gives suitable guidance when code was consumed = %s",
    async (consumed) => {
      const h = harness("connect:code:user:request", { modal: true });
      h.keys.hasPendingConnection = mock(() => !consumed);
      h.keys.completeConnection = mock(async () => {
        throw consumed ? new ConnectionSaveError() : new OAuthError(403);
      });
      await h.run();
      const text = output(h.editReply);
      expect(text).toContain("/account");
      expect(text).toContain("### OpenRouter 接続エラー");
      expect(text).not.toContain("## ⚠️ OpenRouter 接続エラー");
      if (consumed) {
        expect(text).toContain("Bot は新しい接続を保存しませんでした");
        expect(text).toContain("使ったコードは再利用できません");
        expect(text).toContain("https://openrouter.ai/keys");
        expect(text).not.toContain("入力し直す");
      } else expect(text).toContain("入力し直す");
    },
  );

  test.each([true, false])(
    "guild balance is disclosed only after fresh authorization = %s",
    async (authorized) => {
      const h = harness("connect:balance:guild", { manage: false, role: "admin" });
      connected(h.keys);
      const fetch = fetchBalance();
      if (!authorized) {
        const response = Promise.withResolvers<Response>();
        const started = Promise.withResolvers<void>();
        fetch.mockImplementationOnce(() => {
          started.resolve();
          return response.promise;
        });
        const run = h.run();
        await started.promise;
        h.member.roles.cache.clear();
        response.resolve(Response.json({ data: { limit_remaining: 4.2, limit: 5 } }));
        await run;
      } else await h.run();
      expect(h.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      const text = output(h.editReply);
      if (authorized) expect(text).toContain("$4.20（上限 $5.00）");
      else {
        expect(text).not.toContain("$4.20");
        expect(text).toContain("「サーバーの管理」権限か管理ロール");
      }
    },
  );

  test("balance never looks up the bot's key after the server disconnects", async () => {
    const h = harness("connect:balance:guild");
    const fetch = fetchBalance();
    await h.run();
    expect(fetch).not.toHaveBeenCalled();
    expect(output(h.editReply)).toContain("サーバーの接続はありません");
  });
});
