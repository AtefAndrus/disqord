import { describe, expect, test } from "bun:test";
import { commandDefinitions } from "../../../src/bot/commands";
import { buildBotSelfDescription } from "../../../src/utils/botSelfDescription";
import { CONFIG_SWITCHES } from "../../../src/utils/configPanel";
import { createMockGuildSettings } from "../../helpers/mockFactories";

const commands = commandDefinitions.map((command) => command.toJSON());

describe("buildBotSelfDescription", () => {
  test("identifies the bot and lists features according to their guild settings", () => {
    const settings = createMockGuildSettings({ webSearchEnabled: true, cronEnabled: false });
    const description = buildBotSelfDescription(
      settings,
      { channelId: "channel-1" },
      "1.20.1",
      commands,
    );
    const lines = description.split("\n");
    const enabled = lines.find((line) => line.startsWith("このサーバーで有効な機能"));
    const disabled = lines.find((line) => line.startsWith("このサーバーで無効な機能"));

    expect(description).toContain("Discord の Bot「DisQord」v1.20.1");
    expect(description).toContain(`モデル（${settings.defaultModel}）`);
    for (const { field, label, description } of Object.values(CONFIG_SWITCHES)) {
      const feature = `${label}（${description}）`;
      expect(settings[field] ? enabled : disabled).toContain(feature);
      expect(settings[field] ? disabled : enabled).not.toContain(feature);
    }
  });

  test.each([
    { channelId: "auto-channel" },
    { channelId: "thread", parentChannelId: "auto-channel" },
  ])("describes automatic replies in $channelId", (channel) => {
    const settings = createMockGuildSettings({ autoReplyChannels: ["auto-channel"] });
    const auto = buildBotSelfDescription(settings, channel, "1.20.1", commands);
    const mentionOnly = buildBotSelfDescription(
      settings,
      { channelId: "another-channel" },
      "1.20.1",
      commands,
    );

    expect(auto).toContain("メンションされた発言に返答する。");
    expect(auto).toContain("このチャンネルは自動応答の対象");
    expect(mentionOnly).toContain("このチャンネルでの呼び出しにはメンションが必要");
  });

  test("lists slash commands and excludes the administrator context menu", () => {
    const description = buildBotSelfDescription(
      createMockGuildSettings(),
      { channelId: "channel-1" },
      "1.20.1",
      commands,
    );

    expect(description).toContain("- /help — DisQordの使い方を表示");
    expect(description).toContain("- /model set ");
    expect(description).not.toContain("LLM 入力を見る");
    expect(description).toContain("ここに無いことは分からないと答え、/help を案内する");
  });
});
