import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { MessageId } from "../types";

export function stopButtonCustomId(messageId: MessageId): string {
  return `stop_response_${messageId}`;
}

/**
 * 停止ボタン（単独 ButtonBuilder）を生成する。
 * Components V2 の Section accessory として使用するため ActionRow ではなく単独で返す。
 */
export function createStopButton(messageId: MessageId): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(stopButtonCustomId(messageId))
    .setLabel("停止")
    .setStyle(ButtonStyle.Danger)
    .setEmoji("🛑");
}

export const REGENERATE_BUTTON_PREFIX = "regenerate_response_";

export function createRegenerateRow(messageId: MessageId): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${REGENERATE_BUTTON_PREFIX}${messageId}`)
      .setLabel("再生成")
      .setStyle(ButtonStyle.Secondary)
      .setEmoji("🔄"),
  );
}
