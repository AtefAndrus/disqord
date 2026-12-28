import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
} from "discord.js";
import type { GuildSettings } from "../types";
import { EmbedColors } from "../types/embed";
import type { ScopedSettings } from "../types/settings";
import { getChannelResponseMode } from "./autoReplyChannel";
import { type HiddenSwitches, isSwitchEffective, visibleSwitches } from "./configPanel";

export type GuildPayer = "guild" | "unreadable" | "default" | "none";

interface StatusMessageData {
  version: string;
  guild?: {
    settings: GuildSettings;
    channelId: string;
    parentChannelId?: string | null;
    payer: GuildPayer;
    channelOverride?: ScopedSettings;
    hiddenSwitches?: HiddenSwitches;
    defaultImageModel?: string;
  };
}

const PAYER_TEXT: Record<GuildPayer, string> = {
  guild: "サーバーの接続",
  unreadable: "サーバーの接続（キーを読み取れません。管理者が接続し直してください）",
  default: "Bot の既定のキー",
  none: "なし（接続が必要）",
};

const PERSONAL_BILLING_NOTE =
  "自分の OpenRouter アカウントを接続した人は、Bot への直接のメンションや Bot の発言への通知付きの返信（ロールへのメンションを添えていても）に対する返答の料金を、自分のクレジットで支払います。";

function describeResponse({
  settings,
  channelId,
  parentChannelId,
  payer,
}: NonNullable<StatusMessageData["guild"]>): string {
  const mode = getChannelResponseMode(settings, channelId, parentChannelId);
  if (mode === "blocked") return "応答しない";
  if (mode === "mention-only") return "メンションだけ";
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
    const { settings, payer, channelOverride } = guild;
    const defaultImageModel = guild.defaultImageModel;
    const showImageModel = defaultImageModel !== undefined && settings.imageGenerationEnabled;
    const features = visibleSwitches(guild.hiddenSwitches)
      .filter(([, { field }]) => field !== "cronEnabled" && settings[field])
      .map(([key, { field, label }]) => {
        if (
          (field === "replyGateEnabled" || field === "transcriptionEnabled") &&
          settings.freeModelsOnly
        )
          return `${label}（無料モデル限定のため停止中）`;
        return isSwitchEffective(key, settings)
          ? label
          : `${label}（コード実行が無効のため停止中）`;
      });
    container.addTextDisplayComponents((text) =>
      text.setContent(`**サーバーのモデル**\n\`${settings.defaultModel}\``),
    );
    if (showImageModel) {
      container.addTextDisplayComponents((text) =>
        text.setContent(
          `**サーバーの画像生成のモデル**\n\`${settings.imageModel ?? defaultImageModel}\``,
        ),
      );
    }
    container.addTextDisplayComponents(
      (text) => text.setContent(`**このチャンネルでの応答**\n${describeResponse(guild)}`),
      (text) =>
        text.setContent(
          `**サーバー側の支払い先**\n${PAYER_TEXT[payer]}\n-# ${PERSONAL_BILLING_NOTE}`,
        ),
      (text) => text.setContent(`**オンになっている機能**\n${features.join("、") || "なし"}`),
      (text) => text.setContent(`**定期実行**\n${settings.cronEnabled ? "有効" : "無効"}`),
    );
    if (
      channelOverride &&
      (channelOverride.model !== null ||
        channelOverride.llmParams !== null ||
        channelOverride.systemPrompt !== null ||
        (showImageModel && channelOverride.imageModel !== null))
    ) {
      container.addTextDisplayComponents((text) =>
        text.setContent(
          [
            "**このチャンネルの上書き**",
            `モデル ${channelOverride.model ? `\`${channelOverride.model}\`` : "継承"}`,
            ...(showImageModel
              ? [
                  `画像生成のモデル ${
                    channelOverride.imageModel !== null
                      ? `\`${channelOverride.imageModel}\``
                      : "継承"
                  }`,
                ]
              : []),
            `LLM パラメータ ${channelOverride.llmParams === null ? "なし" : "あり"}`,
            `システムプロンプト ${channelOverride.systemPrompt === null ? "なし" : "あり"}`,
          ].join("\n"),
        ),
      );
    }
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
