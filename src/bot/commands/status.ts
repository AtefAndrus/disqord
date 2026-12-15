import { InteractionContextType, SlashCommandBuilder } from "discord.js";

export const statusCommand = new SlashCommandBuilder()
  .setName("status")
  .setDescription("このチャンネルでの Bot の動きを確認する")
  .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM);
