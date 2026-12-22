import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ContainerBuilder,
  type MessageContextMenuCommandInteraction,
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
} from "discord.js";
import { REPLY_REPORT_REASONS, type ReplyReportReason } from "../../db/repositories/replyReport";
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
  toNoticePayload,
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
  "この発言は報告できません。報告できるのは、記録のある Bot の返答だけです。エラーの通知、定期実行の投稿、「解説する」の解説は対象外です。";

export function buildReportPanel(triggerMsgId: string): ContainerBuilder {
  return buildSuccessNoticeContainer(
    [
      "この返答で困った点を選んでください。選ぶとすぐに報告されます。",
      "",
      `- 報告すると、Bot の運営者が内容を確認するために、この返答と、その前と後のそれぞれ ${REPORT_CONTEXT_MESSAGES} 件の発言（ほかの人の発言を含む）を読むことがあります。`,
      "- 運営者が読んだ発言の本文は、Bot に保存しません。",
      `- 保存するのは、返答の ID、あなたのユーザー ID、理由、時刻、返答したモデルです。${REPORT_RETENTION_DAYS} 日で自動的に消えます。`,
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
  replyReportService: Pick<IReplyReportService, "report" | "cancel">,
): (interaction: ReportReplyInteraction) => Promise<void> {
  const respond = (interaction: ReportReplyInteraction): ContainerBuilder => {
    if (interaction.isButton()) {
      const triggerMsgId = interaction.customId.slice(CANCEL_PREFIX.length);
      replyReportService.cancel(triggerMsgId, interaction.user.id);
      return buildSuccessNoticeContainer(
        "報告を取り消し、記録を削除しました。",
        REPORT_REPLY_COMMAND_NAME,
      );
    }
    const record = interaction.isMessageContextMenuCommand()
      ? replyRecordService.findByPage(interaction.targetMessage.id)
      : replyRecordService.findByTrigger(interaction.customId.slice(REASON_PREFIX.length));
    if (
      !record ||
      record.guildId !== interaction.guildId ||
      record.channelId !== interaction.channelId
    )
      return buildErrorContainer(NOT_REPORTABLE);
    // The model is recorded, and pages stop being removed, once the reply is finalized.
    if (record.status === "pending")
      return buildErrorContainer(
        "この返答はまだ生成中です。生成が終わってからもう一度報告してください。",
      );
    if (interaction.isMessageContextMenuCommand()) return buildReportPanel(record.triggerMsgId);
    const reason = REPLY_REPORT_REASONS.find((value) => value === interaction.values[0]);
    if (!reason) return buildErrorContainer("理由を読み取れませんでした。");
    replyReportService.report(record.triggerMsgId, interaction.user.id, reason);
    return buildReportedNotice(record.triggerMsgId, reason);
  };

  return async (interaction: ReportReplyInteraction): Promise<void> => {
    let container: ContainerBuilder;
    try {
      container = respond(interaction);
    } catch (error) {
      logger.error("Reply report failed", { error });
      container = buildErrorContainer(
        "報告を処理できませんでした。少し待ってからもう一度お試しください。",
      );
    }
    if (interaction.isMessageContextMenuCommand())
      await interaction.reply(toNoticePayload(container, true));
    else await interaction.update(toNoticeEditPayload(container));
  };
}
