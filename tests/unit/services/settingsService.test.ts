import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { GuildSettingsRepository } from "../../../src/db/repositories/guildSettings";
import { applyMigrations } from "../../../src/db/schema";
import { SettingsConflictError, SettingsRuleError } from "../../../src/errors";
import { SettingsService } from "../../../src/services/settingsService";
import { logger } from "../../../src/utils/logger";

const DEFAULT_MODEL = "test/default-model";
const G = "guild-1";
const FREE = { model: "free/model:free", isFree: true };
const PAID = { model: "paid/model", isFree: false };
const MANAGER = {
  userId: "u1",
  actor: { permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild), roleIds: [] },
};
const GUILD = { scope: "guild" } as const;
const PARENT = { scope: "channel", channelId: "parent" } as const;
const THREAD = { scope: "channel", channelId: "thread" } as const;
const USER = { scope: "user", userId: "u1" } as const;
const FREE_PARENT = { model: "free/parent", isFree: true };

// A real SQLite database: the behaviour under test is what ends up stored
// when writes overlap, which a mocked repository cannot show.
describe("SettingsService", () => {
  let db: Database;
  let repo: GuildSettingsRepository;
  let service: SettingsService;

  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    applyMigrations(db);
    repo = new GuildSettingsRepository(db, DEFAULT_MODEL);
    service = new SettingsService(repo);
  });

  afterEach(() => {
    db.close();
  });

  test.each(["null", "throw"] as const)(
    "skips unknown overrides and keeps an unknown guild model (%s)",
    async (failure) => {
      await service.setGuildModel(G, FREE);
      await service.writeScopedSetting(G, PARENT, { item: "model", value: FREE_PARENT }, MANAGER);
      await service.writeScopedSetting(G, THREAD, { item: "model", value: PAID }, MANAGER);
      await service.writeScopedSetting(
        G,
        USER,
        { item: "model", value: { model: "user/override", isFree: true } },
        MANAGER,
      );
      await service.setFreeModelsOnly(G, true, FREE);
      const guild = await service.getGuildSettings(G);
      const unknown = (): null => {
        if (failure === "throw") throw new Error("model list unavailable");
        return null;
      };
      const models = {
        isFreeModelWithFreshData: mock(async (id: string) =>
          id === FREE_PARENT.model ? true : unknown(),
        ),
      };
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      const context = {
        keySource: "guild",
        userId: USER.userId,
        channelId: THREAD.channelId,
        parentChannelId: PARENT.channelId,
      } as const;
      try {
        const inherited = await service.resolveSettings(guild, context, models);
        expect(inherited.model).toEqual({ value: FREE_PARENT.model, source: "parent_channel" });
        expect(inherited.modelError).toBeUndefined();
        expect(warn.mock.calls.map(([, context]) => context)).toMatchObject([
          { model: "user/override", source: "user" },
          { model: PAID.model, source: "channel" },
        ]);
        warn.mockClear();
        models.isFreeModelWithFreshData.mockImplementation(async () => unknown());
        const fallback = await service.resolveSettings(
          guild,
          { ...context, keySource: "default" },
          models,
        );
        expect(fallback.model).toEqual({ value: FREE.model, source: "guild" });
        expect(fallback.modelError).toBeUndefined();
        expect(warn).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ model: FREE.model, source: "guild" }),
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  test("channel writes check the current admin role inside the repository transaction", async () => {
    await service.setAdminRoleId(G, "previous-role");
    const actor = { userId: "u2", actor: { permissions: null, roleIds: ["previous-role"] } };
    const update = repo.scoped.update.bind(repo.scoped);
    const scopedWrite = spyOn(repo.scoped, "update").mockImplementationOnce(
      (guildId, target, mutate) => {
        db.run("UPDATE guild_settings SET admin_role_id = ? WHERE guild_id = ?", [
          "current-role",
          G,
        ]);
        update(guildId, target, (current, guild) => {
          expect(db.inTransaction).toBe(true);
          return mutate(current, guild);
        });
      },
    );
    await expect(
      service.writeScopedSetting(G, THREAD, { item: "systemPrompt", value: "denied" }, actor),
    ).rejects.toBeInstanceOf(SettingsRuleError);
    expect(scopedWrite).toHaveBeenCalledTimes(1);
    expect(await service.getScopedSettings(G, THREAD)).toMatchObject({
      version: 0,
      systemPrompt: null,
    });
  });

  test("user writes check ownership inside the transaction and roll back a newly created guild", async () => {
    await expect(
      service.writeScopedSetting(
        G,
        USER,
        { item: "systemPrompt", value: "denied" },
        {
          ...MANAGER,
          get userId(): string {
            expect(db.inTransaction).toBe(true);
            return "someone-else";
          },
        },
      ),
    ).rejects.toBeInstanceOf(SettingsRuleError);
    expect(await repo.findByGuildId(G)).toBeNull();
    expect(await service.getScopedSettings(G, USER)).toMatchObject({
      version: 0,
      systemPrompt: null,
    });
  });

  test("ignores an existing whitespace-only system prompt when resolving inheritance", async () => {
    await service.writeScopedSetting(
      G,
      GUILD,
      { item: "systemPrompt", value: "guild prompt" },
      MANAGER,
    );
    await service.writeScopedSetting(
      G,
      THREAD,
      { item: "systemPrompt", value: "thread prompt" },
      MANAGER,
    );
    db.run("UPDATE channel_settings SET system_prompt = ? WHERE channel_id = ?", [
      " \n\t ",
      THREAD.channelId,
    ]);
    const models = { isFreeModelWithFreshData: mock(async () => true) };
    const context = { channelId: THREAD.channelId, keySource: "default" } as const;
    expect(
      (await service.resolveSettings(await service.getGuildSettings(G), context, models))
        .systemPrompt,
    ).toEqual({ value: "guild prompt", source: "guild" });
    await service.writeScopedSetting(G, GUILD, { item: "systemPrompt", value: null }, MANAGER);
    expect(
      (await service.resolveSettings(await service.getGuildSettings(G), context, models))
        .systemPrompt,
    ).toBeNull();
  });

  test("adds scoped rows with foreign keys enabled and leaves existing guild settings readable", async () => {
    using legacy = new Database(":memory:");
    legacy.run(`CREATE TABLE guild_settings (
      guild_id TEXT PRIMARY KEY, default_model TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    legacy.run("INSERT INTO guild_settings VALUES (?, ?, '2000-01-01', '2000-01-01')", [
      G,
      PAID.model,
    ]);
    applyMigrations(legacy);
    applyMigrations(legacy);
    expect(await new GuildSettingsRepository(legacy, DEFAULT_MODEL).findByGuildId(G)).toMatchObject(
      { defaultModel: PAID.model, llmParams: null, systemPrompt: null },
    );

    await service.writeScopedSetting(
      G,
      THREAD,
      { item: "systemPrompt", value: "thread" },
      MANAGER,
      0,
    );
    await service.writeScopedSetting("another", USER, { item: "model", value: FREE }, MANAGER, 0);
    expect(await repo.findByGuildId(G)).toMatchObject({
      defaultModel: DEFAULT_MODEL,
      settingsVersion: 0,
    });
    expect(await repo.findByGuildId("another")).toMatchObject({ defaultModel: DEFAULT_MODEL });
    expect(await service.getScopedSettings("another", THREAD)).toMatchObject({
      version: 0,
      systemPrompt: null,
    });
    expect(await service.getScopedSettings(G, USER)).toMatchObject({ model: null });
  });

  test("refuses a system prompt over 2,000 characters and invalid LLM parameters", async () => {
    const save = (item: "systemPrompt" | "llmParams", value: string): Promise<void> =>
      service.writeScopedSetting(G, THREAD, { item, value }, MANAGER);
    const longest = "x".repeat(2000);
    await save("systemPrompt", longest);
    await save("llmParams", '{"top_p":0.8}');
    await expect(save("systemPrompt", `${longest}x`)).rejects.toBeInstanceOf(SettingsRuleError);
    for (const invalid of ["{", '{"temperature":99}'])
      await expect(save("llmParams", invalid)).rejects.toBeInstanceOf(SettingsRuleError);
    expect(await service.getScopedSettings(G, THREAD)).toMatchObject({
      systemPrompt: longest,
      llmParams: '{"top_p":0.8}',
    });
  });

  test("layers the user, thread and parent over the guild per field and per parameter key", async () => {
    await service.writeScopedSetting(
      G,
      GUILD,
      { item: "llmParams", value: '{"top_k":20,"temperature":0.4}' },
      MANAGER,
    );
    await service.writeScopedSetting(G, PARENT, { item: "model", value: FREE_PARENT }, MANAGER);
    await service.writeScopedSetting(G, PARENT, { item: "systemPrompt", value: "parent" }, MANAGER);
    await service.writeScopedSetting(
      G,
      PARENT,
      { item: "llmParams", value: '{"top_p":0.8}' },
      MANAGER,
    );
    await service.writeScopedSetting(
      G,
      THREAD,
      { item: "llmParams", value: '{"temperature":0.2}' },
      MANAGER,
    );
    await service.writeScopedSetting(
      G,
      USER,
      { item: "llmParams", value: '{"top_p":0.9}' },
      MANAGER,
    );
    const models = { isFreeModelWithFreshData: mock(async () => true) };
    const resolve = async () =>
      service.resolveSettings(
        await service.getGuildSettings(G),
        {
          channelId: THREAD.channelId,
          parentChannelId: PARENT.channelId,
          userId: USER.userId,
          keySource: "guild",
        },
        models,
      );
    expect(await resolve()).toEqual({
      model: { value: FREE_PARENT.model, source: "parent_channel" },
      imageModel: null,
      systemPrompt: { value: "parent", source: "parent_channel" },
      llmParams: {
        top_k: { value: 20, source: "guild" },
        top_p: { value: 0.9, source: "user" },
        temperature: { value: 0.2, source: "channel" },
      },
    });
    await service.writeScopedSetting(G, USER, { item: "llmParams", value: null }, MANAGER, 1);
    expect((await resolve()).llmParams.top_p).toEqual({ value: 0.8, source: "parent_channel" });
    expect((await service.getScopedSettings(G, USER)).version).toBe(2);
    expect(models.isFreeModelWithFreshData).not.toHaveBeenCalled();
  });

  test("skips paid overrides for the guild and default keys and checks the guild fallback price", async () => {
    await service.setGuildModel(G, FREE);
    await service.writeScopedSetting(G, PARENT, { item: "model", value: FREE_PARENT }, MANAGER);
    await service.writeScopedSetting(G, THREAD, { item: "model", value: PAID }, MANAGER);
    await service.setFreeModelsOnly(G, true, FREE);
    await expect(
      service.writeScopedSetting(G, USER, { item: "model", value: PAID }, MANAGER),
    ).rejects.toBeInstanceOf(SettingsRuleError);
    await service.writeScopedSetting(
      G,
      USER,
      { item: "model", value: PAID },
      { ...MANAGER, keySource: "user" },
    );
    const guild = await service.getGuildSettings(G);
    const models = { isFreeModelWithFreshData: mock(async (id: string) => id !== PAID.model) };
    const context = {
      userId: USER.userId,
      channelId: THREAD.channelId,
      parentChannelId: PARENT.channelId,
    };
    for (const keySource of ["guild", "default"] as const) {
      expect(
        (await service.resolveSettings(guild, { ...context, keySource }, models)).model,
      ).toEqual({ value: FREE_PARENT.model, source: "parent_channel" });
    }
    models.isFreeModelWithFreshData.mockClear();
    expect(
      (await service.resolveSettings(guild, { ...context, keySource: "user" }, models)).model,
    ).toEqual({ value: PAID.model, source: "user" });
    expect(models.isFreeModelWithFreshData).not.toHaveBeenCalled();
    models.isFreeModelWithFreshData.mockResolvedValue(false);
    expect(
      await service.resolveSettings(guild, { ...context, keySource: "guild" }, models),
    ).toMatchObject({
      model: { value: FREE.model, source: "guild" },
      modelError: expect.stringContaining("/model"),
    });
  });

  test("a channel's model has to be free under the limit, also when its writer has a key of their own", async () => {
    await service.setGuildModel(G, FREE);
    await service.setFreeModelsOnly(G, true, FREE);
    await expect(
      service.writeScopedSetting(
        G,
        THREAD,
        { item: "model", value: PAID },
        { ...MANAGER, keySource: "user" },
      ),
    ).rejects.toBeInstanceOf(SettingsRuleError);
    expect((await service.getScopedSettings(G, THREAD)).model).toBeNull();
  });

  test("reply gate defaults off and round-trips with actor attribution", async () => {
    expect((await service.getGuildSettings(G)).replyGateEnabled).toBe(false);
    await service.setSwitch(G, "replyGateEnabled", true, "actor");
    expect(await repo.findByGuildId(G)).toMatchObject({
      replyGateEnabled: true,
      updatedBy: "actor",
    });
    await service.setSwitch(G, "replyGateEnabled", false, "actor");
    expect((await service.getGuildSettings(G)).replyGateEnabled).toBe(false);
  });

  test("the two code execution switches default off and are stored independently", async () => {
    expect(await service.getGuildSettings(G)).toMatchObject({
      codeExecutionEnabled: false,
      codeExecutionNetworkEnabled: false,
    });
    await service.setSwitch(G, "codeExecutionNetworkEnabled", true, "actor");
    expect(await repo.findByGuildId(G)).toMatchObject({
      codeExecutionEnabled: false,
      codeExecutionNetworkEnabled: true,
      updatedBy: "actor",
    });
    await service.setSwitch(G, "codeExecutionEnabled", true, "actor");
    await service.setSwitch(G, "codeExecutionEnabled", false, "actor");
    expect(await repo.findByGuildId(G)).toMatchObject({
      codeExecutionEnabled: false,
      codeExecutionNetworkEnabled: true,
    });
  });

  describe("getGuildSettings", () => {
    test("行が無ければ既定値の行を作り、保存された行を返す", async () => {
      const settings = await service.getGuildSettings(G);

      expect(settings).toMatchObject({
        guildId: G,
        defaultModel: DEFAULT_MODEL,
        freeModelsOnly: false,
        showLlmDetails: true,
        autoReplyChannels: [],
        webSearchEnabled: false,
        imageGenerationEnabled: false,
        reasoningDisplayEnabled: false,
        twitterExpandEnabled: true,
      });
      expect(await repo.findByGuildId(G)).toEqual(settings);
    });

    test("行の作成と同時に書き込みがあっても、書き込みを消さない", async () => {
      const [read, afterWrite] = await Promise.all([
        service.getGuildSettings(G),
        service.setSwitch(G, "webSearchEnabled", true),
      ]);

      expect(afterWrite.webSearchEnabled).toBe(true);
      const stored = await repo.findByGuildId(G);
      if (!stored) throw new Error("row missing");
      expect(stored.webSearchEnabled).toBe(true);
      // 書き込みが先に確定するので、返すのはその後の保存された行で、手元で作った既定値ではない
      expect(read).toEqual(stored);
    });
  });

  describe("行が無いギルドへの各 setter", () => {
    test("setter ごとに、その値を持つ行を作る", async () => {
      await service.setSwitch("g-llm", "showLlmDetails", false);
      await service.setSwitch("g-ws", "webSearchEnabled", true);
      await service.setSwitch("g-reasoning", "reasoningDisplayEnabled", true);
      await service.setSwitch("g-image", "imageGenerationEnabled", true);
      await service.setSwitch("g-audio", "transcriptionEnabled", true);
      await service.setSwitch("g-twitter", "twitterExpandEnabled", false);
      await service.setGuildModel("g-model", PAID);
      await service.addAutoReplyChannel("g-ch", "c1");
      await service.setFreeModelsOnly("g-free", true, { model: DEFAULT_MODEL, isFree: true });

      expect((await repo.findByGuildId("g-llm"))?.showLlmDetails).toBe(false);
      expect((await repo.findByGuildId("g-ws"))?.webSearchEnabled).toBe(true);
      expect((await repo.findByGuildId("g-reasoning"))?.reasoningDisplayEnabled).toBe(true);
      expect((await repo.findByGuildId("g-image"))?.imageGenerationEnabled).toBe(true);
      expect((await repo.findByGuildId("g-image"))?.transcriptionEnabled).toBe(false);
      expect((await repo.findByGuildId("g-audio"))?.transcriptionEnabled).toBe(true);
      expect((await repo.findByGuildId("g-twitter"))?.twitterExpandEnabled).toBe(false);
      expect((await repo.findByGuildId("g-model"))?.defaultModel).toBe(PAID.model);
      expect((await repo.findByGuildId("g-ch"))?.autoReplyChannels).toEqual(["c1"]);
      expect((await repo.findByGuildId("g-free"))?.freeModelsOnly).toBe(true);
    });
  });

  describe("別の列を変える操作は、互いの変更を消さない", () => {
    test("逐次でも", async () => {
      await service.setSwitch(G, "webSearchEnabled", true);
      await service.addAutoReplyChannel(G, "c1");
      await service.setGuildModel(G, PAID);

      expect(await repo.findByGuildId(G)).toMatchObject({
        webSearchEnabled: true,
        autoReplyChannels: ["c1"],
        defaultModel: PAID.model,
      });
    });

    test("同時でも（Web 検索の OFF がモデル変更で ON に戻らない）", async () => {
      await service.setSwitch(G, "webSearchEnabled", true);

      await Promise.all([
        service.setSwitch(G, "webSearchEnabled", false),
        service.setGuildModel(G, PAID),
      ]);

      expect(await repo.findByGuildId(G)).toMatchObject({
        webSearchEnabled: false,
        defaultModel: PAID.model,
      });
    });
  });

  describe("自動応答チャンネル", () => {
    test("異なるチャンネルの同時追加は両方残る", async () => {
      await Promise.all([
        service.addAutoReplyChannel(G, "c1"),
        service.addAutoReplyChannel(G, "c2"),
      ]);

      expect((await repo.findByGuildId(G))?.autoReplyChannels.sort()).toEqual(["c1", "c2"]);
    });

    test("同じチャンネルの二重追加は 1 つにまとまる", async () => {
      await Promise.all([
        service.addAutoReplyChannel(G, "c1"),
        service.addAutoReplyChannel(G, "c1"),
      ]);

      expect((await repo.findByGuildId(G))?.autoReplyChannels).toEqual(["c1"]);
    });

    test("異なるチャンネルの同時削除は両方消える", async () => {
      await service.addAutoReplyChannel(G, "c1");
      await service.addAutoReplyChannel(G, "c2");
      await service.addAutoReplyChannel(G, "c3");

      await Promise.all([
        service.removeAutoReplyChannel(G, "c1"),
        service.removeAutoReplyChannel(G, "c2"),
      ]);

      expect((await repo.findByGuildId(G))?.autoReplyChannels).toEqual(["c3"]);
    });

    test("同じチャンネルの二重削除は、一方だけが削除したと返す", async () => {
      await service.addAutoReplyChannel(G, "c1");

      const results = await Promise.all([
        service.removeAutoReplyChannel(G, "c1"),
        service.removeAutoReplyChannel(G, "c1"),
      ]);

      expect(results.sort()).toEqual([false, true]);
      expect((await repo.findByGuildId(G))?.autoReplyChannels).toEqual([]);
    });
  });

  test("許可チャンネルの最後の 1 つの二重削除は、一方だけが削除したと返し、制限を解く", async () => {
    await service.addAllowedChannel(G, "c1");

    const results = await Promise.all([
      service.removeAllowedChannel(G, "c1"),
      service.removeAllowedChannel(G, "c1"),
    ]);

    expect(results.sort()).toEqual([false, true]);
    expect((await repo.findByGuildId(G))?.allowedChannels).toBeNull();
  });

  test.each([
    ["auto", "autoReplyChannels"],
    ["allowed", "allowedChannels"],
  ] as const)(
    "%s の一覧を変えない編集は、他の人が開いているパネルを古くしない",
    async (list, field) => {
      const shown = await service.changeChannelList(G, list, { added: ["c1", "c2"], removed: [] });

      await service.changeChannelList(G, list, { added: ["c1"], removed: ["c3"] });
      expect((await repo.findByGuildId(G))?.[field]).toEqual(["c1", "c2"]);

      await service.changeChannelList(G, list, {
        added: ["c4"],
        removed: [],
        expectedVersion: shown.settingsVersion,
      });
      expect((await repo.findByGuildId(G))?.[field]).toEqual(["c1", "c2", "c4"]);
    },
  );

  describe("無料モデル限定とモデルの組み合わせは、保存された設定に対して確かめる", () => {
    test("有料モデルのまま限定を ON にするのは規則違反", async () => {
      await service.setGuildModel(G, PAID);

      await expect(service.setFreeModelsOnly(G, true, PAID)).rejects.toBeInstanceOf(
        SettingsRuleError,
      );
      expect((await repo.findByGuildId(G))?.freeModelsOnly).toBe(false);
    });

    test("有料モデルを確認した後に限定が ON になったら、モデルの保存は規則違反になる", async () => {
      await service.setGuildModel(G, FREE);
      // モデル変更が PAID を確認した後、保存する前に限定が ON になった
      await service.setFreeModelsOnly(G, true, FREE);

      await expect(service.setGuildModel(G, PAID)).rejects.toBeInstanceOf(SettingsRuleError);
      expect(await repo.findByGuildId(G)).toMatchObject({
        defaultModel: FREE.model,
        freeModelsOnly: true,
      });
    });

    test.each([
      ["モデル変更が先", true],
      ["限定の有効化が先", false],
    ])("無料モデルへの変更と限定の有効化は、%s でも両方成功する", async (_label, modelFirst) => {
      const OTHER_FREE = { model: "other/model:free", isFree: true };
      await service.setGuildModel(G, FREE);

      if (modelFirst) {
        await service.setGuildModel(G, OTHER_FREE);
        await service.setFreeModelsOnly(G, true, OTHER_FREE);
      } else {
        await service.setFreeModelsOnly(G, true, FREE);
        await service.setGuildModel(G, OTHER_FREE);
      }

      expect(await repo.findByGuildId(G)).toMatchObject({
        defaultModel: OTHER_FREE.model,
        freeModelsOnly: true,
      });
    });

    test("無料モデルを確認した後に別の無料モデルへ変わったら、古い確認での有効化は競合になる", async () => {
      const OTHER_FREE = { model: "other/model:free", isFree: true };
      await service.setGuildModel(G, FREE);
      // 限定の有効化が FREE を確認した後、保存する前に別の操作が OTHER_FREE を保存した
      await service.setGuildModel(G, OTHER_FREE);

      await expect(service.setFreeModelsOnly(G, true, FREE)).rejects.toBeInstanceOf(
        SettingsConflictError,
      );
      expect(await repo.findByGuildId(G)).toMatchObject({
        defaultModel: OTHER_FREE.model,
        freeModelsOnly: false,
      });
    });

    test("限定を OFF にするのにモデルの確認は要らない", async () => {
      await service.setGuildModel(G, FREE);
      await service.setFreeModelsOnly(G, true, FREE);

      await service.setFreeModelsOnly(G, false);

      expect((await repo.findByGuildId(G))?.freeModelsOnly).toBe(false);
    });
  });

  test("失敗した変更は、その変更で作った行ごと取り消される", async () => {
    await expect(service.setFreeModelsOnly("new-guild", true, PAID)).rejects.toBeInstanceOf(
      SettingsConflictError,
    );

    expect(await repo.findByGuildId("new-guild")).toBeNull();
  });

  describe("image model", () => {
    const context = {
      channelId: THREAD.channelId,
      parentChannelId: PARENT.channelId,
      userId: USER.userId,
    };
    const resolve = async (keySource: "user" | "guild" | "default") =>
      (
        await service.resolveSettings(
          await service.getGuildSettings(G),
          { ...context, keySource },
          { isFreeModelWithFreshData: mock(async () => true) },
        )
      ).imageModel;
    const save = (
      target: Parameters<SettingsService["writeScopedSetting"]>[1],
      value: string | null,
    ): Promise<void> =>
      service.writeScopedSetting(G, target, { item: "imageModel", value }, MANAGER);

    test("each narrower scope wins, and the user's only where the user pays", async () => {
      expect(await resolve("user")).toBeNull();
      await save(USER, "user/image");
      expect(await resolve("guild")).toBeNull();
      expect(await resolve("default")).toBeNull();
      await save(GUILD, "guild/image");
      expect(await resolve("guild")).toEqual({ value: "guild/image", source: "guild" });
      await save(PARENT, "parent/image");
      expect(await resolve("guild")).toEqual({ value: "parent/image", source: "parent_channel" });
      await save(THREAD, "thread/image");
      for (const keySource of ["guild", "default"] as const)
        expect(await resolve(keySource)).toEqual({ value: "thread/image", source: "channel" });
      expect(await resolve("user")).toEqual({ value: "user/image", source: "user" });
    });

    test("the guild's goes back to none, while its chat model cannot", async () => {
      await save(GUILD, "guild/image");
      await service.setFreeModelsOnly(G, true, { model: DEFAULT_MODEL, isFree: true });
      await save(GUILD, "guild/other");
      await save(GUILD, null);
      expect((await service.getGuildSettings(G)).imageModel).toBeNull();
      await expect(
        service.writeScopedSetting(G, GUILD, { item: "model", value: null }, MANAGER),
      ).rejects.toBeInstanceOf(SettingsRuleError);
    });

    test("saving another item keeps it", async () => {
      await save(THREAD, "thread/image");
      await service.writeScopedSetting(G, THREAD, { item: "systemPrompt", value: "x" }, MANAGER);
      expect(await service.getScopedSettings(G, THREAD)).toMatchObject({
        imageModel: "thread/image",
        systemPrompt: "x",
      });
    });
  });

  test("the transcription model is written only with permission and against the version shown", async () => {
    const { settingsVersion } = await service.getGuildSettings(G);
    const outsider = { userId: "u2", actor: { permissions: null, roleIds: [] } };
    await expect(
      service.setTranscriptionModel(G, "demo/stt", outsider, settingsVersion),
    ).rejects.toBeInstanceOf(SettingsRuleError);
    await service.setTranscriptionModel(G, "demo/stt", MANAGER, settingsVersion);
    await expect(
      service.setTranscriptionModel(G, null, MANAGER, settingsVersion),
    ).rejects.toBeInstanceOf(SettingsConflictError);
    expect(await service.getGuildSettings(G)).toMatchObject({
      transcriptionModel: "demo/stt",
      updatedBy: "u1",
    });
    await service.setTranscriptionModel(G, null, MANAGER, settingsVersion + 1);
    expect((await service.getGuildSettings(G)).transcriptionModel).toBeNull();
  });
});
