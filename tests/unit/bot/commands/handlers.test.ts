import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  ComponentType,
  type ContainerBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import { configCommand } from "../../../../src/bot/commands/config";
import { createCommandHandlers, handleAutocomplete } from "../../../../src/bot/commands/handlers";
import { modelCommand } from "../../../../src/bot/commands/model";
import { GuildSettingsRepository } from "../../../../src/db/repositories/guildSettings";
import { applyMigrations } from "../../../../src/db/schema";
import { ApiKeyUnreadableError } from "../../../../src/errors";
import { ModelService } from "../../../../src/services/modelService";
import { SettingsService } from "../../../../src/services/settingsService";
import type { OpenRouterModel } from "../../../../src/types";
import { logger } from "../../../../src/utils/logger";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockLLMClient,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function command(model: string | null = null, roleId?: string, manager = true) {
  const reply = mock(async (_data: unknown) => {});
  const deferReply = mock(async (_data?: unknown) => {});
  const editReply = mock(async (_data: unknown) => {});
  const followUp = mock(async (_data: unknown) => {});
  const deleteReply = mock(async () => {});
  const member = {
    permissions: new PermissionsBitField(manager ? PermissionFlagsBits.ManageGuild : 0n),
    roles: { cache: new Map(roleId ? [[roleId, {}]] : []) },
  };
  const fetchMember = mock(async () => member);
  const channel = { isThread: () => true, parentId: "parent-1" };
  const fetchChannel = mock(async (_id: string) => channel);
  const interaction = {
    guildId: "guild-1",
    channelId: "thread-1",
    channel,
    user: { id: "actor-1" },
    member: roleId ? { roles: [roleId] } : null,
    memberPermissions: member.permissions,
    client: {
      channels: { fetch: fetchChannel },
      guilds: { fetch: mock(async () => ({ members: { fetch: fetchMember } })) },
    },
    options: { getString: mock(() => model) },
    reply,
    deferReply,
    editReply,
    followUp,
    deleteReply,
  } as unknown as ChatInputCommandInteraction;
  return {
    interaction,
    reply,
    deferReply,
    editReply,
    followUp,
    deleteReply,
    fetchMember,
    fetchChannel,
    member,
  };
}

function payload(call: ReturnType<typeof mock>) {
  const result = call.mock.calls[0]?.[0] as
    | {
        components: ContainerBuilder[];
        flags: number;
        allowedMentions: { parse: [] };
      }
    | undefined;
  if (!result) throw new Error("expected reply payload");
  expect(result.flags & MessageFlags.IsComponentsV2).toBe(MessageFlags.IsComponentsV2);
  expect(result.allowedMentions).toEqual({ parse: [] });
  return result;
}

function repliedText(call: ReturnType<typeof mock>): string {
  return payload(call)
    .components[0].toJSON()
    .components.flatMap((component) =>
      component.type === ComponentType.TextDisplay ? [component.content] : [],
    )
    .join("\n");
}

