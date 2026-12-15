import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  InteractionContextType,
  type Message,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import type { IConversationBoundaryRepository } from "../../db/repositories/conversationBoundary";
import type { ISettingsService } from "../../services/settingsService";
import { logger } from "../../utils/logger";

export const REMOVE_BOUNDARY_PREFIX = "newtopic:remove:";

export const newtopicCommand = new SlashCommandBuilder()
  .setName("newtopic")
  .setDescription("このチャンネルの会話に区切りを置く")
  .setContexts(InteractionContextType.Guild);

const SETUP_FAILED = "会話に区切りを置けませんでした。";

async function deleteMessage(message: Message): Promise<void> {
  try {
    await message.delete();
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status !== 404) throw error;
  }
}

async function discardSetupMessage(message: Message): Promise<void> {
  try {
    await deleteMessage(message);
  } catch (error) {
    logger.warn("Could not delete unfinished conversation boundary", { error, id: message.id });
    try {
      await message.edit({ content: SETUP_FAILED, components: [] });
    } catch (editError) {
      logger.warn("Could not mark conversation boundary as failed", {
        error: editError,
        id: message.id,
      });
    }
  }
}

export async function placeConversationBoundary(
  interaction: ChatInputCommandInteraction,
  settings: ISettingsService,
  boundaries: IConversationBoundaryRepository,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { channel, guildId } = interaction;
  if (!guildId || !channel?.isSendable()) {
    await interaction.editReply("このチャンネルでは会話に区切りを置けません。");
    return;
  }
  const sendPermission = channel.isThread()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  if (!interaction.memberPermissions?.has(sendPermission)) {
    await interaction.editReply(
      "会話に区切りを置くには、このチャンネルで発言できる必要があります。",
    );
    return;
  }
  let reply = SETUP_FAILED;
  try {
    if (!(await settings.getGuildSettings(guildId)).historyEnabled) {
      reply = "このサーバーでは会話履歴が無効です。区切りを使うには会話履歴を有効にしてください。";
    } else {
      const message = await channel.send("会話の区切りを設定中です。");
      try {
        boundaries.create({
          messageId: message.id,
          guildId,
          channelId: channel.id,
          createdBy: interaction.user.id,
          createdAt: Date.now(),
        });
      } catch (error) {
        await discardSetupMessage(message);
        throw error;
      }
      try {
        const remove = new ButtonBuilder()
          .setCustomId(`${REMOVE_BOUNDARY_PREFIX}${message.id}`)
          .setLabel("区切りを解除")
          .setStyle(ButtonStyle.Secondary);
        await message.edit({
          content: "会話に区切りを置きました。これより前の会話は必要なときだけ読み返します。",
          components: [new ActionRowBuilder<ButtonBuilder>().addComponents(remove)],
        });
        reply = "このチャンネルの会話に区切りを置きました。";
      } catch (error) {
        try {
          boundaries.deleteByMessage(message.id);
          await discardSetupMessage(message);
        } catch (rollbackError) {
          logger.error("Could not roll back conversation boundary", {
            error: rollbackError,
            id: message.id,
          });
          reply =
            "区切りは有効ですが、表示を更新できませんでした。解除するには、メッセージを管理できる人が区切りの投稿を削除してください。";
        }
        throw error;
      }
    }
  } catch (error) {
    logger.error("Could not set conversation boundary", { error, channelId: channel.id });
  }
  await interaction.editReply(reply);
}

export async function removeConversationBoundary(
  interaction: ButtonInteraction,
  boundaries: IConversationBoundaryRepository,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { message, channelId, guildId } = interaction;
  const messageId = interaction.customId.slice(REMOVE_BOUNDARY_PREFIX.length);
  if (!guildId || messageId !== message.id) {
    await interaction.editReply("この投稿からは区切りを解除できません。");
    return;
  }
  let reply: string;
  try {
    const boundary = boundaries.findByMessage(messageId);
    if (!boundary) {
      reply = "この区切りはすでに無効です。";
      try {
        await deleteMessage(message);
      } catch (error) {
        logger.warn("Could not delete inactive conversation boundary", { error, messageId });
      }
    } else if (boundary.channelId !== channelId || boundary.guildId !== guildId) {
      reply = "この投稿からは区切りを解除できません。";
    } else if (
      boundary.createdBy !== interaction.user.id &&
      !interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)
    ) {
      reply = "区切りを置いた本人か、メッセージの管理権限を持つ人が解除できます。";
    } else {
      await deleteMessage(message);
      boundaries.deleteByMessage(messageId);
      reply = "会話の区切りを解除しました。";
    }
  } catch (error) {
    logger.error("Could not remove conversation boundary", { error, channelId, messageId });
    reply = "会話の区切りを解除できませんでした。";
  }
  await interaction.editReply(reply);
}
