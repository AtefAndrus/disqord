import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ContainerBuilder,
  type MessageContextMenuCommandInteraction,
  MessageFlags,
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { ReplyRecord } from "../../db/repositories/replyRecord";
import { REPLY_REPORT_REASONS, type ReplyReportReason } from "../../db/repositories/replyReport";
import { DiscordRestBudget } from "../../services/discordMessageReader";
import {
  type ConversationAccess,
  reauthorizeConversationAccess,
} from "../../services/messageAuthorization";
import type { IReplyRecordService } from "../../services/replyRecordService";
import {
  type IReplyReportService,
  REPORT_CONTEXT_MESSAGES,
  REPORT_RETENTION_DAYS,
} from "../../services/replyReportService";
import {
  buildErrorContainer,
  buildSuccessNoticeContainer,
  toNoticeEditPayload,
} from "../../utils/chatContainerBuilder";
import { logger } from "../../utils/logger";
import { REPORT_REPLY_COMMAND_NAME } from "../commands/reportReply";

export const REPORT_REPLY_PREFIX = "report:";
const REASON_PREFIX = `${REPORT_REPLY_PREFIX}reason:`;
const CANCEL_PREFIX = `${REPORT_REPLY_PREFIX}cancel:`;

export type ReportReplyInteraction =
  | MessageContextMenuCommandInteraction
  | StringSelectMenuInteraction
  | ButtonInteraction;

const REASON_LABELS: Record<ReplyReportReason, string> = {
  wrong_facts: "事実の誤り",
  off_target: "頼んだことに答えていない",
  interruption: "呼んでいないのに割り込んだ",
  slow: "返答が遅い",
  error: "エラーや表示の崩れ",
  other: "その他",
};

const NOT_REPORTABLE =
  "この発言は報告できません。報告できるのは、すべてのページの記録が残っている Bot の返答だけです。エラーの通知、定期実行の投稿、「解説する」の解説は対象外です。";
/** A check that takes longer than this fails instead of saving a report on an old answer. */
const ACCESS_TIMEOUT_MS = 60_000;
const RETRY_LATER = "少し待ってからもう一度お試しください。";

export function buildReportPanel(triggerMsgId: string): ContainerBuilder {
  return buildSuccessNoticeContainer(
    [
      "この返答で困った点を選んでください。選ぶとすぐに報告されます。",
      "",
      `- 報告すると、Bot の運営者が内容を確認するために、この返答と、その前と後のそれぞれ ${REPORT_CONTEXT_MESSAGES} 件の発言（ほかの人の発言を含む）を読むことがあります。`,
      "- 運営者が読んだ発言の本文は、Bot に保存しません。",
      `- 報告の記録（返答の ID、あなたのユーザー ID、理由、時刻）は、${REPORT_RETENTION_DAYS} 日を過ぎると運営者も読めなくなり、その後、1 日 1 回の処理で削除します。`,
      "- 報告とは別に、Bot は返答の ID やモデルなどの記録を、チャンネルが削除されるか Bot がサーバーから外れるまで保存しています。ログには報告の番号と理由が残り、どちらにも上の日数の期限はありません。",
    ].join("\n"),
    REPORT_REPLY_COMMAND_NAME,
  ).addActionRowComponents(
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`${REASON_PREFIX}${triggerMsgId}`)
        .setPlaceholder("理由を選んで報告する")
        .addOptions(
          REPLY_REPORT_REASONS.map((reason) => ({ label: REASON_LABELS[reason], value: reason })),
        ),
    ),
  );
}

