import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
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
import type { ConfigSwitch } from "../../../../src/utils/configPanel";
import {
  createMockApiKeyService,
  createMockGuildSettings,
  createMockLLMClient,
  createMockMediaModels,
  createMockSettingsService,
} from "../../../helpers/mockFactories";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function command(model: string | null = null, roleId?: string, manager = true, scope?: string) {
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
    options: { getString: mock((name: string) => (name === "scope" ? (scope ?? null) : model)) },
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
  test("/status shows channel override indicators without the prompt or parameter values", async () => {
    const settings = createMockSettingsService();
    settings.getScopedSettings = mock(async () => ({
      model: "channel/model",
      imageModel: null,
      llmParams: '{"temperature":0.25}',
      systemPrompt: "channel prompt text",
      version: 3,
    }));
    const c = command();
    await createCommandHandlers(settings, new ModelService(createMockLLMClient())).status(
      c.interaction,
    );
    expect(settings.getScopedSettings).toHaveBeenCalledWith("guild-1", {
      scope: "channel",
      channelId: "thread-1",
    });
    const rendered = repliedText(c.reply);
    expect(rendered).toContain("channel/model");
    expect(rendered).toContain("システムプロンプト あり");
    expect(rendered).toContain("LLM パラメータ あり");
    expect(rendered).not.toContain("channel prompt text");
    expect(rendered).not.toContain("0.25");
  });

  test("/status shows the image model and channel override when image generation is enabled", async () => {
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () =>
      createMockGuildSettings({ imageGenerationEnabled: true, imageModel: "guild/image" }),
    );
    settings.getScopedSettings = mock(async () => ({
      model: null,
      imageModel: "channel/image",
      llmParams: null,
      systemPrompt: null,
      version: 1,
    }));
    const mediaModels = createMockMediaModels({ defaultImageModel: "default/image" });
    const c = command();
    await createCommandHandlers(
      settings,
      new ModelService(createMockLLMClient()),
      undefined,
      undefined,
      undefined,
      undefined,
      mediaModels,
    ).status(c.interaction);
    const rendered = repliedText(c.reply);
    expect(rendered).toContain("**サーバーの画像生成のモデル**\n`guild/image`");
    expect(rendered).toContain("画像生成のモデル `channel/image`");
    expect(payload(c.reply).flags & MessageFlags.Ephemeral).toBe(0);

    const withoutDeploymentModel = command();
    await createCommandHandlers(
      settings,
      new ModelService(createMockLLMClient()),
      undefined,
      undefined,
      undefined,
      undefined,
      createMockMediaModels(),
    ).status(withoutDeploymentModel.interaction);
    expect(repliedText(withoutDeploymentModel.reply)).not.toContain("画像生成のモデル");
  });

  test("/config opens only for the presser in the guild with no permission requirement", async () => {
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
    expect(payload(c.reply).flags).toBe(MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
    expect(JSON.stringify(payload(c.reply))).toContain("cfg:page");
    expect(JSON.stringify(payload(c.reply))).not.toContain('"value":"mcp"');
  });

  test("/config offers the MCP page when the operator turned MCP on", async () => {
    const c = command();
    await createCommandHandlers(
      createMockSettingsService(),
      new ModelService(createMockLLMClient()),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    ).config(c.interaction);
    expect(JSON.stringify(payload(c.reply))).toContain('"value":"mcp"');
  });

  test("/status leaves out the switches this deployment hides", async () => {
    const statusWith = async (hidden?: ReadonlySet<ConfigSwitch>): Promise<string> => {
      const c = command();
      const settings = createMockSettingsService();
      settings.getGuildSettings = mock(async () =>
        createMockGuildSettings({ codeExecutionEnabled: true }),
      );
      await createCommandHandlers(
        settings,
        new ModelService(createMockLLMClient()),
        undefined,
        undefined,
        undefined,
        hidden,
      ).status(c.interaction);
      return repliedText(c.reply);
    };
    expect(await statusWith()).toContain("コード実行");
    expect(
      await statusWith(new Set<ConfigSwitch>(["code_execution", "code_execution_network"])),
    ).not.toContain("コード実行");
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
    expect(text).toContain("/model [model] [scope]");
    expect(text).toContain("/account");
    expect(text).toContain("/release-note [version]");
    expect(text).toContain("右クリック");
    expect(text).toContain("「解説する」");
    expect(text).toContain("「返答を報告」");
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
  test("rejects a paid user model when the guild pays and requires free models", async () => {
    using db = new Database(":memory:");
    applyMigrations(db);
    const settings = new SettingsService(new GuildSettingsRepository(db, "model-1"));
    await settings.setFreeModelsOnly("guild-1", true, { model: "model-1", isFree: true });
    const keys = createMockApiKeyService();
    keys.resolveForMention = mock(() => ({ key: "guild-fixture", source: "guild" as const }));
    const handlers = createCommandHandlers(
      settings,
      new ModelService(createMockLLMClient()),
      undefined,
      keys,
    );
    const c = command("model-2", undefined, false, "user");

    await handlers.model(c.interaction);

    expect(keys.resolveForMention).toHaveBeenCalledWith("actor-1", "guild-1");
    expect(repliedText(c.editReply)).toContain("無料モデル限定");
    expect(
      await settings.getScopedSettings("guild-1", { scope: "user", userId: "actor-1" }),
    ).toMatchObject({ model: null, version: 0 });
  });

  test("changes only the selected channel or user and checks fresh permissions for channel writes", async () => {
    using db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    applyMigrations(db);
    const settings = new SettingsService(new GuildSettingsRepository(db, "model-1"));
    await settings.setFreeModelsOnly("guild-1", true, { model: "model-1", isFree: true });
    const apiKeys = createMockApiKeyService();
    apiKeys.resolveForMention = mock(() => ({ key: "personal-fixture", source: "user" as const }));
    const handlers = createCommandHandlers(
      settings,
      new ModelService(createMockLLMClient()),
      undefined,
      apiKeys,
    );
    const userCommand = command("model-2", undefined, false, "user");
    await handlers.model(userCommand.interaction);
    expect(userCommand.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(userCommand.fetchMember).not.toHaveBeenCalled();
    expect(
      await settings.getScopedSettings("guild-1", { scope: "user", userId: "actor-1" }),
    ).toMatchObject({ model: "model-2", version: 1 });
    const channelCommand = command("model-1", undefined, true, "channel");
    await handlers.model(channelCommand.interaction);
    expect(channelCommand.fetchMember).toHaveBeenCalledTimes(1);
    const channel = { scope: "channel", channelId: "thread-1" } as const;
    expect(await settings.getScopedSettings("guild-1", channel)).toMatchObject({
      model: "model-1",
      version: 1,
    });

    const disallowed = command("model-2", undefined, true, "channel");
    await handlers.model(disallowed.interaction);
    expect(repliedText(disallowed.editReply)).toContain("無料モデル");
    expect(await settings.getScopedSettings("guild-1", channel)).toMatchObject({
      model: "model-1",
      version: 1,
    });
    expect(await settings.getGuildSettings("guild-1")).toMatchObject({
      defaultModel: "model-1",
      settingsVersion: 1,
    });
  });

  test("registers model autocomplete and the three scopes, with details visible to non-admins", async () => {
    expect(modelCommand.toJSON()).toMatchObject({
      contexts: [InteractionContextType.Guild],
      options: [
        { name: "model", autocomplete: true, required: false },
        {
          name: "scope",
          required: false,
          choices: [{ value: "guild" }, { value: "channel" }, { value: "user" }],
        },
        { name: "kind", required: false, choices: [{ value: "chat" }, { value: "image" }] },
      ],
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

  test("rejects a non-manager in the channel without fetching a list", async () => {
    const client = createMockLLMClient();
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () => createMockGuildSettings({ adminRoleId: "admin" }));
    const handlers = createCommandHandlers(settings, new ModelService(client));
    const c = command("model-1", "other", false);
    await handlers.model(c.interaction);
    expect(c.deferReply).toHaveBeenCalledWith();
    expect(client.listModelsWithPricing).not.toHaveBeenCalled();
    expect(repliedText(c.editReply)).toContain("<@&admin>");
    expect(settings.setGuildModel).not.toHaveBeenCalled();
    expect(c.followUp).not.toHaveBeenCalled();
  });

  test("a current admin role changes the model and announces it in one public message", async () => {
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () => createMockGuildSettings({ adminRoleId: "admin" }));
    const client = createMockLLMClient();
    const handlers = createCommandHandlers(settings, new ModelService(client));
    const c = command("model-1", "admin", false);
    await handlers.model(c.interaction);
    expect(c.deferReply).toHaveBeenCalledWith();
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
    expect(c.editReply).toHaveBeenCalledTimes(1);
    expect(repliedText(c.editReply)).toContain("## [モデル変更](https://openrouter.ai/model-1)");
    expect(repliedText(c.editReply)).toContain("+ model-1\n");
    expect(c.followUp).not.toHaveBeenCalled();
    expect(c.deleteReply).not.toHaveBeenCalled();
  });

  test("compares the new model with the previous one from a single model list request", async () => {
    const settings = createMockSettingsService();
    settings.getGuildSettings = mock(async () => createMockGuildSettings({ defaultModel: "old" }));
    const client = createMockLLMClient();
    const model = (id: string, prompt: string): OpenRouterModel => ({
      id,
      name: id,
      created: 0,
      contextLength: 100,
      pricing: { prompt, completion: "0.000005" },
      inputModalities: [],
      outputModalities: [],
    });
    client.listModelsWithPricing = mock(async () => [
      model("old", "0.000001"),
      model("new", "0.000003"),
    ]);
    const c = command("new");
    await createCommandHandlers(settings, new ModelService(client)).model(c.interaction);
    expect(repliedText(c.editReply)).toContain("-   old\n");
    expect(repliedText(c.editReply)).toContain("  入力（+200%）\n- $1.00/1M\n+ $3.00/1M");
    expect(client.listModelsWithPricing).toHaveBeenCalledTimes(1);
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
        options: { getFocused: () => "provider/", getString: () => null },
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

  test.each([
    ["user", "user", true, ["model-2", "model-1"]],
    ["user", "guild", true, ["model-1"]],
    ["channel", "user", true, ["model-1"]],
    ["user", "guild", false, ["model-2", "model-1"]],
  ] as const)(
    "autocomplete for %s with payer %s and free-only %s",
    async (scope, source, freeModelsOnly, expected) => {
      const settings = createMockSettingsService();
      settings.getGuildSettings = mock(async () => createMockGuildSettings({ freeModelsOnly }));
      const models = new ModelService(createMockLLMClient());
      await models.getAllModels();
      const keys = createMockApiKeyService();
      keys.resolveForMention = mock(() => ({ key: "fixture", source }));
      const respond = mock(async (_choices: { name: string; value: string }[]) => {});

      await handleAutocomplete(
        {
          commandName: "model",
          guildId: "guild-1",
          user: { id: "actor-1" },
          options: { getFocused: () => "model-", getString: () => scope },
          respond,
        } as unknown as AutocompleteInteraction,
        settings,
        models,
        keys,
      );

      expect(respond.mock.calls[0][0].map(({ value }) => value)).toEqual([...expected]);
      if (scope === "user")
        expect(keys.resolveForMention).toHaveBeenCalledWith("actor-1", "guild-1");
      else expect(keys.resolveForMention).not.toHaveBeenCalled();
    },
  );
});
describe("/model kind:image", () => {
  const IMAGE = "demo/image";
  let db: Database;
  let settings: SettingsService;
  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    applyMigrations(db);
    settings = new SettingsService(new GuildSettingsRepository(db, "chat/model"));
  });
  afterEach(() => {
    db.close();
  });

  function imageCommand(model: string | null, scope: string, manager = true) {
    const c = command(model, undefined, manager, scope);
    const values: Record<string, string | null> = { model, scope, kind: "image" };
    c.interaction.options.getString = mock((name: string) => values[name] ?? null) as never;
    return c;
  }
  function handlersWith(
    overrides: Parameters<typeof createMockMediaModels>[0] = {},
    keys = createMockApiKeyService(),
  ) {
    const mediaModels = createMockMediaModels({
      defaultImageModel: "default/image",
      getFreshImageModel: mock(async (id: string) =>
        id === IMAGE ? { id, name: "Demo", created: 0 } : null,
      ) as never,
      describeImagePrice: mock(async () => "PRICE-LINE"),
      ...overrides,
    });
    const handlers = createCommandHandlers(
      settings,
      new ModelService(createMockLLMClient()),
      undefined,
      keys,
      undefined,
      undefined,
      mediaModels,
    );
    return { handlers, mediaModels };
  }

  test.each([
    ["guild", { scope: "guild" }],
    ["channel", { scope: "channel", channelId: "thread-1" }],
    ["user", { scope: "user", userId: "actor-1" }],
  ] as const)(
    "changes only the image model of the %s and shows its price",
    async (scope, target) => {
      const { handlers } = handlersWith();
      const c = imageCommand(IMAGE, scope);
      await handlers.model(c.interaction);
      expect(repliedText(c.editReply)).toContain(IMAGE);
      expect(repliedText(c.editReply)).toContain("PRICE-LINE");
      expect((await settings.getScopedSettings("guild-1", target)).imageModel).toBe(IMAGE);
      expect((await settings.getGuildSettings("guild-1")).defaultModel).toBe("chat/model");
    },
  );

  test("compares with the deployment's model first, then with the one the guild had chosen", async () => {
    const other = "demo/other";
    const { handlers } = handlersWith({
      getFreshImageModel: mock(async (id: string) => ({ id, name: "Demo", created: 0 })) as never,
      getAutocompleteImageModels: mock(() => [
        { id: "default/image", name: "Default Image", created: 0 },
      ]) as never,
      describeImagePrice: mock(async (id: string) => `PRICE-OF-${id}`),
    });
    const first = imageCommand(IMAGE, "guild");
    await handlers.model(first.interaction);
    expect(repliedText(first.editReply)).toContain("- Default Image\n-   default/image");
    expect(repliedText(first.editReply)).toContain(`- PRICE-OF-default/image\n+ PRICE-OF-${IMAGE}`);
    const second = imageCommand(other, "guild");
    await handlers.model(second.interaction);
    expect(repliedText(second.editReply)).toContain(`- ${IMAGE}\n+ Demo\n+   ${other}`);
  });

  test("tells a member without a connected key that the choice waits for one", async () => {
    const keys = createMockApiKeyService();
    keys.resolveForMention = mock(() => ({ key: "fixture", source: "guild" as const }));
    const c = imageCommand(IMAGE, "user", false);
    await handlersWith({}, keys).handlers.model(c.interaction);
    expect(repliedText(c.editReply)).toContain("自分の OpenRouter を接続しているときだけ");
    keys.resolveForMention = mock(() => ({ key: "fixture", source: "user" as const }));
    const connected = imageCommand(IMAGE, "user", false);
    await handlersWith({}, keys).handlers.model(connected.interaction);
    expect(repliedText(connected.editReply)).not.toContain("接続しているときだけ");
  });

  test("refuses a model that is not offered, and says so when the list cannot be read", async () => {
    const unknown = imageCommand("demo/svg-only", "guild");
    await handlersWith().handlers.model(unknown.interaction);
    expect(repliedText(unknown.editReply)).toContain("選べるモデルにありません");
    const offline = imageCommand(IMAGE, "guild");
    await handlersWith({
      getFreshImageModel: mock(async () => {
        throw new Error("offline");
      }),
    }).handlers.model(offline.interaction);
    expect(repliedText(offline.editReply)).toContain("取得できませんでした");
    expect((await settings.getGuildSettings("guild-1")).imageModel).toBeNull();
  });

  test.each(["guild", "channel"])(
    "refuses the %s to a member who may not manage, also when that changes during the request",
    async (scope) => {
      const { handlers, mediaModels } = handlersWith();
      const outsider = imageCommand(IMAGE, scope, false);
      await handlers.model(outsider.interaction);
      expect(repliedText(outsider.editReply)).toContain("「サーバーの管理」権限");
      expect(mediaModels.getFreshImageModel).not.toHaveBeenCalled();
      const revoked = imageCommand(IMAGE, scope);
      revoked.fetchMember.mockImplementation(async () => ({
        permissions: new PermissionsBitField(0n),
        roles: { cache: new Map() },
      }));
      await handlers.model(revoked.interaction);
      expect(repliedText(revoked.editReply)).toContain("「サーバーの管理」権限");
      for (const target of [
        { scope: "guild" },
        { scope: "channel", channelId: "thread-1" },
      ] as const)
        expect((await settings.getScopedSettings("guild-1", target)).imageModel).toBeNull();
    },
  );

  test("without a model, shows the one in use or that the scope inherits", async () => {
    const guild = imageCommand(null, "guild", false);
    await handlersWith().handlers.model(guild.interaction);
    expect(repliedText(guild.editReply)).toContain("default/image");
    const channel = imageCommand(null, "channel", false);
    await handlersWith().handlers.model(channel.interaction);
    expect(repliedText(channel.editReply)).toContain("継承しています");
  });

  test("is refused, and completes nothing, where the deployment makes no images", async () => {
    const { handlers, mediaModels } = handlersWith({
      defaultImageModel: undefined,
      getAutocompleteImageModels: mock(() => [{ id: IMAGE, name: "Demo", created: 0 }]) as never,
    });
    const c = imageCommand(IMAGE, "guild");
    await handlers.model(c.interaction);
    const calls = JSON.stringify([c.reply.mock.calls, c.editReply.mock.calls]);
    expect(calls).toContain("この Bot では画像生成を使えません");
    expect((await settings.getGuildSettings("guild-1")).imageModel).toBeNull();
    expect(await complete(mediaModels)).toEqual([]);
  });

  async function complete(mediaModels: ReturnType<typeof createMockMediaModels>) {
    const respond = mock(async (_choices: { name: string; value: string }[]) => {});
    const values: Record<string, string> = { kind: "image", scope: "guild" };
    await handleAutocomplete(
      {
        commandName: "model",
        guildId: "guild-1",
        user: { id: "actor-1" },
        options: { getFocused: () => "demo", getString: (name: string) => values[name] ?? null },
        respond,
      } as unknown as AutocompleteInteraction,
      settings,
      new ModelService(createMockLLMClient()),
      createMockApiKeyService(),
      mediaModels,
    );
    return respond.mock.calls[0]?.[0].map(({ value }) => value);
  }

  test("completes from the image models, free-only or not", async () => {
    await settings.setFreeModelsOnly("guild-1", true, { model: "chat/model", isFree: true });
    const { mediaModels } = handlersWith({
      getAutocompleteImageModels: mock(() => [
        { id: IMAGE, name: "Demo", created: 1 },
        { id: "other/image", name: "Other", created: 2 },
      ]) as never,
    });
    expect(await complete(mediaModels)).toEqual([IMAGE]);
  });
});
