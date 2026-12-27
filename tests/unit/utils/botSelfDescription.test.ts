import { describe, expect, test } from "bun:test";
import { commandDefinitions } from "../../../src/bot/commands";
import { buildBotSelfDescription } from "../../../src/utils/botSelfDescription";
import type { ConfigSwitch } from "../../../src/utils/configPanel";
import { createMockGuildSettings } from "../../helpers/mockFactories";

const commands = commandDefinitions.map((command) => command.toJSON());

describe("buildBotSelfDescription", () => {
  test("identifies the bot and lists features according to their guild settings", () => {
    const settings = createMockGuildSettings({ webSearchEnabled: true, cronEnabled: false });
    const description = buildBotSelfDescription(
      settings,
      { autoReply: "off", supportsTools: true },
      "1.20.1",
      commands,
    );
    const lines = description.split("\n");
    const enabled = lines.find((line) => line.startsWith("このサーバーで有効な機能"));
    const disabled = lines.find((line) => line.startsWith("このサーバーで無効な機能"));

    expect(description).toContain("Discord の Bot「DisQord」v1.20.1");
    expect(description).toContain(
      "OpenRouter 経由で、モデル（test-model:fixture）がこの返答を書いている。",
    );
    expect(enabled).toContain(
      "Web 検索（最新情報を検索し、貼られた URL や検索で見つけたページを読みます。コンテキスト長の短いモデルでは検索だけを行います。検索と読み取りごとに費用が発生します。）",
    );
    expect(enabled).not.toContain("定期実行");
    expect(disabled).toContain("定期実行（登録したプロンプトを指定時刻に実行して投稿します。）");
    expect(disabled).not.toContain("Web 検索");
    expect(lines).toContain(
      "発言に添付された画像、PDF、動画を読める。画像と動画は、その入力に対応するモデルを使っているときだけ読める。",
    );
  });

  test("reports what takes effect, and nothing about switches the deployment hides", () => {
    const describeWith = (hiddenSwitches?: ReadonlySet<ConfigSwitch>): string[] =>
      buildBotSelfDescription(
        createMockGuildSettings({ codeExecutionNetworkEnabled: true }),
        { autoReply: "off", supportsTools: true, hiddenSwitches },
        "1.20.1",
        commands,
      ).split("\n");
    const lines = describeWith();
    const disabled = lines.find((line) => line.startsWith("このサーバーで無効な機能"));
    expect(disabled).toContain("コード実行（");
    expect(disabled).toContain("コード実行からの通信（");
    expect(
      describeWith(new Set(["code_execution", "code_execution_network"])).join("\n"),
    ).not.toContain("コード実行");
  });

  test("distinguishes tools the model cannot use from disabled features", () => {
    const description = buildBotSelfDescription(
      createMockGuildSettings({ discordToolsEnabled: true, cronEnabled: true }),
      { autoReply: "off", supportsTools: false },
      "1.20.1",
      commands,
    );
    const lines = description.split("\n");
    const enabled = lines.find((line) => line.startsWith("このサーバーで有効な機能"));
    const disabled = lines.find((line) => line.startsWith("このサーバーで無効な機能"));
    const unavailable = lines.find((line) =>
      line.startsWith("今のモデルがツールに対応しないため使えない機能"),
    );

    expect(unavailable).toContain("Discord 操作");
    expect(unavailable).toContain("定期実行の提案");
    expect(enabled).not.toContain("Discord 操作");
    expect(enabled).not.toContain("定期実行");
    expect(disabled).not.toContain("Discord 操作");
    expect(disabled).not.toContain("定期実行");
  });

  test("names image generation only where the deployment offers it", () => {
    const describe = (options: { supportsTools: boolean; hidden: boolean }): string =>
      buildBotSelfDescription(
        createMockGuildSettings({ imageGenerationEnabled: true }),
        {
          autoReply: "off",
          supportsTools: options.supportsTools,
          ...(options.hidden && { hiddenSwitches: new Set(["image_generation"] as const) }),
        },
        "1.20.1",
        commands,
      );
    const lineWith = (text: string): string | undefined =>
      text.split("\n").find((line) => line.includes("画像生成"));
    expect(lineWith(describe({ supportsTools: true, hidden: false }))).toStartWith(
      "このサーバーで有効な機能",
    );
    expect(lineWith(describe({ supportsTools: false, hidden: false }))).toStartWith(
      "今のモデルがツールに対応しないため使えない機能",
    );
    expect(lineWith(describe({ supportsTools: true, hidden: true }))).toBeUndefined();
  });

  test.each([
    [{ transcriptionEnabled: true }, "このサーバーで有効な機能"],
    [{ transcriptionEnabled: false }, "このサーバーで無効な機能"],
    [{ transcriptionEnabled: true, freeModelsOnly: true }, "このサーバーで無効な機能"],
  ])("lists transcription as enabled only where audio is transcribed: %j", (settings, heading) => {
    const lines = buildBotSelfDescription(
      createMockGuildSettings(settings),
      { autoReply: "off", supportsTools: true },
      "1.20.1",
      commands,
    )
      .split("\n")
      .filter((line) => line.includes("音声の文字起こし"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(heading);
  });

  test.each([
    [true, true, "このサーバーで有効な機能"],
    [false, true, "このサーバーで無効な機能"],
    [true, false, "今のモデルがツールに対応しないため使えない機能"],
  ])(
    "lists message search by what it needs (history %p, tools %p)",
    (historyEnabled, supportsTools, heading) => {
      const lines = buildBotSelfDescription(
        createMockGuildSettings({ messageSearchEnabled: true, historyEnabled }),
        { autoReply: "off", supportsTools },
        "1.20.1",
        commands,
      ).split("\n");
      const listed = lines.filter((line) => line.includes("メッセージ検索（"));
      expect(listed).toHaveLength(1);
      expect(listed[0]).toStartWith(heading);
    },
  );

  test.each([
    ["off", "このチャンネルでの呼び出しにはメンションが必要"],
    ["available", "メンションの無い発言にも返答する"],
    ["missing-payer", "支払い先が無いため、今はメンションの無い発言には返答しない"],
  ] as const)("describes automatic replies when they are %s", (autoReply, expected) => {
    const description = buildBotSelfDescription(
      createMockGuildSettings(),
      { autoReply, supportsTools: true },
      "1.20.1",
      commands,
    );

    expect(description).toContain("メンションされた発言に返答する。");
    expect(description).toContain(
      "呼び出し方の説明は、利用者に Bot の使い方を問われたときに答えるためのものである。",
    );
    expect(description).toContain(
      "今答えている発言は返答すると判定済みなので、メンションの有無を確認したり、それを理由に返答を断ったりしないこと。",
    );
    expect(description).toContain(expected);
  });

  test("tells of MCP servers only where the deployment allows them", () => {
    const describeWith = (mcpEnabled?: boolean): string =>
      buildBotSelfDescription(
        createMockGuildSettings(),
        // Also false when no feature of the reply needs tools, so it must not be read as the model's.
        { autoReply: "off", supportsTools: false, mcpEnabled },
        "1.20.1",
        commands,
      );
    expect(describeWith(true)).toContain("MCP サーバを登録し");
    expect(describeWith(true)).not.toContain("今のモデル");
    expect(describeWith()).not.toContain("MCP");
  });

  test("lists slash commands and excludes the administrator context menu", () => {
    const description = buildBotSelfDescription(
      createMockGuildSettings(),
      { autoReply: "off", supportsTools: true },
      "1.20.1",
      commands,
    );

    expect(description).toContain("- /help — DisQordの使い方を表示");
    expect(description).toContain("- /model [model]");
    expect(description).not.toContain("LLM 入力を見る");
    expect(description).toContain("ここに無いことは分からないと答え、/help を案内する");
  });
});