describe("public command replies", () => {
  test("/config opens publicly in the guild with no permission requirement", async () => {
    expect(configCommand.toJSON()).toMatchObject({
      options: [],
      contexts: [InteractionContextType.Guild],
    });
    expect(configCommand.toJSON().default_member_permissions).toBeUndefined();
    const handlers = createCommandHandlers(
      createMockSettingsService(),
      new ModelService(createMockLLMClient()),
    );
    const c = command();
    await handlers.config(c.interaction);
    expect(payload(c.reply).flags).toBe(MessageFlags.IsComponentsV2);
    expect(JSON.stringify(payload(c.reply))).toContain("cfg:page");
  });

  test("/help lists slash commands with options and describes the app menu", async () => {
    const handlers = createCommandHandlers(
      createMockSettingsService(),
      new ModelService(createMockLLMClient()),
    );
    const c = command();
    await handlers.help(c.interaction);
    const text = repliedText(c.reply);
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).toContain("/model [model]");
    expect(text).toContain("/account");
    expect(text).toContain("/release-note [version]");
    expect(text).toContain("右クリック");
    expect(text).toContain("「解説する」");
    expect(text).not.toContain("/LLM 入力を見る");
    expect(text).not.toContain("/connect");
  });

  test.each(["guild", "default", "unreadable", "none"] as const)(
    "/status reports %s billing and never fetches a balance",
    async (source) => {
      const keys = createMockApiKeyService();
      keys.resolveForGuild = mock(() => {
        if (source === "unreadable") throw new ApiKeyUnreadableError("guild");
        return source === "none" ? null : { source, key: "private-key" };
      });
      const fetch = mock(async () => Response.json({ data: { limit_remaining: 12.5 } }));
      globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
      const settings = createMockSettingsService();
      settings.getGuildSettings = mock(async () =>
        createMockGuildSettings({ autoReplyChannels: ["parent-1"] }),
      );
      const handlers = createCommandHandlers(
        settings,
        new ModelService(createMockLLMClient()),
        undefined,
        keys,
      );
      const c = command();
      await handlers.status(c.interaction);
      const text = repliedText(c.reply);
      expect(text).toContain(
        {
          guild: "サーバーの接続",
          default: "Bot の既定のキー",
          unreadable: "キーを読み取れません",
          none: "なし（接続が必要）",
        }[source],
      );
      expect(text).toContain(
        source === "none" || source === "unreadable"
          ? "自動応答（支払い先が無いため"
          : "**このチャンネルでの応答**\n自動応答",
      );
      expect(text).not.toContain("残額");
      expect(keys.resolveForGuild).toHaveBeenCalledWith("guild-1");
      expect(c.fetchChannel).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  test("/status uses the parent of an uncached thread to determine automatic replies", async () => {
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () =>
      createMockGuildSettings({ allowedChannels: ["parent-1"], autoReplyChannels: ["parent-1"] }),
    );
    const c = command();
    Object.assign(c.interaction, { channel: null });
    c.fetchChannel.mockImplementationOnce(async () => {
      expect(c.deferReply).toHaveBeenCalledWith();
      return { isThread: () => true, parentId: "parent-1" };
    });
    await createCommandHandlers(settings, new ModelService(createMockLLMClient())).status(
      c.interaction,
    );
    expect(c.fetchChannel).toHaveBeenCalledWith("thread-1");
    expect(repliedText(c.editReply)).toContain("**このチャンネルでの応答**\n自動応答");
    expect(payload(c.editReply).flags).toBe(MessageFlags.IsComponentsV2);
  });

  test("/status reports that channel information is unavailable if the thread fetch fails", async () => {
    const c = command();
    Object.assign(c.interaction, { channel: null });
    c.fetchChannel.mockRejectedValueOnce(new Error("channel gone"));
    await createCommandHandlers(
      createMockSettingsService(),
      new ModelService(createMockLLMClient()),
    ).status(c.interaction);
    expect(repliedText(c.editReply)).toContain("このチャンネルの情報を取得できませんでした");
    expect(repliedText(c.editReply)).not.toContain("このチャンネルでの応答");
  });
});

