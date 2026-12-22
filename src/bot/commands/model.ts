import { InteractionContextType, SlashCommandBuilder } from "discord.js";

export const modelCommand = new SlashCommandBuilder()
  .setName("model")
  .setDescription("モデルを表示または変更する")
  .setContexts(InteractionContextType.Guild)
  .addStringOption((option) =>
    option.setName("model").setDescription("変更先の OpenRouter モデル ID").setAutocomplete(true),
  )
  .addStringOption((option) =>
    option
      .setName("scope")
      .setDescription("変更する範囲（既定はサーバー）")
      .addChoices(
        { name: "サーバー", value: "guild" },
        { name: "このチャンネル", value: "channel" },
        { name: "自分", value: "user" },
      ),
  );