export function buildReportedNotice(
  triggerMsgId: string,
  reason: ReplyReportReason,
): ContainerBuilder {
  return buildSuccessNoticeContainer(
    `理由「${REASON_LABELS[reason]}」で報告しました。\nもう一度「${REPORT_REPLY_COMMAND_NAME}」を開いて理由を選ぶと、理由を変えられます。`,
    REPORT_REPLY_COMMAND_NAME,
  ).addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${CANCEL_PREFIX}${triggerMsgId}`)
        .setLabel("報告を取り消す")
        .setStyle(ButtonStyle.Secondary),
    ),
  );
}

export function createReportReplyHandler(
  replyRecordService: Pick<IReplyRecordService, "findByPage" | "findByTrigger">,
  replyReportService: Pick<IReplyReportService, "confirmPages" | "report" | "cancel">,
): (interaction: ReportReplyInteraction) => Promise<void> {
  /** Reasons chosen but not saved yet, for a withdrawal from another panel to reach. */
  const choosing = new Set<{ triggerMsgId: string; userId: string; withdrawn: boolean }>();

  /** Why this member cannot report the reply now, or null. Opening the menu and choosing a reason both ask. */
  const refusal = async (
    interaction: MessageContextMenuCommandInteraction | StringSelectMenuInteraction,
    record: ReplyRecord | null,
  ): Promise<string | null> => {
    if (
      !record ||
      record.guildId !== interaction.guildId ||
      record.channelId !== interaction.channelId
    )
      return NOT_REPORTABLE;
    // The model is recorded, and pages stop being removed, once the reply is finalized.
    if (record.status === "pending")
      return "この返答はまだ生成中です。生成が終わってからもう一度報告してください。";
    const { guild } = interaction;
    let access = "failed" as ConversationAccess;
    const pages = await replyReportService.confirmPages(record, async () => {
      if (!guild) return;
      // The cached member and the one in the interaction keep a role removed since, because the
      // bot has no GuildMembers intent.
      access = await reauthorizeConversationAccess(
        {
          guild,
          author: interaction.user,
          channelId: record.channelId,
          client: interaction.client,
        },
        new DiscordRestBudget(),
        AbortSignal.timeout(ACCESS_TIMEOUT_MS),
      );
    });
    if (pages === "deleted") return "この返答は削除されているので、報告できません。";
    if (pages === "incomplete") return NOT_REPORTABLE;
    if (pages === "unconfirmed") return `この返答を Discord で確認できませんでした。${RETRY_LATER}`;
    if (access === "denied")
      return "報告には、あなたと Bot の両方に、このチャンネルのメッセージ履歴を読む権限が必要です。";
    if (access !== "allowed")
      return `このチャンネルを読む権限を確認できませんでした。${RETRY_LATER}`;
    return null;
  };

  const respond = async (
    interaction: ReportReplyInteraction,
    choice: { withdrawn: boolean },
  ): Promise<ContainerBuilder> => {
    if (interaction.isButton()) {
      const triggerMsgId = interaction.customId.slice(CANCEL_PREFIX.length);
      for (const choice of choosing)
        if (choice.triggerMsgId === triggerMsgId && choice.userId === interaction.user.id)
          choice.withdrawn = true;
      replyReportService.cancel(triggerMsgId, interaction.user.id);
      return buildSuccessNoticeContainer(
        "報告を取り消し、記録を削除しました。",
        REPORT_REPLY_COMMAND_NAME,
      );
    }
    const record = interaction.isMessageContextMenuCommand()
      ? replyRecordService.findByPage(interaction.targetMessage.id)
      : replyRecordService.findByTrigger(interaction.customId.slice(REASON_PREFIX.length));
    const refused = await refusal(interaction, record);
    if (refused !== null || !record) return buildErrorContainer(refused ?? NOT_REPORTABLE);
    if (interaction.isMessageContextMenuCommand()) return buildReportPanel(record.triggerMsgId);
    const reason = REPLY_REPORT_REASONS.find((value) => value === interaction.values[0]);
    if (!reason) return buildErrorContainer("理由を読み取れませんでした。");
    if (choice.withdrawn)
      return buildErrorContainer(
        `この返答の報告を取り消したので、選んだ理由は報告しませんでした。報告するときは、もう一度「${REPORT_REPLY_COMMAND_NAME}」を開いてください。`,
      );
    replyReportService.report(record.triggerMsgId, interaction.user.id, reason);
    return buildReportedNotice(record.triggerMsgId, reason);
  };

  return async (interaction: ReportReplyInteraction): Promise<void> => {
    const choice = {
      triggerMsgId: interaction.isStringSelectMenu()
        ? interaction.customId.slice(REASON_PREFIX.length)
        : "",
      userId: interaction.user.id,
      withdrawn: false,
    };
    if (interaction.isStringSelectMenu()) choosing.add(choice);
    let container: ContainerBuilder;
    try {
      if (interaction.isMessageContextMenuCommand())
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      else await interaction.deferUpdate();
      try {
        container = await respond(interaction, choice);
      } catch (error) {
        logger.error("Reply report failed", { error });
        container = buildErrorContainer(`報告を処理できませんでした。${RETRY_LATER}`);
      }
    } finally {
      choosing.delete(choice);
    }
    await interaction.editReply(toNoticeEditPayload(container));
  };
}
