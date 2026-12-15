import { InteractionContextType, SlashCommandBuilder } from "discord.js";

export const configCommand = new SlashCommandBuilder()
  .setName("config")
  .setContexts(InteractionContextType.Guild)
  .setDescription("設定パネルを開く");
