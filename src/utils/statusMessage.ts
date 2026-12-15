import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
} from "discord.js";
import type { GuildSettings } from "../types";
import { EmbedColors } from "../types/embed";
import { isAutoReplyChannel } from "./autoReplyChannel";
import { CONFIG_SWITCHES, USER_PAYER_DESCRIPTION } from "./configPanel";

export type GuildPayer = "guild" | "unreadable" | "default" | "none";

interface StatusMessageData {
  version: string;
  guild?: {
    settings: GuildSettings;
    channelId: string;
    parentChannelId?: string | null;
    payer: GuildPayer;
  };
}

const PAYER_TEXT: Record<GuildPayer, string> = {
  guild: "サーバーの接続",
  unreadable: "サーバーの接続（キーを読み取れません。管理者が接続し直してください）",
  default: "Bot の既定のキー",
  none: "なし（接続が必要）",
};

function describeResponse({
  settings,
  channelId,
  parentChannelId,
  payer,
}: NonNullable<StatusMessageData["guild"]>): string {
  if (
    settings.allowedChannels &&
    !isAutoReplyChannel(settings.allowedChannels, channelId, parentChannelId)
  )
    return "応答しない";
  if (!isAutoReplyChannel(settings.autoReplyChannels, channelId, parentChannelId))
    return "メンションだけ";
  return payer === "none" || payer === "unreadable"
    ? "自動応答（支払い先が無いため、今は返答しない）"
    : "自動応答";
}

export function buildStatusMessage(data: StatusMessageData): {
  components: ContainerBuilder[];
  flags: MessageFlags.IsComponentsV2;
  allowedMentions: { parse: [] };
} {
  const container = new ContainerBuilder()
    .setAccentColor(EmbedColors.BLURPLE)
    .addTextDisplayComponents((text) =>
      text.setContent(`## ステータス\n**バージョン** v${data.version}`),
    );
  const guild = data.guild;
  if (guild) {
    const { settings, payer } = guild;
    const features = Object.values(CONFIG_SWITCHES)
      .filter(({ field }) => field !== "cronEnabled" && settings[field])
      .map(({ field, label }) =>
        field === "replyGateEnabled" && settings.freeModelsOnly
          ? `${label}（無料モデル限定のため停止中）`
          : label,
      );
    container.addTextDisplayComponents(
      (text) => text.setContent(`**このチャンネルで使うモデル**\n\`${settings.defaultModel}\``),
      (text) => text.setContent(`**このチャンネルでの応答**\n${describeResponse(guild)}`),
      (text) =>
        text.setContent(
          `**サーバー側の支払い先**\n${PAYER_TEXT[payer]}\n-# ${USER_PAYER_DESCRIPTION}`,
        ),
      (text) => text.setContent(`**オンになっている機能**\n${features.join("、") || "なし"}`),
      (text) => text.setContent(`**定期実行**\n${settings.cronEnabled ? "有効" : "無効"}`),
    );
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId("cfg:open")
          .setLabel("設定を開く")
          .setStyle(ButtonStyle.Secondary),
      ),
    );
  }
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}
