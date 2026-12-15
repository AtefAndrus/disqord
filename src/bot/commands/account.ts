import { InteractionContextType, SlashCommandBuilder } from "discord.js";

export const accountCommand = new SlashCommandBuilder()
  .setName("account")
  .setDescription("自分の OpenRouter アカウントの接続を管理する")
  .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM);
