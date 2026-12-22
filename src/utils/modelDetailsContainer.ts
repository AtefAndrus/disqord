import { ContainerBuilder } from "discord.js";
import type { MediaModel } from "../llm/openrouter";
import type { ModelDetails } from "../services/modelService";
import { EmbedColors } from "../types/embed";
import { buildSuccessNoticeContainer } from "./chatContainerBuilder";
import {
  formatContextLength,
  formatDiff,
  formatModalities,
  formatModalityList,
  formatPrice,
  formatPriceDiff,
} from "./modelDetailsFormatter";

const OPENROUTER_MODEL_BASE_URL = "https://openrouter.ai/";

/** OpenRouter の model ID を、同じ author/slug を持つモデル詳細ページへ安全に写像する。 */
export function getOpenRouterModelUrl(modelId: string): string {
  const encodedPath = modelId
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(encodeURIComponent)
    .join("/");
  return `${OPENROUTER_MODEL_BASE_URL}${encodedPath}`;
}

export interface ModelDetailsContainerOptions {
  title: string;
  description: string;
}

export function buildCurrentModelContainer(
  modelId: string,
  details: ModelDetails | null,
): ContainerBuilder {
  const description = `現在のモデルは \`${modelId}\` です。\n[OpenRouter のモデル一覧](https://openrouter.ai/models)`;
  return details
    ? buildModelDetailsContainer(details, { title: "現在のモデル", description })
    : buildSuccessNoticeContainer(
        `${description}\n[モデルの詳細](${getOpenRouterModelUrl(modelId)})`,
        "現在のモデル",
      );
}

/** `previous` は、変更前のモデルが OpenRouter の一覧から消えていると null になる。 */
export function buildModelChangeContainer(
  details: ModelDetails,
  previousId: string,
  previous: ModelDetails | null,
): ContainerBuilder {
  const title = "モデル変更";
  if (previousId === details.id) {
    return buildModelDetailsContainer(details, {
      title,
      description: `モデルは変更前と同じ \`${details.id}\` です。`,
    });
  }
  const modelUrl = getOpenRouterModelUrl(details.id);
  // コードブロックの中ではリンクにならないので、差分の外に置く
  const links = `OpenRouter で見る: [変更前のモデル](${getOpenRouterModelUrl(previousId)}) / [変更後のモデル](${modelUrl})`;
  if (!previous) {
    return buildModelDetailsContainer(details, {
      title,
      description: [
        diffBlock([`- ${previousId}`, `+ ${details.id}`]),
        links,
        "変更前のモデルの情報を取得できないため、価格と仕様の差分は表示できません。",
      ].join("\n"),
    });
  }
  const diff = (label: string, format: (model: ModelDetails) => string): string[] =>
    formatDiff(label, format(previous), format(details));
  return buildModelCard([
    [
      `## [${title}](${modelUrl})`,
      diffBlock([
        `- ${previous.name}`,
        `-   ${previous.id}`,
        `+ ${details.name}`,
        `+   ${details.id}`,
      ]),
      links,
      "### 価格",
      diffBlock([
        ...formatPriceDiff("入力", previous.pricing.prompt, details.pricing.prompt),
        ...formatPriceDiff("出力", previous.pricing.completion, details.pricing.completion),
      ]),
      "### 仕様",
      diffBlock([
        ...diff("コンテキスト長", (model) => formatContextLength(model.contextLength)),
        ...diff("入力できる形式", (model) => formatModalityList(model.inputModalities)),
        ...diff("出力できる形式", (model) => formatModalityList(model.outputModalities)),
      ]),
    ].join("\n"),
  ]);
}

type ImageModelView = Pick<MediaModel, "id"> & { name?: string; price?: string };

/** `previous` is null when the scope had no image model of its own. */
export function buildImageModelChangeContainer(
  model: ImageModelView,
  previous: ImageModelView | null,
  notes: string[] = [],
): ContainerBuilder {
  const title = "画像生成のモデル変更";
  const modelUrl = getOpenRouterModelUrl(model.id);
  const heading = `## [${title}](${modelUrl})`;
  const price = model.price ?? "不明";
  if (!previous || previous.id === model.id) {
    return buildModelCard([
      heading,
      previous
        ? `画像生成のモデルは変更前と同じ \`${model.id}\` です。`
        : `画像生成のモデルを \`${model.id}\` に変更しました。`,
      [
        ...(model.name ? [`**モデル名** ${model.name}`] : []),
        `**1 枚の価格** ${price}`,
        `**OpenRouter** <${modelUrl}>`,
      ].join("\n"),
      ...notes,
    ]);
  }
  const names = (sign: string, { id, name }: ImageModelView): string[] =>
    name ? [`${sign} ${name}`, `${sign}   ${id}`] : [`${sign} ${id}`];
  const previousPrice = previous.price ?? "不明";
  return buildModelCard([
    [
      heading,
      diffBlock([...names("-", previous), ...names("+", model)]),
      `OpenRouter で見る: [変更前のモデル](${getOpenRouterModelUrl(previous.id)}) / [変更後のモデル](${modelUrl})`,
      "### 価格",
      diffBlock(
        // Equal words such as 不明 do not mean equal prices.
        price === previousPrice && !price.startsWith("$")
          ? ["  1 枚", `  ${price}`]
          : formatDiff("1 枚", previousPrice, price),
      ),
    ].join("\n"),
    ...notes,
  ]);
}

function diffBlock(lines: string[]): string {
  return ["```diff", ...lines, "```"].join("\n");
}

export function buildModelDetailsContainer(
  details: ModelDetails,
  options: ModelDetailsContainerOptions,
): ContainerBuilder {
  const modelUrl = getOpenRouterModelUrl(details.id);
  const fields = [
    `**モデル名** ${details.name}`,
    `**コンテキスト長** ${formatContextLength(details.contextLength)}`,
    `**入力価格** ${formatPrice(details.pricing.prompt)}`,
    `**出力価格** ${formatPrice(details.pricing.completion)}`,
    `**対応モダリティ** ${formatModalities(details.inputModalities, details.outputModalities)}`,
    `**OpenRouter** <${modelUrl}>`,
  ];
  return buildModelCard([
    `## [${options.title}](${modelUrl})`,
    options.description,
    fields.join("\n"),
  ]);
}

function buildModelCard(sections: string[]): ContainerBuilder {
  return new ContainerBuilder()
    .setAccentColor(EmbedColors.BLURPLE)
    .addTextDisplayComponents((td) => td.setContent(sections.join("\n\n").slice(0, 4000)));
}
