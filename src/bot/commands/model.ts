import { InteractionContextType, SlashCommandBuilder } from "discord.js";

export const modelCommand = new SlashCommandBuilder()
  .setName("model")
  .setDescription("サーバーの既定のモデルを表示または変更する")
  .setContexts(InteractionContextType.Guild)
  .addStringOption((option) =>
    option.setName("model").setDescription("変更先の OpenRouter モデル ID").setAutocomplete(true),
  );
