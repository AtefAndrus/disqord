import { describe, expect, test } from "bun:test";
import { ComponentType, MessageFlags } from "discord.js";
import { buildStatusMessage } from "../../../src/utils/statusMessage";
import { createMockGuildSettings } from "../../helpers/mockFactories";

function statusText(message: ReturnType<typeof buildStatusMessage>): string {
  return message.components[0]
    .toJSON()
    .components.flatMap((component) =>
      component.type === ComponentType.TextDisplay ? [component.content] : [],
    )
    .join("\n");
}

describe("buildStatusMessage", () => {
  test("shows the selected model, enabled features, and reason the reply gate is paused", () => {
    const settings = createMockGuildSettings({
      defaultModel: "paid/model",
      freeModelsOnly: true,
      replyGateEnabled: true,
      transcriptionEnabled: true,
      showLlmDetails: true,
      webSearchEnabled: false,
      cronEnabled: true,
    });
    const message = buildStatusMessage({
      version: "1.3.2",
      guild: { settings, channelId: "channel", payer: "default" },
    });
    const text = statusText(message);
    expect(text).toContain("v1.3.2");
    expect(text).toContain("paid/model");
    expect(text).toContain("自動応答の取捨選択（無料モデル限定のため停止中）");
    expect(text).toContain("音声の文字起こし（無料モデル限定のため停止中）");
    expect(text).toContain("LLM 詳細表示");
    expect(text).toContain("**定期実行**\n有効");
    expect(text).toContain("**このチャンネルでの応答**\nメンションだけ");
    expect(text).not.toContain("Web 検索");
    expect(text).not.toContain("残額");
    expect(text).not.toContain("モデルキャッシュ");
    const buttons = message.components[0]
      .toJSON()
      .components.flatMap((part) => (part.type === ComponentType.ActionRow ? part.components : []));
    expect(buttons).toEqual([expect.objectContaining({ custom_id: "cfg:open" })]);
    expect(message.flags).toBe(MessageFlags.IsComponentsV2);
    expect(message.allowedMentions).toEqual({ parse: [] });
  });

  test.each([
    { allowed: ["elsewhere"], auto: ["thread"], expected: "応答しない" },
    { allowed: [], auto: ["parent"], expected: "応答しない" },
    { allowed: ["parent"], auto: ["parent"], expected: "自動応答" },
    { allowed: ["parent"], auto: ["thread"], expected: "自動応答" },
    { allowed: ["thread"], auto: ["thread"], expected: "自動応答" },
    { allowed: ["parent"], auto: ["elsewhere"], expected: "メンションだけ" },
  ])("uses both the thread and its parent: $expected", ({ allowed, auto, expected }) => {
    const settings = createMockGuildSettings({
      allowedChannels: [...allowed],
      autoReplyChannels: [...auto],
    });
    const message = buildStatusMessage({
      version: "1.3.2",
      guild: { settings, channelId: "thread", parentChannelId: "parent", payer: "guild" },
    });
    expect(statusText(message)).toContain(`**このチャンネルでの応答**\n${expected}\n`);
  });

  test.each([
    { codeExecutionEnabled: true, expected: "コード実行、コード実行からの通信\n" },
    {
      codeExecutionEnabled: false,
      expected: "コード実行からの通信（コード実行が無効のため停止中）\n",
    },
  ])("shows the network switch with its effect: %j", ({ codeExecutionEnabled, expected }) => {
    const settings = createMockGuildSettings({
      codeExecutionEnabled,
      codeExecutionNetworkEnabled: true,
    });
    const guild = { settings, channelId: "channel", payer: "default" } as const;
    expect(statusText(buildStatusMessage({ version: "1.3.2", guild }))).toContain(expected);
    const hidden = buildStatusMessage({
      version: "1.3.2",
      guild: { ...guild, hiddenSwitches: new Set(["code_execution", "code_execution_network"]) },
    });
    expect(statusText(hidden)).not.toContain("コード実行");
  });

  test("personal billing guidance applies only to members who connected an account", () => {
    const message = buildStatusMessage({
      version: "1.3.2",
      guild: { settings: createMockGuildSettings(), channelId: "channel", payer: "default" },
    });
    const text = statusText(message);
    expect(text).toContain("自分の OpenRouter アカウントを接続した人は");
    expect(text).toContain("Bot への直接のメンション");
    expect(text).toContain("Bot の発言への通知付きの返信");
    expect(text).toContain("自分のクレジットで支払います");
  });

  test("shows the server image model only when enabled and offered by the deployment", () => {
    const status = (
      settings: ReturnType<typeof createMockGuildSettings>,
      defaultImageModel?: string,
    ): string =>
      statusText(
        buildStatusMessage({
          version: "1.3.2",
          guild: {
            settings,
            channelId: "channel",
            payer: "default",
            ...(defaultImageModel === undefined ? {} : { defaultImageModel }),
          },
        }),
      );
    const enabled = createMockGuildSettings({
      imageModel: "guild/image",
      imageGenerationEnabled: true,
    });
    expect(status(enabled, "default/image")).toContain(
      "**サーバーのモデル**\n`test-model:fixture`\n**サーバーの画像生成のモデル**\n`guild/image`",
    );
    expect(
      status(createMockGuildSettings({ imageGenerationEnabled: true }), "default/image"),
    ).toContain("**サーバーの画像生成のモデル**\n`default/image`");
    expect(status(enabled)).not.toContain("**サーバーの画像生成のモデル**");
    expect(
      status(createMockGuildSettings({ imageGenerationEnabled: false }), "default/image"),
    ).not.toContain("**サーバーの画像生成のモデル**");
  });

  test("adds the channel image model override beside the model only with image generation", () => {
    const status = (
      imageGenerationEnabled: boolean,
      imageModel: string | null,
      model: string | null,
      defaultImageModel?: string,
    ): string =>
      statusText(
        buildStatusMessage({
          version: "1.3.2",
          guild: {
            settings: createMockGuildSettings({ imageGenerationEnabled }),
            channelId: "channel",
            payer: "default",
            channelOverride: {
              model,
              imageModel,
              llmParams: null,
              systemPrompt: null,
              version: 1,
            },
            ...(defaultImageModel === undefined ? {} : { defaultImageModel }),
          },
        }),
      );
    const own = status(true, "channel/image", null, "default/image");
    expect(own).toContain(
      "**このチャンネルの上書き**\nモデル 継承\n画像生成のモデル `channel/image`",
    );
    const inherited = status(true, null, "channel/model", "default/image");
    expect(inherited).toContain("モデル `channel/model`\n画像生成のモデル 継承");
    expect(status(false, "channel/image", null, "default/image")).not.toContain(
      "**このチャンネルの上書き**",
    );
    expect(status(true, "channel/image", null)).not.toContain("**このチャンネルの上書き**");
    const withoutImageGeneration = status(false, "channel/image", "channel/model", "default/image");
    expect(withoutImageGeneration).toContain("**このチャンネルの上書き**");
    expect(withoutImageGeneration).not.toContain("画像生成のモデル");
  });

  test("DM shows only the version and has no controls", () => {
    const message = buildStatusMessage({ version: "1.3.2" });
    expect(statusText(message)).toBe("## ステータス\n**バージョン** v1.3.2");
    expect(message.components[0].toJSON().components).toHaveLength(1);
  });
});
