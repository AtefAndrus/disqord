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
  )
  .addStringOption((option) =>
    option
      .setName("kind")
      .setDescription("モデルの用途（既定は会話）")
      .addChoices({ name: "会話", value: "chat" }, { name: "画像生成", value: "image" }),
  );