describe("/model", () => {
  test("registers one optional autocomplete option, with model details visible to non-admins", async () => {
    expect(modelCommand.toJSON()).toMatchObject({
      contexts: [InteractionContextType.Guild],
      options: [{ name: "model", autocomplete: true, required: false }],
    });
    expect(modelCommand.toJSON().default_member_permissions).toBeUndefined();
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () =>
      createMockGuildSettings({ defaultModel: "model-1" }),
    );
    const handlers = createCommandHandlers(settings, new ModelService(createMockLLMClient()));
    const c = command(null, undefined, false);
    await handlers.model(c.interaction);
    expect(c.deferReply).toHaveBeenCalledWith();
    const text = repliedText(c.editReply);
    expect(text).toContain("https://openrouter.ai/models");
    expect(text).toContain("## [現在のモデル](https://openrouter.ai/model-1)");
    expect(text).toContain("**コンテキスト長**");
  });

  test("falls back to the stored model and links if metadata is unavailable", async () => {
    const client = createMockLLMClient();
    client.listModelsWithPricing = mock(async () => {
      throw new Error("offline");
    });
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () =>
      createMockGuildSettings({ defaultModel: "missing/model:free" }),
    );
    const handlers = createCommandHandlers(settings, new ModelService(client));
    const c = command();
    await handlers.model(c.interaction);
    expect(repliedText(c.editReply)).toContain("https://openrouter.ai/missing/model%3Afree");
    expect(repliedText(c.editReply)).toContain("https://openrouter.ai/models");
  });

  test("rejects a non-manager privately without fetching a list", async () => {
    const client = createMockLLMClient();
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () => createMockGuildSettings({ adminRoleId: "admin" }));
    const handlers = createCommandHandlers(settings, new ModelService(client));
    const c = command("model-1", "other", false);
    await handlers.model(c.interaction);
    expect(c.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(client.listModelsWithPricing).not.toHaveBeenCalled();
    expect(repliedText(c.editReply)).toContain("<@&admin>");
    expect(settings.setGuildModel).not.toHaveBeenCalled();
    expect(c.followUp).not.toHaveBeenCalled();
  });

  test("a current admin role can change the model and announces only success publicly", async () => {
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () => createMockGuildSettings({ adminRoleId: "admin" }));
    const client = createMockLLMClient();
    const handlers = createCommandHandlers(settings, new ModelService(client));
    const c = command("model-1", "admin", false);
    let deferralCompleted = false;
    c.editReply.mockImplementation(async () => {
      await Bun.sleep(1);
      deferralCompleted = true;
    });
    // A follow-up sent before the deferral is completed edits the private reply instead of posting.
    let announcedAfterDeferral: boolean | undefined;
    let announced = false;
    c.followUp.mockImplementation(async () => {
      announcedAfterDeferral = deferralCompleted;
      await Bun.sleep(1);
      announced = true;
    });
    let announcedBeforeRemoval: boolean | undefined;
    c.deleteReply.mockImplementation(async () => {
      announcedBeforeRemoval = announced;
    });
    await handlers.model(c.interaction);
    expect(announcedAfterDeferral).toBe(true);
    expect(announcedBeforeRemoval).toBe(true);
    expect(c.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(client.listModelsWithPricing).toHaveBeenCalledWith({ throwOnFailure: true });
    expect(settings.setGuildModel).toHaveBeenCalledWith(
      "guild-1",
      { model: "model-1", isFree: true },
      "actor-1",
      {
        permissions: c.member.permissions,
        roleIds: ["admin"],
      },
    );
    expect(c.fetchMember).toHaveBeenCalledWith({ user: "actor-1", force: true, cache: false });
    expect(repliedText(c.editReply)).toContain("変更しました");
    expect(c.deleteReply).toHaveBeenCalledTimes(1);
    expect(payload(c.followUp).flags).toBe(MessageFlags.IsComponentsV2);
    expect(repliedText(c.followUp)).toContain("## [モデル変更](https://openrouter.ai/model-1)");
  });

  test("a model change that failed to remove the private notice still succeeds", async () => {
    const settings = createMockSettingsService();
    const handlers = createCommandHandlers(settings, new ModelService(createMockLLMClient()));
    const c = command("model-1");
    c.deleteReply.mockImplementation(async () => {
      throw new Error("Unknown Message");
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await handlers.model(c.interaction);
      expect(warn).toHaveBeenCalledWith("Failed to remove the private model change notice", {
        error: expect.any(Error),
      });
    } finally {
      warn.mockRestore();
    }
    expect(settings.setGuildModel).toHaveBeenCalled();
    expect(c.followUp).toHaveBeenCalledTimes(1);
  });

  test.each(["missing", "empty", "offline"] as const)(
    "distinguishes a %s fresh model list from stale metadata",
    async (condition) => {
      const client = createMockLLMClient();
      const models = new ModelService(client);
      const [cachedModel] = await models.getAllModels();
      client.listModelsWithPricing = mock(async () => {
        if (condition === "offline") throw new Error("network failed");
        return condition === "empty" ? [] : [{ ...cachedModel, id: "another-model" }];
      });
      const settings = createMockSettingsService();
      const c = command("model-1");
      await createCommandHandlers(settings, models).model(c.interaction);
      expect(repliedText(c.editReply)).toContain(
        condition === "missing" ? "は見つかりませんでした" : "モデル一覧を取得できませんでした",
      );
      expect(settings.setGuildModel).not.toHaveBeenCalled();
      expect(c.followUp).not.toHaveBeenCalled();
    },
  );

  test.each(["revoked role", "changed admin role", "free-only enabled"] as const)(
    "refuses the model change when %s during the API request",
    async (condition) => {
      using db = new Database(":memory:");
      applyMigrations(db);
      const settings = new SettingsService(new GuildSettingsRepository(db, "original/model"));
      await settings.setAdminRoleId("guild-1", "admin");
      const client = createMockLLMClient();
      const entered = Promise.withResolvers<void>();
      const response = Promise.withResolvers<OpenRouterModel[]>();
      client.listModelsWithPricing = mock(() => {
        entered.resolve();
        return response.promise;
      });
      const c = command("paid/model", "admin", false);
      const handlers = createCommandHandlers(settings, new ModelService(client));
      const change = handlers.model(c.interaction);
      await entered.promise;
      if (condition === "revoked role") c.member.roles.cache.clear();
      else if (condition === "changed admin role")
        await settings.setAdminRoleId("guild-1", "new-admin");
      else
        await settings.setFreeModelsOnly("guild-1", true, {
          model: "original/model",
          isFree: true,
        });
      response.resolve([
        {
          id: "paid/model",
          name: "Paid",
          created: 0,
          contextLength: 100,
          pricing: { prompt: "1", completion: "1" },
          inputModalities: [],
          outputModalities: [],
        },
      ]);
      await change;
      expect((await settings.getGuildSettings("guild-1")).defaultModel).toBe("original/model");
      expect(repliedText(c.editReply)).toContain(
        condition === "free-only enabled" ? "無料モデルではありません" : "「サーバーの管理」権限",
      );
      expect(c.followUp).not.toHaveBeenCalled();
    },
  );

  test("autocomplete filters free models before limiting and preserves complete legal IDs", async () => {
    const client = createMockLLMClient();
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () => createMockGuildSettings({ freeModelsOnly: true }));
    const model = (id: string, created: number, prompt = "0"): OpenRouterModel => ({
      id,
      created,
      name: "長".repeat(110),
      contextLength: 100,
      pricing: { prompt, completion: "0" },
      inputModalities: [],
      outputModalities: [],
    });
    const longId = `provider/${"a".repeat(91)}`;
    client.listModelsWithPricing = mock(async () => [
      model(`${longId}a`, 200),
      ...Array.from({ length: 30 }, (_, i) => model(`provider/paid-${i}`, 150, "1")),
      model(longId, 100),
      ...Array.from({ length: 30 }, (_, i) => model(`provider/free-${i}`, i)),
    ]);
    const models = new ModelService(client);
    await models.getAllModels();
    const respond = mock(async (_choices: { name: string; value: string }[]) => {});
    await handleAutocomplete(
      {
        commandName: "model",
        guildId: "guild-1",
        options: { getFocused: () => "provider/" },
        respond,
      } as unknown as AutocompleteInteraction,
      settings,
      models,
    );
    const [choices] = respond.mock.calls[0];
    expect(choices).toHaveLength(25);
    expect(choices[0]).toEqual({ name: "長".repeat(100), value: longId });
    expect(choices.every(({ value }) => !value.includes("paid") && value.length <= 100)).toBe(true);
    expect(client.listModelsWithPricing).toHaveBeenCalledTimes(1);
  });
});
