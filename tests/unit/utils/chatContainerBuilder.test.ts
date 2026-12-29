import { describe, expect, test } from "bun:test";
import { AttachmentBuilder, MessageFlags } from "discord.js";
import { EmbedColors } from "../../../src/types/embed";
import {
  badgeText,
  buildErrorContainer,
  buildFinalContainer,
  buildFinalFooterText,
  buildStoppedContainer,
  buildStoppedFooterText,
  buildStreamingContainer,
  buildSuccessNoticeContainer,
  buildUsageDetailsText,
  estimateFinalFooterBudget,
  type FinalMetadata,
  fitReasoning,
  MAX_THEMATIC_BREAKS_PER_PAGE,
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  markThematicBreaks,
  measureTextBudget,
  prepareStreamingText,
  REASONING_COMPONENT_ID,
  reasoningReserve,
  STREAMING_LABEL,
  splitAtThematicBreaks,
  splitPreparedTextIntoMessages,
  splitTextByCharsAndBytes,
  splitTextIntoMessages,
  type TextBudget,
  THEMATIC_BREAK_MARK,
  toComponentsV2EditPayload,
  toComponentsV2Payload,
  toComponentsV2ReplyPayload,
  toNoticeEditPayload,
  toNoticePayload,
  ZERO_TEXT_BUDGET,
} from "../../../src/utils/chatContainerBuilder";

const textEncoder = new TextEncoder();

function splitPages(
  text: string,
  maxChars: number,
  maxBytes: number,
  first?: { maxChars: number; maxBytes: number },
): string[] {
  return splitPreparedTextIntoMessages(
    text,
    {
      chars: MAX_TOTAL_CHARS_PER_MESSAGE - maxChars,
      bytes: MAX_TOTAL_BYTES_PER_MESSAGE - maxBytes,
    },
    ZERO_TEXT_BUDGET,
    undefined,
    {
      reserve: first
        ? { chars: maxChars - first.maxChars, bytes: maxBytes - first.maxBytes }
        : ZERO_TEXT_BUDGET,
    },
  ).map((page) => page.text);
}

test.each(["<:okay:123456789012345678>", "<a:dance:123456789012345678>"])(
  "keeps an emoji intact at a page boundary: %s",
  (emoji) => {
    const text = `${"あ".repeat(12)} ${emoji} end`;
    const pages = splitPages(text, 50, 59);
    expect(pages).toEqual([`${"あ".repeat(12)} `, `${emoji} end`]);
  },
);

describe("link boundaries", () => {
  const url = "https://discord.com/channels/1/2/3";
  const link = `[Alice の発言](${url})`;

  test.each([
    link,
    url,
    `<${url}>`,
    String.raw`[A \[name\] の発言](${url})`,
    `[Title (example.com)](<${url}>)`,
  ])("moves an intact link onto the next page: %s", (unit) => {
    const text = `${"あ".repeat(20)}${unit} end`;
    const chunks = splitPages(text, 70, 100);
    expect(chunks.join("")).toBe(text);
    expect(chunks.some((chunk) => chunk.includes(unit))).toBe(true);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(70);
      expect(byteLength(chunk)).toBeLessThanOrEqual(100);
    }
  });

  test("a newline in a link's label is not used as a page boundary", () => {
    const unit = `[Alice\nの発言](${url})`;
    const text = `${"a".repeat(10)}${unit}${"b".repeat(40)}`;
    const chunks = splitPages(text, 65, 1000);
    expect(chunks.join("")).toBe(text);
    expect(chunks.some((chunk) => chunk.includes(unit))).toBe(true);
  });

  test("a link left unclosed before a code block does not swallow the opening fence", () => {
    const text = "[doc](https://a.com/x\n```js\nf(a));\n```\nafter";
    expect(splitPages(text, 1000, 1000)).toEqual([text]);
  });

  test.each([
    `https://example.com/${"a".repeat(200)}`,
    `[long](https://example.com/${"a".repeat(200)})`,
  ])("a unit longer than the page falls back to code points: %s", (unit) => {
    const chunks = splitPages(unit, 50, 60);
    expect(chunks.join("")).toBe(unit);
    expect(chunks.every((chunk) => chunk.length <= 50 && byteLength(chunk) <= 60)).toBe(true);
  });

  test("a link that only fits the full page leaves the reasoning page intact", () => {
    const chunks = splitPages(link, 100, 200, { maxChars: 10, maxBytes: 20 });
    expect(chunks).toEqual(["", link]);
  });

  test.each([link, url])("reasoning drops a link at the truncation point: %s", (unit) => {
    const prefix = `${"x".repeat(220)} `;
    const suffix = "z".repeat(1000);
    const truncated = fitReasoning(`${prefix}${unit} ${suffix}`, { chars: 240, bytes: 1000 });
    expect(truncated?.needsFile).toBe(true);
    expect(truncated?.text).toBe(`${prefix}…`);
  });

  test("reasoning retains whole links before the truncation point", () => {
    const fitted = fitReasoning(link + "z".repeat(1000), { chars: 300, bytes: 1000 });
    expect(fitted?.needsFile).toBe(true);
    expect(fitted?.text).toContain(link);
  });
});

function byteLength(text: string): number {
  return textEncoder.encode(text).length;
}

function budget(chars: number, bytes: number): TextBudget {
  return { chars, bytes };
}

/** chunk境界がサロゲートペアの途中（lone surrogate）で始まる/終わっていないかを調べる */
function hasLoneSurrogateAtBoundary(chunks: string[]): boolean {
  for (const chunk of chunks) {
    if (chunk.length === 0) continue;
    const firstCode = chunk.charCodeAt(0);
    const lastCode = chunk.charCodeAt(chunk.length - 1);
    // 低サロゲートで始まる = 直前の高サロゲートが別chunkに分断された
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) return true;
    // 高サロゲートで終わる = 後続の低サロゲートが別chunkに分断された
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) return true;
  }
  return false;
}

interface ContainerComponentJSON {
  id?: number;
  type: number;
  content?: string;
  file?: { url?: string };
  divider?: boolean;
  spacing?: number;
  components?: ContainerComponentJSON[];
  accessory?: { type: number; custom_id?: string; label?: string; style?: number };
}

interface ContainerJSON {
  type: number;
  accent_color?: number | null;
  components: ContainerComponentJSON[];
}

function toJSON(container: { toJSON: () => ContainerJSON }): ContainerJSON {
  return container.toJSON();
}

function textContents(json: ContainerJSON): string[] {
  const out: string[] = [];
  for (const c of json.components) {
    if (c.type === 10 && c.content !== undefined) out.push(c.content);
    if (c.type === 9 && c.components) {
      for (const child of c.components) {
        if (child.type === 10 && child.content !== undefined) out.push(child.content);
      }
    }
  }
  return out;
}

function findSection(json: ContainerJSON): ContainerComponentJSON | undefined {
  return json.components.find((c) => c.type === 9);
}

