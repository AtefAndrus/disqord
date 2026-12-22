import { describe, expect, test } from "bun:test";
import { ComponentType } from "discord.js";
import type { ModelDetails } from "../../../src/services/modelService";
import {
  buildImageModelChangeContainer,
  buildModelChangeContainer,
  buildModelDetailsContainer,
  getOpenRouterModelUrl,
} from "../../../src/utils/modelDetailsContainer";

const details: ModelDetails = {
  id: "google/gemma-4-26b-a4b-it:free",
  name: "Google: Gemma 4 26B A4B (free)",
  contextLength: 128000,
  pricing: { prompt: "0", completion: "0" },
  isFree: true,
  inputModalities: ["text", "image"],
  outputModalities: ["text"],
  supportedParameters: [],
  supportsTools: false,
};

describe("modelDetailsContainer", () => {
  test("model IDからOpenRouterのモデルページURLを生成する", () => {
    expect(getOpenRouterModelUrl(details.id)).toBe(
      "https://openrouter.ai/google/gemma-4-26b-a4b-it%3Afree",
    );
  });

  test("外部URLとして解釈されうるmodel IDもOpenRouter配下のpathに閉じ込める", () => {
    expect(getOpenRouterModelUrl("https://example.com/model")).toBe(
      "https://openrouter.ai/https%3A/example.com/model",
    );
    expect(getOpenRouterModelUrl("//example.com/model")).toBe(
      "https://openrouter.ai/example.com/model",
    );
  });

  test("title linkと5項目、OpenRouter URLをTextDisplayに表示する", () => {
    const url = getOpenRouterModelUrl(details.id);
    const container = buildModelDetailsContainer(details, {
      title: "現在のモデル",
      description: `現在のモデルは \`${details.id}\` です。`,
    }).toJSON();
    const text = container.components.find(
      (component) => component.type === ComponentType.TextDisplay,
    );
    const expectedContent = [
      `## [現在のモデル](${url})`,
      `現在のモデルは \`${details.id}\` です。`,
      [
        `**モデル名** ${details.name}`,
        "**コンテキスト長** 128K (128,000)",
        "**入力価格** 無料",
        "**出力価格** 無料",
        "**対応モダリティ** 入力: text, image / 出力: text",
        `**OpenRouter** <${url}>`,
      ].join("\n"),
    ].join("\n\n");

    expect(container.accent_color).toBeDefined();
    expect(text?.type).toBe(ComponentType.TextDisplay);
    expect(text?.content).toBe(expectedContent);
  });
});

describe("buildImageModelChangeContainer", () => {
  const next = { id: "demo/new", name: "Demo New", price: "$0.007" };
  const content = (...args: Parameters<typeof buildImageModelChangeContainer>): string =>
    JSON.stringify(buildImageModelChangeContainer(...args).toJSON()).replaceAll("\\n", "\n");

  test("shows the models and the prices as a diff, as a chat model's change does", () => {
    expect(content(next, { id: "demo/old", name: "Demo Old", price: "$0.01" }, ["NOTE"])).toContain(
      [
        "## [画像生成のモデル変更](https://openrouter.ai/demo/new)",
        "```diff",
        "- Demo Old",
        "-   demo/old",
        "+ Demo New",
        "+   demo/new",
        "```",
        "OpenRouter で見る: [変更前のモデル](https://openrouter.ai/demo/old) / [変更後のモデル](https://openrouter.ai/demo/new)",
        "### 価格",
        "```diff",
        "  1 枚",
        "- $0.01",
        "+ $0.007",
        "```",
        "",
        "NOTE",
      ].join("\n"),
    );
  });

  test("does not call two unknown prices unchanged, and names a removed model by its id", () => {
    const text = content({ ...next, price: undefined }, { id: "demo/removed" });
    expect(text).toContain("- demo/removed\n+ Demo New");
    expect(text).toContain("  1 枚\n  不明\n");
    expect(text).not.toContain("変更なし");
    expect(content(next, { id: "demo/old", price: "$0.007" })).toContain("$0.007（変更なし）");
  });

  test.each([
    ["the first choice of a scope", null, "に変更しました"],
    ["the same model", { id: "demo/new" }, "変更前と同じ"],
  ])("shows no diff for %s", (_name, previous, text) => {
    const card = content(next, previous);
    expect(card).toContain(text);
    expect(card).toContain("**1 枚の価格** $0.007");
    expect(card).not.toContain("```diff");
  });
});

describe("buildModelChangeContainer", () => {
  const paid: ModelDetails = {
    ...details,
    id: "demo/paid",
    name: "Demo Paid",
    contextLength: 200000,
    pricing: { prompt: "0.000003", completion: "0.000015" },
    isFree: false,
  };
  const content = (previousId: string, previous: ModelDetails | null): string => {
    const [text] = buildModelChangeContainer(paid, previousId, previous).toJSON().components;
    if (text?.type !== ComponentType.TextDisplay) throw new Error("expected a TextDisplay");
    return text.content;
  };

  test("変わった項目を変更前と変更後で並べ、同じ項目は変更なしと表示する", () => {
    const previous = {
      ...paid,
      id: "demo/old",
      name: "Demo Old",
      contextLength: 128000,
      pricing: { prompt: "0.000001", completion: "0.000015" },
    };
    const text = content(previous.id, previous);
    expect(text).toBe(
      [
        "## [モデル変更](https://openrouter.ai/demo/paid)",
        "```diff",
        "- Demo Old",
        "-   demo/old",
        "+ Demo Paid",
        "+   demo/paid",
        "```",
        "OpenRouter で見る: [変更前のモデル](https://openrouter.ai/demo/old) / [変更後のモデル](https://openrouter.ai/demo/paid)",
        "### 価格",
        "```diff",
        "  入力（+200%）",
        "- $1.00/1M",
        "+ $3.00/1M",
        "  出力",
        "  $15.00/1M（変更なし）",
        "```",
        "### 仕様",
        "```diff",
        "  コンテキスト長",
        "- 128K (128,000)",
        "+ 200K (200,000)",
        "  入力できる形式",
        "  text, image（変更なし）",
        "  出力できる形式",
        "  text（変更なし）",
        "```",
      ].join("\n"),
    );
  });

  test("変更前のモデルの情報が無ければ、差分を出せないことと変更後の値を表示する", () => {
    const text = content("demo/removed", null);
    expect(text).toContain("```diff\n- demo/removed\n+ demo/paid\n```\n");
    expect(text).toContain("[変更前のモデル](https://openrouter.ai/demo/removed)");
    expect(text).toContain("価格と仕様の差分は表示できません");
    expect(text).toContain("**入力価格** $3.00/1M\n");
  });

  test("同じモデルを選んだときは差分を表示しない", () => {
    const text = content(paid.id, paid);
    expect(text).toContain("変更前と同じ `demo/paid` です。");
    expect(text).not.toContain("```diff");
    expect(text).not.toContain("変更なし");
  });
});
