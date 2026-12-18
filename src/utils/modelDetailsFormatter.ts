/**
 * コンテキスト長をフォーマット
 * 例: 128000 → "128K (128,000)"
 */
export function formatContextLength(length: number): string {
  if (length >= 1000) {
    const k = Math.floor(length / 1000);
    return `${k}K (${length.toLocaleString()})`;
  }
  return length.toString();
}

/** 空配列は "不明" を返す（メタデータ欠落 / architecture フィールド未提供のケース） */
export function formatModalityList(modalities: string[]): string {
  return modalities.length === 0 ? "不明" : modalities.join(", ");
}

/**
 * モダリティ配列を「入力: text, image / 出力: text」形式にフォーマット
 */
export function formatModalities(input: string[], output: string[]): string {
  return `入力: ${formatModalityList(input)} / 出力: ${formatModalityList(output)}`;
}

/**
 * 価格を"$X.XX/1M"形式にフォーマット
 * OpenRouter APIは「1トークンあたりのUSD」で返すため100万倍して表示
 * "0"の場合は"無料"、負の値（openrouter/auto など、実際に使うモデルで価格が決まるもの）は"変動"と表示
 * 動的精度: $0.01以上は2桁、$0.0001以上は有効数字維持、それ未満は最大6桁
 */
export function formatPrice(price: string): string {
  if (price === "0") {
    return "無料";
  }

  const perToken = Number.parseFloat(price);
  if (perToken < 0) {
    return "変動";
  }
  const perMillion = perToken * 1_000_000;

  let formatted: string;

  if (perMillion >= 0.01) {
    formatted = perMillion.toFixed(2);
  } else if (perMillion >= 0.0001) {
    const precision = Math.ceil(-Math.log10(perMillion)) + 1;
    formatted = perMillion.toFixed(Math.min(precision, 4)).replace(/0+$/, "");
  } else {
    formatted = perMillion.toFixed(6).replace(/0+$/, "").replace(/\.$/, ".0");
  }

  return `$${formatted}/1M`;
}

const PRICE_CHANGE_FORMAT = new Intl.NumberFormat("en-US", {
  style: "percent",
  signDisplay: "always",
  maximumFractionDigits: 1,
});

/** 変更前後の値を、`diff` のコードブロックに入れる行にする。 */
export function formatDiff(label: string, before: string, after: string): string[] {
  return before === after
    ? [`  ${label}`, `  ${after}（変更なし）`]
    : [`  ${label}`, `- ${before}`, `+ ${after}`];
}

/**
 * 変更前後の価格を `diff` の行にし、項目名に「入力（+200%）」のように増減率を添える
 * 無料や変動を含む組は比率を計算できないため、増減率を付けない
 */
export function formatPriceDiff(label: string, previous: string, current: string): string[] {
  const before = Number.parseFloat(previous);
  const after = Number.parseFloat(current);
  // どちらも変動なら、一覧の値が同じでも実際の価格が同じとは限らない
  if (before < 0 && after < 0) return [`  ${label}`, `  ${formatPrice(current)}`];
  if (before === after) return formatDiff(label, formatPrice(previous), formatPrice(current));
  const rate =
    before > 0 && after > 0 ? `（${PRICE_CHANGE_FORMAT.format(after / before - 1)}）` : "";
  return [`  ${label}${rate}`, `- ${formatPrice(previous)}`, `+ ${formatPrice(current)}`];
}