const usage = {
  prompt_tokens: 100,
  completion_tokens: 200,
  total_tokens: 300,
  cost: 0.001234,
};

describe("chatContainerBuilder", () => {
  describe("splitTextIntoMessages", () => {
    test("予算内のテキストは1チャンクになる", () => {
      const text = "a".repeat(100);
      const chunks = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET);
      expect(chunks).toEqual([text]);
    });

    test("badge/footerの文字数・バイト数分だけ本文予算が減る", () => {
      const text = "a".repeat(MAX_TOTAL_CHARS_PER_MESSAGE); // 予算ちょうど
      const chunksNoBudgetCost = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET);
      // 合計100字/100バイト分の予算を消費
      const chunksWithBudgetCost = splitTextIntoMessages(text, budget(50, 50), budget(50, 50));
      expect(chunksNoBudgetCost.length).toBe(1);
      expect(chunksWithBudgetCost.length).toBeGreaterThan(1);
    });

    test("改行優先で分割される（改行位置が80%以降なら改行で切る）", () => {
      const bodyBudget = 50;
      // ちょうど bodyBudget を超える位置の少し手前に改行を置く
      const before = "a".repeat(45);
      const after = "b".repeat(45);
      const text = `${before}\n${after}`;
      const footerBudget = budget(
        MAX_TOTAL_CHARS_PER_MESSAGE - bodyBudget,
        MAX_TOTAL_BYTES_PER_MESSAGE - bodyBudget,
      );
      const chunks = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, footerBudget);

      expect(chunks[0]).toBe(`${before}\n`);
      expect(chunks[1]).toBe(after);
    });

    test("ASCII長文（1万字超）は文字数上限(3800字)前後で分割され、結合すると元に一致する（バイト制限の影響を受けない）", () => {
      const text = "x".repeat(10000);
      const badgeBudget = budget(30, 30);
      const footerBudget = budget(80, 80);
      const chunks = splitTextIntoMessages(text, badgeBudget, footerBudget);

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join("")).toBe(text);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(MAX_TOTAL_CHARS_PER_MESSAGE);
        expect(byteLength(chunk)).toBeLessThanOrEqual(MAX_TOTAL_BYTES_PER_MESSAGE);
      }

      // ASCII (1 byte/字) では byte 予算 (9000) は char 予算 (3800) より緩いはずなので、
      // byte 予算のせいで過度に保守的な分割にならないこと（最初のchunkが本文予算の8割以上を使う）を確認する
      const bodyBudgetChars = MAX_TOTAL_CHARS_PER_MESSAGE - badgeBudget.chars - footerBudget.chars;
      expect(chunks[0].length).toBeGreaterThanOrEqual(bodyBudgetChars * 0.8);
    });

    test("日本語長文（12000字）は各chunkが9000バイト以下になるよう分割される（文字数上限だけでは不十分）", () => {
      // 文字数上限(3800字)だけで分割すると、日本語(約3bytes/字)は1 chunk ≈ 11.4KBになり、
      // 実測されたDiscordのUTF-8バイト内部制限(≈10.17KB)を超えて HTTP 413 になる。
      const text = "あ".repeat(12000);
      const chunks = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET);

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join("")).toBe(text);
      for (const chunk of chunks) {
        expect(byteLength(chunk)).toBeLessThanOrEqual(MAX_TOTAL_BYTES_PER_MESSAGE);
        expect(chunk.length).toBeLessThanOrEqual(MAX_TOTAL_CHARS_PER_MESSAGE);
      }
    });

    test("日本語/ASCII混在テキストも各chunkが文字数・バイト数の両上限を満たす", () => {
      const paragraph = "日本語のテキストとASCII textが混在する段落です。".repeat(300);
      const chunks = splitTextIntoMessages(paragraph, budget(30, 90), budget(80, 200));

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join("")).toBe(paragraph);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(MAX_TOTAL_CHARS_PER_MESSAGE);
        expect(byteLength(chunk)).toBeLessThanOrEqual(MAX_TOTAL_BYTES_PER_MESSAGE);
      }
    });

    test("長いfenced code blockを各message内で閉じ、言語指定付きで再開する", () => {
      const code = "const value = 1;\n".repeat(20);
      const text = `説明\n\`\`\`ts\n${code}\`\`\`\n続き`;
      const bodyBudget = 100;
      const footerBudget = budget(
        MAX_TOTAL_CHARS_PER_MESSAGE - bodyBudget,
        MAX_TOTAL_BYTES_PER_MESSAGE - bodyBudget,
      );
      const chunks = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, footerBudget);

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.some((chunk, index) => index > 0 && chunk.startsWith("```ts\n"))).toBe(true);
      expect(chunks.join("").match(/const value = 1;/g)?.length).toBe(20);
      for (const chunk of chunks) {
        expect(chunk.match(/```/g)?.length ?? 0).toBeEven();
        expect(chunk.length).toBeLessThanOrEqual(bodyBudget);
        expect(byteLength(chunk)).toBeLessThanOrEqual(bodyBudget);
      }
    });

    test("streaming途中の未閉鎖code blockを表示用chunkだけ一時的に閉じる", () => {
      const text = "```python\nprint('streaming')";
      const chunks = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET);

      expect(chunks).toEqual([`${text}\n\`\`\``]);
      expect(chunks[0].match(/```/g)?.length).toBe(2);
    });

    test("分割位置から再開するとコードブロックの言語を引き継ぐ", () => {
      const code = `\`\`\`ts\n${"x".repeat(20)}`;
      const text = `${code + "y".repeat(20)}\n\`\`\`\n---\n続き`;
      const prepared = markThematicBreaks(text);
      const pageBudget = 31;
      const footer = budget(
        MAX_TOTAL_CHARS_PER_MESSAGE - pageBudget,
        MAX_TOTAL_BYTES_PER_MESSAGE - pageBudget,
      );
      const [first, ...rest] = splitPreparedTextIntoMessages(prepared, ZERO_TEXT_BUDGET, footer);
      const resumed = splitPreparedTextIntoMessages(prepared, ZERO_TEXT_BUDGET, footer, first.end);

      expect(first.end.offset).toBe(code.length + 1);
      expect(first.text).toBe(`${code}y\n\`\`\``);
      expect(resumed).toEqual(rest);
      expect(resumed[0].text).toStartWith("```ts\ny");
      expect([first, ...resumed].map((page) => page.text)).toEqual(
        splitTextIntoMessages(text, ZERO_TEXT_BUDGET, footer),
      );
    });

    test("区切り線と CRLF を変換しても、本文の原文位置と区切り線の途中の位置を復元する", () => {
      const text = "上\r\n * * * \r\n本文";
      const prepared = prepareStreamingText({ text, replacements: [] });
      expect(prepared.text).toBe(`上\n${THEMATIC_BREAK_MARK}\n本文`);
      const body = prepared.sourcePosition(prepared.text.indexOf("本文"));
      expect(body.offset).toBe(text.indexOf("本文"));
      expect(prepared.preparedOffset(body)).toBe(prepared.text.indexOf("本文"));

      const middleOfBreak = prepared.text.indexOf(THEMATIC_BREAK_MARK) + 1;
      const atBreak = prepared.sourcePosition(middleOfBreak);
      expect(atBreak.offset).toBe(text.indexOf(" * * * "));
      expect(prepared.preparedOffset(atBreak)).toBe(middleOfBreak);
    });

    test("複数のcode blockと通常文を分割しても各chunkのfenceが閉じている", () => {
      const text = [
        "前置き",
        "```js",
        "a".repeat(80),
        "```",
        "中間",
        "```sql",
        "SELECT 1;".repeat(12),
        "```",
        "末尾",
      ].join("\n");
      const chunks = splitPages(text, 70, 70);

      expect(chunks.length).toBeGreaterThan(2);
      expect(chunks.join("")).toContain("前置き");
      expect(chunks.join("")).toContain("末尾");
      for (const chunk of chunks) {
        expect(chunk.match(/```/g)?.length ?? 0).toBeEven();
        expect(chunk.length).toBeLessThanOrEqual(70);
        expect(byteLength(chunk)).toBeLessThanOrEqual(70);
      }
    });

    test("全体が予算に収まるなら、最後の行が短くても1つのchunkのまま返す", () => {
      expect(splitPages("a\nb\nc\nd\ne\nf\ng", 3000, 9000)).toEqual(["a\nb\nc\nd\ne\nf\ng"]);
      const answer = `${"本文の段落。".repeat(20)}\n\n- [a](<https://a.test/1>)\n- [b](<https://a.test/2>)`;
      expect(splitPages(answer, 3000, 9000)).toEqual([answer]);
    });

    test("再開したcode blockの残りが収まるなら、最後の行を別chunkにしない", () => {
      // 生成途中の未閉鎖 code block。残り（c/d/e の行）は2つ目のchunkに収まる
      const text = `\`\`\`ts\n${"a".repeat(30)}\n${"b".repeat(30)}\n${"c".repeat(20)}\n${"d".repeat(20)}\ne`;
      expect(splitPages(text, 80, 80)).toEqual([
        `\`\`\`ts\n${"a".repeat(30)}\n${"b".repeat(30)}\n\`\`\``,
        `\`\`\`ts\n${"c".repeat(20)}\n${"d".repeat(20)}\ne\n\`\`\``,
      ]);
    });

    test("末尾のopening fenceまで読んでも、fence手前で止めたchunkは改行まで戻って切る", () => {
      // 走査は fence を読み切って末尾に届くが、chunk の候補は fence の手前で止まっている。
      // 残りがある扱いになるので、従来どおり直前の改行で切る
      expect(splitPages("aaaaaaaaa\nx```ts\n", 100, 100)).toEqual([
        "aaaaaaaaa\n",
        "x",
        "```ts\n```",
      ]);
    });

    test("予算を超えるときは、切る位置の直前20%にある改行まで戻って切る", () => {
      const text = `${"a".repeat(9)}\n${"b".repeat(5)}`;
      expect(splitPages(text, 12, 12)).toEqual([`${"a".repeat(9)}\n`, "b".repeat(5)]);
    });

    test("chunk境界をtriple backtickの途中に置かない", () => {
      const text = `${"a".repeat(12)}\`\`\`ts\n${"b".repeat(20)}`;
      const chunks = splitPages(text, 15, 15);

      expect(
        chunks.every((chunk) => {
          const trailingBackticks = chunk.match(/`+$/)?.[0].length ?? 0;
          return trailingBackticks === 0 || trailingBackticks >= 3;
        }),
      ).toBe(true);
      expect(
        chunks.every((chunk) => {
          const leadingBackticks = chunk.match(/^`+/)?.[0].length ?? 0;
          return leadingBackticks === 0 || leadingBackticks >= 3;
        }),
      ).toBe(true);
    });

    test("opening fenceの言語指定行が境界にかかる場合はfence手前で分割する", () => {
      const text = `${"a".repeat(3784)}\`\`\`typescript\nconst x = 1;\n\`\`\``;
      const chunks = splitPages(text, 3800, 9000);

      expect(chunks[0]).toBe("a".repeat(3784));
      expect(chunks[1]).toBe("```typescript\nconst x = 1;\n```");
      expect(chunks).toHaveLength(2);
      expect(chunks.every((chunk) => chunk.length <= 3800 && byteLength(chunk) <= 9000)).toBe(true);
    });

    test("改行なしで閉じるtriple backtickを予算内で変形しない", () => {
      expect(splitPages("```hello```", 3800, 9000)).toEqual(["```hello```"]);
      expect(splitPages("before ```hello``` after", 3800, 9000)).toEqual([
        "before ```hello``` after",
      ]);
    });

    test("空文字列は1要素（空文字列）の配列になる", () => {
      expect(splitTextIntoMessages("", ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET)).toEqual([""]);
    });

    test("badge+footerが予算を大幅に超える場合でも本文予算を最低1（chars/bytes）に固定して前進する（無限ループしない）", () => {
      // splitTextIntoMessages の Math.max(1, ...) クランプにより bodyBudgetChars/Bytes は 1 になる
      const chunks = splitTextIntoMessages(
        "abcdef",
        budget(MAX_TOTAL_CHARS_PER_MESSAGE, MAX_TOTAL_BYTES_PER_MESSAGE),
        budget(500, 500),
      );
      expect(chunks.join("")).toBe("abcdef");
    });
  });

  describe("splitTextByCharsAndBytes", () => {
    test("絵文字（サロゲートペア）を跨いで切らない", () => {
      // "😀" (U+1F600) は UTF-16で2コードユニット（サロゲートペア）、UTF-8で4バイト
      const emoji = "😀";
      const text = "a".repeat(10) + emoji.repeat(5) + "b".repeat(10);
      // バイト予算を絵文字の境界付近に設定し、分割点が絵文字の途中に来やすい状況を作る
      const chunks = splitTextByCharsAndBytes(text, 1000, 17);

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join("")).toBe(text); // 結合すると元に戻る（文字の消失・重複が無い）
      expect(hasLoneSurrogateAtBoundary(chunks)).toBe(false);
    });

    test("改行が予算超過の原因になった直後の1字である場合、改行優先ロジックが両予算を超過させない（レビュー指摘1・境界ケース）", () => {
      // "aaaa\nb" を maxChars=4, maxBytes=4 で分割すると、コードポイントループは
      // "aaaa"(4字/4byte)でcutIndex=4に止まる（次の"\n"を足すと5字で予算超過するため）。
      // ここで改行優先ロジックが lastIndexOf の検索範囲に cutIndex 自身（"\n"の位置）まで含めてしまうと、
      // 「まだ含めていないはずの直後の改行」を誤って見つけ、"aaaa\n"(5字/5byte)を返して両予算を
      // 1 超過するバグがあった。cutIndex-1 までの検索に修正済み。
      const chunks = splitTextByCharsAndBytes("aaaa\nb", 4, 4);

      expect(chunks.join("")).toBe("aaaa\nb");
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(4);
        expect(byteLength(chunk)).toBeLessThanOrEqual(4);
      }
      expect(chunks[0]).toBe("aaaa");
    });

    test("契約: 1コードポイントも入らないほど予算が小さい場合でも前進し、予算超過を許容してコードポイント単位で丸ごと1chunkにする（throwしない）", () => {
      const emoji = "😀"; // 4バイト
      const chunks = splitTextByCharsAndBytes(emoji.repeat(3), 1000, 1); // 1バイトでは絵文字1個も入らない
      expect(chunks.join("")).toBe(emoji.repeat(3));
      expect(hasLoneSurrogateAtBoundary(chunks)).toBe(false);
      // 契約どおり、この極端なケースでは各chunkがmaxBytes(1)を超過することを許容する
      expect(byteLength(chunks[0])).toBeGreaterThan(1);
    });
  });

  describe("badgeText", () => {
    test("Model badgeのMarkdown文言を生成する", () => {
      expect(badgeText("GPT-5-mini")).toBe("**Model:** GPT-5-mini");
    });
  });

  describe("buildUsageDetailsText / buildFinalFooterText", () => {
    test("showDetails=falseの場合はundefined", () => {
      const metadata: FinalMetadata = { showDetails: false, usage };
      expect(buildUsageDetailsText(metadata)).toBeUndefined();
      expect(buildFinalFooterText(metadata)).toBeUndefined();
    });

    test("usage未取得の場合はundefined", () => {
      const metadata: FinalMetadata = { showDetails: true };
      expect(buildUsageDetailsText(metadata)).toBeUndefined();
    });

    test("Tokens/Cost/Model/Time/Provider/TPSを ` | ` 区切りで含む", () => {
      const metadata: FinalMetadata = {
        showDetails: true,
        model: "gpt-5-mini",
        provider: "OpenAI",
        latency: 2000,
        usage,
      };
      const text = buildUsageDetailsText(metadata);
      expect(text).toBe(
        "Tokens: 100+200=300 | Cost: $0.001234 | Model: gpt-5-mini | Time: 2.0s | Provider: OpenAI | TPS: 100.00",
      );
    });

    test("会話の使用量が無く画像の費用だけがあるときは、Tokens を出さない", () => {
      const imageOnly = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0.02 };
      expect(buildUsageDetailsText({ showDetails: true, usage: imageOnly, imageCount: 1 })).toBe(
        "Cost: $0.020000 | Images: 1",
      );
      expect(
        buildUsageDetailsText({
          showDetails: true,
          usage: imageOnly,
          imageCount: 2,
          imageModel: "demo/image",
        }),
      ).toBe("Cost: $0.020000 | Images: 2 (demo/image)");
    });

    test("Cached/Reasoningはusage detailsにある場合のみ含む", () => {
      const metadata: FinalMetadata = {
        showDetails: true,
        usage: {
          ...usage,
          prompt_tokens_details: { cached_tokens: 10 },
          completion_tokens_details: { reasoning_tokens: 20 },
        },
      };
      const text = buildUsageDetailsText(metadata);
      expect(text).toContain("Cached: 10");
      expect(text).toContain("Reasoning: 20");
    });

    test("the seconds of transcribed audio are rounded up, and absent without audio", () => {
      expect(buildUsageDetailsText({ showDetails: true, usage, audioSeconds: 12.1 })).toContain(
        "Audio: 13s",
      );
      expect(buildUsageDetailsText({ showDetails: true, usage })).not.toContain("Audio");
    });

    test("Cache writeは書き込みがあった場合だけ含む", () => {
      const details = (cache_write_tokens?: number): string | undefined =>
        buildUsageDetailsText({
          showDetails: true,
          usage: { ...usage, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens } },
        });
      expect(details(30)).toContain("Cached: 10 | Cache write: 30");
      expect(details(0)).not.toContain("Cache write");
      expect(details()).not.toContain("Cache write");
    });

    test("Web検索を使った応答だけ検索回数を含む", () => {
      const searched: FinalMetadata = {
        showDetails: true,
        usage: { ...usage, server_tool_use_details: { web_search_requests: 2 } },
      };
      expect(buildUsageDetailsText(searched)).toContain("Searches: 2");
      expect(buildUsageDetailsText({ ...searched, webSearchEngine: "perplexity" })).toContain(
        "Searches: 2 (perplexity)",
      );
      expect(
        buildUsageDetailsText({ showDetails: true, usage, webSearchEngine: "perplexity" }),
      ).not.toContain("Searches");
    });

    test("server tool の料金は、報告された応答だけ合計として含む", () => {
      const withCost = (server_tool_cost?: number): string | undefined =>
        buildUsageDetailsText({
          showDetails: true,
          usage: { ...usage, cost_details: { server_tool_cost } },
        });
      expect(withCost(0.003)).toContain("Server tools: $0.003000");
      expect(withCost(0)).toContain("Server tools: $0.000000");
      expect(withCost(undefined)).not.toContain("Server tools");
      expect(buildUsageDetailsText({ showDetails: true, usage })).not.toContain("Server tools");
    });

    test("ページを読んだ応答だけ取得回数を含む", () => {
      expect(buildUsageDetailsText({ showDetails: true, usage, fetchCount: 2 })).toContain(
        "Fetches: 2",
      );
      expect(buildUsageDetailsText({ showDetails: true, usage, fetchCount: 0 })).not.toContain(
        "Fetches",
      );
    });

    test("usage が無くても、ページを読んだ回数は表示する", () => {
      expect(buildUsageDetailsText({ showDetails: true, fetchCount: 1 })).toBe("Fetches: 1");
      expect(buildUsageDetailsText({ showDetails: true, fetchCount: 0 })).toBeUndefined();
      expect(buildUsageDetailsText({ showDetails: false, fetchCount: 1 })).toBeUndefined();
    });

    test("pageInfo.total>1のときページ番号をprefixする", () => {
      const metadata: FinalMetadata = { showDetails: true, usage };
      const text = buildFinalFooterText(metadata, { page: 2, total: 3 });
      expect(text?.startsWith("ページ 2/3 | ")).toBe(true);
    });

    test("pageInfo.total===1のときページ番号は付かない", () => {
      const metadata: FinalMetadata = { showDetails: true, usage };
      const text = buildFinalFooterText(metadata, { page: 1, total: 1 });
      expect(text?.startsWith("ページ")).toBe(false);
    });

    test("showDetails=falseでも複数ページ時は「ページ n/N」のみのfooterを表示する（旧embed挙動の復元）", () => {
      const metadata: FinalMetadata = { showDetails: false };
      expect(buildFinalFooterText(metadata, { page: 1, total: 3 })).toBe("ページ 1/3");
    });

    test("usage未取得でも複数ページ時は「ページ n/N」のみのfooterを表示する", () => {
      const metadata: FinalMetadata = { showDetails: true };
      expect(buildFinalFooterText(metadata, { page: 2, total: 3 })).toBe("ページ 2/3");
    });
  });

  describe("the MCP tools that ran", () => {
    const line = "使った MCP ツール: `docs/search`";
    const usedTools = { names: ["`docs/search`"], line };

    test("have a line of their own above the rest, also when there is no rest", () => {
      const page = { page: 2, total: 2 };
      expect(buildFinalFooterText({ showDetails: false, usedTools })).toBe(line);
      expect(buildFinalFooterText({ showDetails: false, note: "注記", usedTools }, page)).toBe(
        `${line}\n注記 | ページ 2/2`,
      );
      expect(buildStoppedFooterText(1, 5, "user", line)).toBe(`🛑 Stopped | 1.0s | 5字\n${line}`);
    });

    test("have room on the page", () => {
      const metadata: FinalMetadata = { showDetails: true, usage, note: "注記", usedTools };
      const text = buildFinalFooterText(metadata, { page: 99, total: 99 }) ?? "";
      const reserved = estimateFinalFooterBudget(metadata);
      expect(measureTextBudget(text).chars).toBeLessThanOrEqual(reserved.chars);
      expect(measureTextBudget(text).bytes).toBeLessThanOrEqual(reserved.bytes);
    });
  });

  describe("buildStoppedFooterText", () => {
    test("shutdown footer identifies restart with and without received characters", () => {
      expect(buildStoppedFooterText(4.9, 360, "shutdown")).toBe(
        "🛑 Stopped by restart | 4.9s | 360字",
      );
      expect(buildStoppedFooterText(4.9, 0, "shutdown")).toBe("🛑 Stopped by restart | 4.9s");
      expect(buildStoppedFooterText(4.9, 360, "user")).toBe("🛑 Stopped | 4.9s | 360字");
    });
    test("受信文字数0のときはTokensを含まず経過秒数のみ表示する", () => {
      expect(buildStoppedFooterText(12.34, 0)).toBe("🛑 Stopped | 12.3s");
      expect(buildStoppedFooterText(12.34, 0)).not.toContain("Tokens");
    });

    test("受信文字数がある場合は末尾に「NNN字」を追加する", () => {
      expect(buildStoppedFooterText(12.34, 840)).toBe("🛑 Stopped | 12.3s | 840字");
    });
  });

  describe("buildStreamingContainer", () => {
    test("does not say that there is no answer while a tool runs before any text", () => {
      const json = toJSON(
        buildStreamingContainer({
          text: "",
          modelName: "gpt-5-mini",
          color: 0x123456,
          isFirst: true,
          isLast: true,
          triggerMessageId: "msg-1",
          label: "生成中...\n-# コード実行 1: 完了（1 コマンド）",
        }),
      );
      expect(JSON.stringify(json)).not.toContain("（応答なし）");
      expect(JSON.stringify(json)).toContain("コード実行 1");
    });

    test("isFirst=trueのときModel badgeを含む", () => {
      const json = toJSON(
        buildStreamingContainer({
          text: "hello",
          modelName: "gpt-5-mini",
          color: 0x123456,
          isFirst: true,
          isLast: false,
          triggerMessageId: "msg-1",
        }),
      );
      expect(json.accent_color).toBe(0x123456);
      expect(textContents(json)[0]).toBe("**Model:** gpt-5-mini");
      expect(textContents(json)).toContain("hello");
    });

    test("isFirst=falseのときModel badgeを含まない", () => {
      const json = toJSON(
        buildStreamingContainer({
          text: "hello",
          modelName: "gpt-5-mini",
          color: 0x123456,
          isFirst: false,
          isLast: false,
          triggerMessageId: "msg-1",
        }),
      );
      expect(textContents(json)).toEqual(["hello"]);
    });

    test("isLast=trueのときSection + 停止ボタンaccessoryを含む（custom_idにtriggerMessageId）", () => {
      const json = toJSON(
        buildStreamingContainer({
          text: "hello",
          modelName: "gpt-5-mini",
          color: 0x123456,
          isFirst: true,
          isLast: true,
          triggerMessageId: "trigger-42",
        }),
      );
      const section = findSection(json);
      expect(section).toBeDefined();
      expect(section?.accessory?.custom_id).toBe("stop_response_trigger-42");
      expect(section?.accessory?.style).toBe(4); // Danger
      expect(section?.components?.[0]?.content).toBe(STREAMING_LABEL);
    });

    test("isLast=falseのときSectionを含まない（停止ボタンは最新messageのみ）", () => {
      const json = toJSON(
        buildStreamingContainer({
          text: "hello",
          modelName: "gpt-5-mini",
          color: 0x123456,
          isFirst: false,
          isLast: false,
          triggerMessageId: "trigger-42",
        }),
      );
      expect(findSection(json)).toBeUndefined();
    });
  });

  describe("splitTextIntoMessages の 1 ページ目の予約", () => {
    test("予約は 1 ページ目だけを狭め、2 ページ目以降は通常の予算で分ける", () => {
      const text = "x".repeat(10_000);
      const plain = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET);
      const reserved = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET, {
        chars: 1500,
        bytes: 4500,
      });
      expect(reserved[0]?.length).toBe((plain[0]?.length ?? 0) - 1500);
      expect(reserved[1]?.length).toBe(plain[1]?.length);
      expect(reserved.join("")).toBe(text);
    });
  });

  describe("fitReasoning", () => {
    const room = { chars: 3000, bytes: 8000 };
    const fileOnly = { description: "長いため、全文は reasoning.md にあります。", needsFile: true };

    test("収まる推論は全文をそのまま入れ、案内もファイルも付けない", () => {
      for (const text of ["短い推論", "a || b", "ends with \\"]) {
        expect(fitReasoning(text, room)).toEqual({ text, needsFile: false });
      }
    });

    test("残りの予算にちょうど収まる推論は切らない", () => {
      const text = "あ".repeat(500);
      expect(fitReasoning(text, { chars: 500, bytes: 1500 })?.text).toBe(text);
      expect(fitReasoning(text, { chars: 499, bytes: 1500 })?.needsFile).toBe(true);
      expect(fitReasoning(text, { chars: 500, bytes: 1499 })?.needsFile).toBe(true);
    });

    test("収まらない推論は残りの予算で切り、案内を description に書いて全文を reasoning.md に回す", () => {
      const fitted = fitReasoning("あ".repeat(5000), room);
      const text = fitted?.text ?? "";
      expect(fitted).toEqual({
        text,
        description: "長いため途中までです。全文は reasoning.md にあります。",
        needsFile: true,
      });
      expect(text).toMatch(/^あ+…$/u);
      expect(byteLength(text)).toBeLessThanOrEqual(room.bytes);
      expect(byteLength(text)).toBeGreaterThan(room.bytes - 3);
    });

    test.each([
      ["残りのバイトが無い", "推論".repeat(2000), { chars: 3000, bytes: 0 }],
      ["残りがほとんど無い", "推論".repeat(100), { chars: 150, bytes: 450 }],
      [
        "リンクを切らないよう戻ると何も残らない",
        `[${"長".repeat(300)}](https://example.com/)`,
        { chars: 250, bytes: 1000 },
      ],
    ])("%sときは本文を出さず、ファイルだけにする", (_name, text, remaining) => {
      expect(fitReasoning(text, remaining)).toEqual(fileOnly);
      expect(fitReasoning(text, remaining, false)).toBeUndefined();
    });

    test("ファイルを付けられないときは、途中までであることだけを案内する", () => {
      expect(fitReasoning("あ".repeat(5000), room, false)).toMatchObject({
        description: "長いため途中までです。",
        needsFile: false,
      });
    });

    test.each(["", " \n\n", " ".repeat(10_000)])("空白だけの推論は何も出さない", (text) => {
      expect(fitReasoning(text, room)).toBeUndefined();
      expect(reasoningReserve(text)).toEqual(ZERO_TEXT_BUDGET);
    });

    test("reasoningReserve は短い推論なら全体、長い推論なら上限の分だけを取る", () => {
      expect(reasoningReserve("短い")).toEqual(measureTextBudget("短い"));
      expect(reasoningReserve("あ".repeat(10_000))).toEqual({ chars: 1500, bytes: 4500 });
    });
  });

  describe("区切り線の印付けとページごとの分割", () => {
    const split = (text: string): string[] => splitAtThematicBreaks(markThematicBreaks(text));

    test("---、***、___ だけの行で分け、空の区切りは捨てる", () => {
      expect(split("a\n---\nb\n***\nc\n_ _ _\nd")).toEqual(["a", "b", "c", "d"]);
      expect(split("---\na\n---\n---\nb\n---")).toEqual(["a", "b"]);
    });

    test("コードブロックの中と、文の途中の --- は分けない", () => {
      expect(split("```\n---\n```\ntext --- more")).toEqual(["```\n---\n```\ntext --- more"]);
    });

    test("~~~ の fence、長い fence、閉じにならない行の中の --- も分けない", () => {
      expect(split("~~~js\n---\n~~~")).toHaveLength(1);
      expect(split("````\n```\n---\n````")).toHaveLength(1);
      expect(split("```\n```notclosing\n---\n```")).toHaveLength(1);
      expect(split("```js\ncode\n```\n---\nafter")).toEqual(["```js\ncode\n```", "after"]);
    });

    test("CRLF の区切り線も分ける", () => {
      expect(split("a\r\n---\r\nb")).toEqual(["a", "b"]);
    });

    test("1 ページあたりの上限を超えた区切りは文字のまま残し、空の区切りは上限に数えない", () => {
      const text = Array.from({ length: 12 }, (_, i) => `p${i}`).join("\n---\n");
      const segments = split(text);
      expect(segments).toHaveLength(MAX_THEMATIC_BREAKS_PER_PAGE + 1);
      expect(segments.at(-1)).toContain("---");
      expect(split(`${"---\n".repeat(8)}a\n---\nb`)).toEqual(["a", "b"]);
      const stars = split(Array.from({ length: 10 }, (_, i) => `s${i}`).join("\n***\n"));
      expect(stars.at(-1)).toBe("s8\n---\ns9");
    });

    test("区切り線だけのページも、空でない本文として組み立てられる", () => {
      for (const text of ["---", `${"a".repeat(3738)}\n---`]) {
        const pages = splitTextIntoMessages(
          text,
          measureTextBudget(badgeText("m")),
          ZERO_TEXT_BUDGET,
        );
        for (const [index, page] of pages.entries()) {
          expect(() =>
            buildFinalContainer({
              text: page,
              modelName: "m",
              color: 0,
              isFirst: index === 0,
              isLast: index === pages.length - 1,
              metadata: { showDetails: false },
            }),
          ).not.toThrow();
        }
      }
      expect(splitAtThematicBreaks(markThematicBreaks("---"))).toEqual(["---"]);
    });

    test("モデルが書いた U+E000 は本文の中なら残す", () => {
      expect(split("glyph: \uE000 here")).toEqual(["glyph: \uE000 here"]);
    });

    test("ページの境目で区切り線の行が切れても、前後の本文を失わず、印の文字も残さない", () => {
      const text = `${"a".repeat(1800)}\n${"-".repeat(600)}\n${"b".repeat(10)}`;
      const pages = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET, {
        chars: 1995,
        bytes: 0,
      });
      const rendered = pages.flatMap((page) => splitAtThematicBreaks(page)).join("\n");
      expect(rendered).toContain("a".repeat(1800));
      expect(rendered).toContain("b".repeat(10));
      expect(rendered).not.toContain("\uE000");
    });

    test("上限を超えた区切りを文字に戻しても、ページの本文は分割で測った字数を超えない", () => {
      const text = `${"a".repeat(3180)}\n${Array.from({ length: 150 }, (_, i) => `l${i}`).join("\n---\n")}`;
      for (const page of splitTextIntoMessages(text, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET)) {
        const rendered = splitAtThematicBreaks(page).join("");
        expect(rendered.length).toBeLessThanOrEqual(MAX_TOTAL_CHARS_PER_MESSAGE);
        expect(new TextEncoder().encode(rendered).length).toBeLessThanOrEqual(
          MAX_TOTAL_BYTES_PER_MESSAGE,
        );
      }
    });

    test("ページをまたぐ ~~~ のコードブロックの中の --- は、後ろのページでも区切りにしない", () => {
      const text = `~~~txt\n${"x".repeat(3900)}\n---\ninside\n~~~`;
      const pages = splitTextIntoMessages(text, ZERO_TEXT_BUDGET, ZERO_TEXT_BUDGET);
      expect(pages.length).toBeGreaterThan(1);
      for (const page of pages) expect(splitAtThematicBreaks(page)).toHaveLength(1);
    });
  });

  describe("buildFinalContainer", () => {
    const text = { type: 10, content: "考え" };
    const file = { type: 13, file: { url: "attachment://reasoning.md" } };
    test.each([
      ["全文", { text: "考え", needsFile: false }, {}, [text]],
      [
        "途中まで",
        { text: "考え", description: "途中まで", needsFile: true },
        { description: "途中まで" },
        [text, file],
      ],
      [
        "ファイルだけ",
        { description: "ファイル", needsFile: true },
        { description: "ファイル" },
        [file],
      ],
    ])(
      "推論は 1 ページ目のモデル名と回答の間に、id 付きの閉じた Collapsible で入る: %s",
      (_name, reasoning, shown, components) => {
        const json = toJSON(
          buildFinalContainer({
            text: "answer",
            modelName: "gpt-5-mini",
            color: 0x00ff00,
            isFirst: true,
            isLast: true,
            metadata: { showDetails: false },
            reasoning,
          }),
        );
        expect(json.components as unknown).toEqual([
          { type: 10, content: badgeText("gpt-5-mini") },
          {
            type: 24,
            id: REASONING_COMPONENT_ID,
            items: [{ label: "推論", ...shown, components }],
          },
          { type: 10, content: "answer" },
        ]);
      },
    );

    test.each(["", "\n\n"])(
      "本文が次のページから始まる推論だけの 1 ページ目には本文を出さない: %j",
      (text) => {
        const json = toJSON(
          buildFinalContainer({
            text,
            modelName: "m",
            color: 0x00ff00,
            isFirst: true,
            isLast: false,
            metadata: { showDetails: false },
            reasoning: { text: "考え", needsFile: false },
          }),
        );
        expect(JSON.stringify(json)).not.toContain("（応答なし）");
        expect(JSON.stringify(json)).not.toContain('"---"');
        expect(JSON.stringify(json)).toContain("考え");
      },
    );

    test("本文の区切り線は divider 付きの Separator になり、footer の Separator は divider を持たない", () => {
      const json = toJSON(
        buildFinalContainer({
          text: markThematicBreaks("上\n---\n下"),
          modelName: "m",
          color: 0x00ff00,
          isFirst: false,
          isLast: true,
          metadata: { showDetails: true, usage, latency: 1000 },
        }),
      );
      const kinds = json.components.map((c) => [c.type, (c as { divider?: boolean }).divider]);
      expect(kinds).toEqual([
        [10, undefined],
        [14, true],
        [10, undefined],
        [14, false],
        [10, undefined],
      ]);
    });

    test("最終ページの Container は推論を持たない", () => {
      const final = toJSON(
        buildFinalContainer({
          text: "answer",
          modelName: "gpt-5-mini",
          color: 0x00ff00,
          isFirst: true,
          isLast: true,
          metadata: { showDetails: false },
        }),
      );
      expect(final.components.some((component) => component.type === 13)).toBe(false);
    });

    test("showLlmDetails=true かつ usage ありのとき、isLastでfooter（ページ番号なし・単一message）を表示する", () => {
      const metadata: FinalMetadata = { showDetails: true, usage, latency: 1000 };
      const json = toJSON(
        buildFinalContainer({
          text: "response body",
          modelName: "gpt-5-mini",
          color: 0x00ff00,
          isFirst: true,
          isLast: true,
          metadata,
          pageInfo: { page: 1, total: 1 },
        }),
      );
      const contents = textContents(json);
      expect(contents).toContain("response body");
      expect(contents.at(-1)).toContain("Tokens: 100+200=300");
      expect(contents.at(-1)).not.toContain("ページ");
      expect(findSection(json)).toBeUndefined(); // Sectionは使わない
    });

    test("複数message時は全messageにページ番号footerを表示し、最終messageのみLLM詳細を追加する（旧embed挙動の復元）", () => {
      const metadata: FinalMetadata = { showDetails: true, usage };
      const firstJson = toJSON(
        buildFinalContainer({
          text: "part 1",
          modelName: "gpt-5-mini",
          color: 0x00ff00,
          isFirst: true,
          isLast: false,
          metadata,
          pageInfo: { page: 1, total: 2 },
        }),
      );
      const lastJson = toJSON(
        buildFinalContainer({
          text: "part 2",
          modelName: "gpt-5-mini",
          color: 0x00ff00,
          isFirst: false,
          isLast: true,
          metadata,
          pageInfo: { page: 2, total: 2 },
        }),
      );

      // 非最終messageにも「ページ n/N」footerが付くが、LLM詳細は含まない
      expect(textContents(firstJson)).toEqual(["**Model:** gpt-5-mini", "part 1", "ページ 1/2"]);
      // 最終messageは「ページ n/N | <details>」
      expect(textContents(lastJson).at(-1)).toBe(`ページ 2/2 | ${buildUsageDetailsText(metadata)}`);
    });

    test("showLlmDetails=falseでも複数message時はページ番号のみのfooterを全messageに表示する", () => {
      const metadata: FinalMetadata = { showDetails: false };
      const firstJson = toJSON(
        buildFinalContainer({
          text: "part 1",
          modelName: "gpt-5-mini",
          color: 0x00ff00,
          isFirst: true,
          isLast: false,
          metadata,
          pageInfo: { page: 1, total: 2 },
        }),
      );
      const lastJson = toJSON(
        buildFinalContainer({
          text: "part 2",
          modelName: "gpt-5-mini",
          color: 0x00ff00,
          isFirst: false,
          isLast: true,
          metadata,
          pageInfo: { page: 2, total: 2 },
        }),
      );
      expect(textContents(firstJson).at(-1)).toBe("ページ 1/2");
      expect(textContents(lastJson).at(-1)).toBe("ページ 2/2");
    });

    test("単一message時にshowLlmDetails=falseだとfooterを表示しない", () => {
      const metadata: FinalMetadata = { showDetails: false, usage };
      const json = toJSON(
        buildFinalContainer({
          text: "response body",
          modelName: "gpt-5-mini",
          color: 0x00ff00,
          isFirst: true,
          isLast: true,
          metadata,
          pageInfo: { page: 1, total: 1 },
        }),
      );
      expect(textContents(json)).toEqual(["**Model:** gpt-5-mini", "response body"]);
    });

    test("usage未取得のときfooterを表示しない", () => {
      const metadata: FinalMetadata = { showDetails: true };
      const json = toJSON(
        buildFinalContainer({
          text: "response body",
          modelName: "gpt-5-mini",
          color: 0x00ff00,
          isFirst: true,
          isLast: true,
          metadata,
        }),
      );
      expect(textContents(json)).toEqual(["**Model:** gpt-5-mini", "response body"]);
    });
  });

  describe("buildStoppedContainer", () => {
    test("passes the shutdown reason to the footer", () => {
      const json = toJSON(
        buildStoppedContainer({
          text: "partial",
          modelName: "model",
          color: 0,
          isFirst: true,
          isLast: true,
          elapsedSeconds: 4.9,
          receivedChars: 360,
          reason: "shutdown",
        }),
      );
      expect(textContents(json).at(-1)).toBe("🛑 Stopped by restart | 4.9s | 360字");
    });
    test("isLastのときSectionを使わず `🛑 Stopped | xx.xs` のfooterを表示する（受信文字数0）", () => {
      const json = toJSON(
        buildStoppedContainer({
          text: "partial text",
          modelName: "gpt-5-mini",
          color: 0xff0000,
          isFirst: true,
          isLast: true,
          elapsedSeconds: 5.6,
          receivedChars: 0,
        }),
      );
      expect(findSection(json)).toBeUndefined();
      const contents = textContents(json);
      expect(contents.at(-1)).toBe("🛑 Stopped | 5.6s");
      expect(contents.at(-1)).not.toContain("Tokens");
    });

    test("受信文字数がある場合はfooterに「NNN字」を含める", () => {
      const json = toJSON(
        buildStoppedContainer({
          text: "partial text",
          modelName: "gpt-5-mini",
          color: 0xff0000,
          isFirst: true,
          isLast: true,
          elapsedSeconds: 5.6,
          receivedChars: 840,
        }),
      );
      expect(textContents(json).at(-1)).toBe("🛑 Stopped | 5.6s | 840字");
    });

    test("isLast=falseのときfooterを表示しない", () => {
      const json = toJSON(
        buildStoppedContainer({
          text: "partial text",
          modelName: "gpt-5-mini",
          color: 0xff0000,
          isFirst: false,
          isLast: false,
          elapsedSeconds: 5.6,
          receivedChars: 840,
        }),
      );
      expect(textContents(json)).toEqual(["partial text"]);
    });
  });

  describe("buildErrorContainer", () => {
    test("サロゲートペアの長い入力でも UTF-16 で 4000 以内に収め、ペアを割らない", () => {
      const json = toJSON(buildErrorContainer("😀".repeat(6000)));
      const text = (json.components[0] as { content: string }).content;
      expect(text.length).toBeLessThanOrEqual(4000);
      expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    });

    test("ユーザ入力を含む長いメッセージでも 4000 字に収めて構築できる", () => {
      const json = toJSON(buildErrorContainer(`モデル \`${"x".repeat(6000)}\` は見つかりません。`));
      const text = (json.components[0] as { content: string }).content;
      expect(text.length).toBeLessThanOrEqual(4000);
      expect(text.startsWith("## ⚠️ エラー")).toBe(true);
    });

    test("accent color が RED で、タイトル+メッセージのTextDisplayを持つ", () => {
      const json = toJSON(buildErrorContainer("何か問題が発生しました。", "カスタムエラー"));
      expect(json.accent_color).toBe(EmbedColors.RED);
      expect(textContents(json)).toEqual(["## ⚠️ カスタムエラー\n\n何か問題が発生しました。"]);
    });

    test("titleを省略すると既定値「エラー」を使う", () => {
      const json = toJSON(buildErrorContainer("問題発生"));
      expect(textContents(json)[0]).toContain("## ⚠️ エラー");
    });
  });

  describe("success notice Components V2 helpers", () => {
    test("titleがある場合はBlurple Containerに見出しと本文を表示する", () => {
      const container = toJSON(buildSuccessNoticeContainer("本文", "成功"));
      expect(container.accent_color).toBe(EmbedColors.BLURPLE);
      expect(textContents(container)).toEqual(["## 成功\n\n本文"]);
    });

    test("titleを省略すると見出し行を加えず、本文を4,000文字で切り詰める", () => {
      const container = toJSON(buildSuccessNoticeContainer("a".repeat(4001)));
      expect(textContents(container)).toEqual(["a".repeat(4000)]);
    });

    test("通知payloadはComponents V2とallowedMentionsを設定し、必要な場合だけephemeralにする", () => {
      const container = buildSuccessNoticeContainer("本文");
      const publicPayload = toNoticePayload(container);
      const privatePayload = toNoticePayload(container, true);

      expect(publicPayload.flags).toBe(MessageFlags.IsComponentsV2);
      expect(publicPayload.allowedMentions).toEqual({ parse: [] });
      expect(privatePayload.flags).toBe(MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
      expect(privatePayload.allowedMentions).toEqual({ parse: [] });
    });

    test("既存replyを編集するときは空のembeds配列を含める", () => {
      const payload = toNoticeEditPayload(buildSuccessNoticeContainer("本文"));

      expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
      expect(payload.embeds).toEqual([]);
      expect(payload.allowedMentions).toEqual({ parse: [] });
    });
  });

  describe("estimateFinalFooterBudget", () => {
    test("detailsが無くても、複数message時のページ番号表示に備え常にページprefixマージンを確保する", () => {
      expect(estimateFinalFooterBudget({ showDetails: false })).toEqual(budget(20, 30));
      expect(estimateFinalFooterBudget({ showDetails: true })).toEqual(budget(20, 30));
    });

    test("detailsがある場合はdetailsの文字数・バイト数 + ページprefixマージン", () => {
      const metadata: FinalMetadata = { showDetails: true, usage };
      const details = buildUsageDetailsText(metadata) ?? "";
      const detailsBudget = measureTextBudget(details);
      expect(estimateFinalFooterBudget(metadata)).toEqual(
        budget(detailsBudget.chars + 20, detailsBudget.bytes + 30),
      );
    });
  });

  describe("送信payloadヘルパ（mention safety強制）", () => {
    const container = buildErrorContainer("test");

    test("toComponentsV2Payload: IsComponentsV2フラグとparse:[]を強制する", () => {
      const payload = toComponentsV2Payload(container);
      expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
      expect(payload.allowedMentions).toEqual({ parse: [] });
      expect(payload.components).toEqual([container]);
    });

    test("toComponentsV2EditPayload: IsComponentsV2フラグとparse:[]を強制する", () => {
      const payload = toComponentsV2EditPayload(container);
      expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
      expect(payload.allowedMentions).toEqual({ parse: [] });
    });

    test("edit payload は File component が参照する reasoning.md attachment を含められる", () => {
      const file = new AttachmentBuilder(Buffer.from("model\n\nreasoning", "utf8"), {
        name: "reasoning.md",
      });
      const payload = toComponentsV2EditPayload(container, [file]);

      expect(payload.files).toEqual([file]);
      expect(file.name).toBe("reasoning.md");
    });

    test("files の無い edit payload は既存の attachment を消す（失敗や停止の書き直しで reasoning.md を残さない）", () => {
      expect(toComponentsV2EditPayload(container).attachments).toEqual([]);
      const file = new AttachmentBuilder(Buffer.from("x"), { name: "reasoning.md" });
      expect(toComponentsV2EditPayload(container, [file]).attachments).toBeUndefined();
    });

    test("toComponentsV2ReplyPayload: parse:[] と repliedUser:false を強制する", () => {
      const payload = toComponentsV2ReplyPayload(container);
      expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
      expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
    });

    test("payload helpers は files のみ追加を受け付け、allowedMentions/flagsを外部から上書きできない", () => {
      expect(toComponentsV2Payload.length).toBe(2);
      expect(toComponentsV2EditPayload.length).toBe(2);
      expect(toComponentsV2ReplyPayload.length).toBe(1);
    });
  });
});
