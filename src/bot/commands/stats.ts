import {
  type ChatInputCommandInteraction,
  type ContainerBuilder,
  escapeMarkdown,
  InteractionContextType,
  SlashCommandBuilder,
  type SlashCommandStringOption,
} from "discord.js";
import type { UsageTotals } from "../../db/repositories/usageRepository";
import {
  canManageGuildSettings,
  settingsActorFromInteraction,
} from "../../services/settingsAuthorization";
import type { ISettingsService } from "../../services/settingsService";
import type {
  StatsPeriod,
  StatsScope,
  StatsService,
  UsageStats,
} from "../../services/statsService";
import {
  buildErrorContainer,
  buildSuccessNoticeContainer,
  splitTextIntoMessages,
  toNoticePayload,
  ZERO_TEXT_BUDGET,
} from "../../utils/chatContainerBuilder";

const PERIODS: ReadonlyArray<{ name: string; value: StatsPeriod }> = [
  { name: "今日（日本時間）", value: "today" },
  { name: "過去7日間", value: "week" },
  { name: "過去30日間", value: "month" },
  { name: "全期間", value: "all" },
];

function periodOption(option: SlashCommandStringOption): SlashCommandStringOption {
  return option
    .setName("period")
    .setDescription("集計期間（既定は過去30日間）")
    .addChoices(...PERIODS);
}

export const statsCommand = new SlashCommandBuilder()
  .setName("stats")
  .setDescription("応答の使用量とコストを表示する")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub
      .setName("user")
      .setDescription("自分または指定したメンバーの使用統計を表示する")
      .addUserOption((option) =>
        option.setName("user").setDescription("集計するメンバー（既定は自分）"),
      )
      .addStringOption(periodOption),
  )
  .addSubcommand((sub) =>
    sub
      .setName("server")
      .setDescription("サーバー全体の使用統計を表示する")
      .addStringOption(periodOption),
  )
  .addSubcommand((sub) =>
    sub
      .setName("model")
      .setDescription("モデル別の使用統計を表示する")
      .addStringOption((option) =>
        option.setName("model").setDescription("モデル ID（省略すると全モデルを比較）"),
      )
      .addStringOption(periodOption),
  );

const NUMBER = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 });
const COST = new Intl.NumberFormat("ja-JP", { maximumSignificantDigits: 6 });

function count(value: number | null): string {
  return value === null ? "不明" : NUMBER.format(value);
}

function formatTotals(totals: UsageTotals): string[] {
  const { requests, stopped, failed, incompleteCompleted, cost, unknownCost, averageLatencyMs } =
    totals;
  const { incompleteInterrupted } = totals;
  return [
    `リクエスト数 **${count(requests)} 件**（停止 ${count(stopped)} 件、失敗 ${count(failed)} 件）`,
    `トークン数 入力 ${count(totals.promptTokens)} / 出力 ${count(totals.completionTokens)} / 合計 ${count(totals.totalTokens)}`,
    `推定コスト **${cost === null ? "不明" : `${COST.format(cost)} USD`}**（コスト不明 ${count(unknownCost)} 件）`,
    `平均応答時間 ${averageLatencyMs === null ? "不明" : `${count(averageLatencyMs)} ms`}`,
    `停止率 ${count((stopped / requests) * 100)}%`,
    ...(incompleteInterrupted + incompleteCompleted > 0
      ? [
          `停止・失敗 ${count(incompleteInterrupted)} 件と報告が不完全な完了分 ${count(incompleteCompleted)} 件は、トークンとコストの合計に含みません。`,
        ]
      : []),
  ];
}

function modelLabel(model: string): string {
  return escapeMarkdown(model.replace(/[\r\n]/g, " "));
}

export function buildStatsContainers(
  stats: UsageStats,
  scope: StatsScope,
  period: StatsPeriod,
): ContainerBuilder[] {
  const periodLabel = PERIODS.find((item) => item.value === period)?.name;
  const target =
    scope.type === "server"
      ? "サーバー全体"
      : scope.type === "user"
        ? `<@${scope.userId}>`
        : scope.model === undefined
          ? "全モデル"
          : modelLabel(scope.model);
  const lines = [`## 使用統計\n${target}｜${periodLabel}`];
  if (stats.totals.requests === 0) {
    lines.push("この期間の使用記録はありません。");
  } else {
    lines.push(formatTotals(stats.totals).join("\n"));
    if (stats.topModels.length > 0)
      lines.push(
        "**上位モデル**\n" +
          stats.topModels
            .map(({ id, requests }) => `- ${modelLabel(id)} ${count(requests)} 件`)
            .join("\n"),
      );
    if (stats.topUsers.length > 0)
      lines.push(
        "**上位メンバー**\n" +
          stats.topUsers.map(({ id, requests }) => `- <@${id}> ${count(requests)} 件`).join("\n"),
      );
    for (const item of stats.models) {
      lines.push([`### ${modelLabel(item.model)}`, ...formatTotals(item)].join("\n"));
    }
  }
  return splitTextIntoMessages(lines.join("\n\n"), ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET).map((page) =>
    buildSuccessNoticeContainer(page),
  );
}

export function createStatsHandler(
  settingsService: ISettingsService,
  statsService: Pick<StatsService, "getStats">,
): (interaction: ChatInputCommandInteraction) => Promise<void> {
  return async (interaction): Promise<void> => {
    const { guildId } = interaction;
    if (!guildId) {
      await interaction.reply(
        toNoticePayload(buildErrorContainer("このコマンドはサーバー内でのみ使用できます。"), true),
      );
      return;
    }
    const subcommand = interaction.options.getSubcommand();
    let scope: StatsScope;
    switch (subcommand) {
      case "user":
        scope = {
          type: "user",
          userId: interaction.options.getUser("user")?.id ?? interaction.user.id,
        };
        break;
      case "model":
        scope = { type: "model", model: interaction.options.getString("model") ?? undefined };
        break;
      case "server":
        scope = { type: "server" };
        break;
      default:
        return;
    }

    if (scope.type !== "user" || scope.userId !== interaction.user.id) {
      const settings = await settingsService.getGuildSettings(guildId);
      if (!canManageGuildSettings(settingsActorFromInteraction(interaction), settings)) {
        const permission = settings.adminRoleId
          ? `「サーバーの管理」権限か <@&${settings.adminRoleId}> ロール`
          : "「サーバーの管理」権限";
        await interaction.reply(
          toNoticePayload(buildErrorContainer(`この統計の閲覧には${permission}が必要です。`), true),
        );
        return;
      }
    }

    const periodInput = interaction.options.getString("period");
    const period = PERIODS.find((item) => item.value === periodInput)?.value ?? "month";
    const containers = buildStatsContainers(
      statsService.getStats(guildId, scope, period),
      scope,
      period,
    );
    const [first, ...rest] = containers;
    if (!first) return;
    await interaction.reply(toNoticePayload(first, true));
    for (const page of rest) await interaction.followUp(toNoticePayload(page, true));
  };
}
