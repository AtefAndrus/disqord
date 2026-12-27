import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";
import {
  type ChatInputCommandInteraction,
  type ContainerBuilder,
  type InteractionReplyOptions,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import { commandDefinitions } from "../../../../src/bot/commands";
import { createStatsHandler } from "../../../../src/bot/commands/stats";
import { UsageRepository } from "../../../../src/db/repositories/usageRepository";
import { applyMigrations } from "../../../../src/db/schema";
import type { UsageStats } from "../../../../src/services/statsService";
import { StatsService } from "../../../../src/services/statsService";
import { createMockGuildSettings, createMockSettingsService } from "../../../helpers/mockFactories";

const EMPTY_STATS: UsageStats = {
  totals: {
    requests: 0,
    stopped: 0,
    failed: 0,
    incompleteCompleted: 0,
    incompleteInterrupted: 0,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cost: null,
    unknownCost: 0,
    averageLatencyMs: null,
  },
  topModels: [],
  topUsers: [],
  models: [],
};

function fixture({
  subcommand = "user",
  userId,
  model,
  adminRole = false,
  manageGuild = false,
}: {
  subcommand?: string;
  userId?: string;
  model?: string;
  adminRole?: boolean;
  manageGuild?: boolean;
} = {}) {
  const reply = mock(async (_payload: InteractionReplyOptions): Promise<void> => {});
  const followUp = mock(async (_payload: InteractionReplyOptions): Promise<void> => {});
  const interaction = {
    guildId: "guild",
    user: { id: "self" },
    options: {
      getSubcommand: () => subcommand,
      getUser: () => (userId === undefined ? null : { id: userId }),
      getString: (name: string) => (name === "model" ? model : null),
    },
    member: { roles: adminRole ? ["admin"] : [] },
    memberPermissions: new PermissionsBitField(manageGuild ? PermissionFlagsBits.ManageGuild : 0n),
    reply,
    followUp,
  } as unknown as ChatInputCommandInteraction;
  const settings = createMockSettingsService();
  settings.getGuildSettings = mock(async () => createMockGuildSettings({ adminRoleId: "admin" }));
  const getStats = mock(() => EMPTY_STATS);
  return { interaction, reply, followUp, settings, getStats };
}

function text(payload: InteractionReplyOptions | undefined): string {
  const container = payload?.components?.[0] as ContainerBuilder | undefined;
  return (container?.components ?? [])
    .map((item) => (item.toJSON() as { content?: string }).content ?? "")
    .join("\n");
}

test.each([undefined, "self"])("any member can see their own usage (%s)", async (userId) => {
  const { interaction, settings, getStats, reply } = fixture({ userId });
  await createStatsHandler(settings, { getStats })(interaction);
  expect(settings.getGuildSettings).not.toHaveBeenCalled();
  expect(getStats).toHaveBeenCalledWith("guild", { type: "user", userId: "self" }, "month");
  const payload = reply.mock.calls[0]?.[0];
  expect(payload?.flags).toBe(MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
  expect(payload?.allowedMentions).toEqual({ parse: [] });
  expect(text(payload)).toContain("この期間の使用記録はありません。");
});

test.each([
  { subcommand: "user", userId: "other" },
  { subcommand: "server" },
  { subcommand: "model" },
  { subcommand: "model", model: "model-a" },
])("denies access before reading privileged statistics (%j)", async (options) => {
  const { interaction, settings, getStats, reply } = fixture(options);
  await createStatsHandler(settings, { getStats })(interaction);
  expect(getStats).not.toHaveBeenCalled();
  expect(text(reply.mock.calls[0]?.[0])).toContain("閲覧には「サーバーの管理」権限");
});

test.each([{ adminRole: true }, { manageGuild: true }])(
  "allows another member's statistics with guild settings authorization (%j)",
  async (permission) => {
    const { interaction, settings, getStats, reply } = fixture({ userId: "other", ...permission });
    await createStatsHandler(settings, { getStats })(interaction);
    expect(getStats).toHaveBeenCalledWith("guild", { type: "user", userId: "other" }, "month");
    expect(reply.mock.calls[0]?.[0]?.flags).toBe(
      MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    );
  },
);

test("registers all three scopes with the available periods", () => {
  const definition = commandDefinitions.find((command) => command.name === "stats")?.toJSON();
  // A context menu command's JSON has no options.
  if (!definition || !("options" in definition)) throw new Error("expected a slash command");
  expect(definition.options?.map((option) => option.name)).toEqual(["user", "server", "model"]);
  for (const subcommand of definition.options ?? []) {
    expect(subcommand).toMatchObject({
      options: expect.arrayContaining([
        expect.objectContaining({
          name: "period",
          choices: ["today", "week", "month", "all"].map((value) =>
            expect.objectContaining({ value }),
          ),
        }),
      ]),
    });
  }
});

test("keeps all model rows when the private comparison spans messages", async () => {
  const { interaction, settings, getStats, reply, followUp } = fixture({
    subcommand: "model",
    manageGuild: true,
  });
  const totals = {
    ...EMPTY_STATS.totals,
    requests: 2,
    stopped: 1,
    incompleteInterrupted: 1,
    incompleteCompleted: 1,
    unknownCost: 2,
  };
  const models = Array.from({ length: 50 }, (_, index) => ({
    ...totals,
    model: `provider/model-${index}`,
  }));
  getStats.mockReturnValueOnce({ ...EMPTY_STATS, totals, models });
  await createStatsHandler(settings, { getStats })(interaction);
  const replies = [...reply.mock.calls, ...followUp.mock.calls].map(([payload]) => payload);
  expect(replies.length).toBeGreaterThan(1);
  const combined = replies.map((payload) => text(payload)).join("\n");
  expect(combined.match(/### provider\/model-\d+/g)).toHaveLength(50);
  expect(combined).toContain("停止率 50%");
  for (const payload of replies) {
    expect(payload.flags).toBe(MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
  }
});

test.each([
  [1, 2, 4],
  [0, 0, 1],
])(
  "reports exclusions separately with %d stops, %d failures, and %d incomplete completed replies",
  async (stopped, failed, incompleteCompleted) => {
    const { interaction, settings, getStats, reply } = fixture();
    getStats.mockReturnValueOnce({
      ...EMPTY_STATS,
      totals: {
        ...EMPTY_STATS.totals,
        requests: stopped + failed + incompleteCompleted + 1,
        stopped,
        failed,
        incompleteInterrupted: stopped + failed,
        incompleteCompleted,
      },
    });
    await createStatsHandler(settings, { getStats })(interaction);
    expect(text(reply.mock.calls[0]?.[0])).toContain(
      `停止・失敗 ${stopped + failed} 件と報告が不完全な完了分 ${incompleteCompleted} 件は、トークンとコストの合計に含みません。`,
    );
  },
);

test.each([1, 0])("counts only failures excluded from totals (%d excluded)", async (excluded) => {
  const db = new Database(":memory:");
  try {
    applyMigrations(db);
    const repository = new UsageRepository(db);
    const failure = {
      guildId: "guild",
      userId: "self",
      channelId: "channel",
      source: "cron",
      model: "model-a",
      outcome: "failed",
      keySource: "guild",
      latencyMs: 100,
    } as const;
    repository.insert({
      ...failure,
      usageComplete: true,
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.125 },
    });
    if (excluded) {
      repository.insert({ ...failure, usageComplete: false, usage: undefined });
    }
    const { interaction, settings, reply } = fixture();
    await createStatsHandler(settings, new StatsService(repository))(interaction);
    const output = text(reply.mock.calls[0]?.[0]);
    expect(output).toContain(
      `リクエスト数 **${1 + excluded} 件**（停止 0 件、失敗 ${1 + excluded} 件）`,
    );
    expect(output).toContain("トークン数 入力 100 / 出力 20 / 合計 120");
    expect(output).toContain("推定コスト **0.125 USD**");
    if (excluded) {
      expect(output).toContain(
        "停止・失敗 1 件と報告が不完全な完了分 0 件は、トークンとコストの合計に含みません。",
      );
    } else {
      expect(output).not.toContain("停止・失敗");
    }
  } finally {
    db.close();
  }
});
