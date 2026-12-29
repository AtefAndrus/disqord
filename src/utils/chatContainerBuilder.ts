import {
  ContainerBuilder,
  type InteractionReplyOptions,
  MediaGalleryItemBuilder,
  type MessageCreateOptions,
  type MessageEditOptions,
  MessageFlags,
  type MessageReplyOptions,
  SeparatorSpacingSize,
} from "discord.js";
import type { ChatCompletionResponse, MessageId, ResponseArtifact } from "../types";
import { EmbedColors } from "../types/embed";
import { createRegenerateRow, createStopButton } from "./buttonBuilder";
import type { MathPagePart } from "./mathPaging";
import { ellipsizeUtf16 } from "./message";
import {
  type LinkedMessageText,
  readLinkAt,
  type TextReplacement,
  transformOutsideCodeFences,
} from "./messageRefLinks";
import type { UsedToolItem } from "./usedToolItems";

/**
 * 1 message の全 TextDisplay 合計文字数上限。
 * Discord の文書化された上限は 4000 字（per-component ではなく1 message 内の全 TextDisplay 合計）。
 * 200 字の安全マージンを引いた値をここで使用する。
 */
export const MAX_TOTAL_CHARS_PER_MESSAGE = 3800;

/**
 * 1 message の全 TextDisplay 合計 UTF-8 バイト数上限。
 * 実 API 検証の結果、Discord は文書化された「4000 字」制限とは別に UTF-8 バイト数ベースの内部制限を
 * 持つことが判明した（実測境界 ≈ 10.17KB、超過時は 400 ではなく HTTP 413 を返す）。日本語主体
 * (≈3 bytes/字) の応答は文字数制限だけでは容易に超過するため、バイト予算も併用する。
 * 安全マージンを見て 9000 バイト（旧 embed 実装の MAX_BYTE_LENGTH と同値）とする。
 * 詳細は docs/changes/chat-response-v2/design.md の Open Questions / Risks を参照。
 */
export const MAX_TOTAL_BYTES_PER_MESSAGE = 9000;

/** ストリーミング中、Section 内に表示する固定ラベル */
export const STREAMING_LABEL = "生成中...";

/**
 * 本文が空文字列の場合に表示するプレースホルダー。
 * discord.js の TextDisplayBuilder#setContent は空文字列を同期的に reject (ExpectedConstraintError)
 * するため、builder を total function にするための最終防御としてここでフォールバックする。
 */
export const EMPTY_TEXT_PLACEHOLDER = "（応答なし）";

/** ページ番号 prefix（"ページ 99/99 | "相当）の予約文字数・バイト数。footer 予算見積りに使用 */
const PAGE_PREFIX_RESERVE_CHARS = 20;
const PAGE_PREFIX_RESERVE_BYTES = 30;

const textEncoder = new TextEncoder();

/** UTF-8 バイト長を計測する */
function byteLength(text: string): number {
  return textEncoder.encode(text).length;
}

/** ある文字列を 1 message に同居させる際に予算から差し引くべき文字数・バイト数 */
export interface TextBudget {
  chars: number;
  bytes: number;
}

/** 予算の消費が無いことを表す定数（footer が存在しない message 用） */
export const ZERO_TEXT_BUDGET: TextBudget = { chars: 0, bytes: 0 };

/** 文字列から TextBudget（文字数・UTF-8バイト数）を計測する */
export function measureTextBudget(text: string): TextBudget {
  return { chars: text.length, bytes: byteLength(text) };
}

/** `text`, or its start with an ellipsis that together fit. */
export function cutToBudget(text: string, { chars, bytes }: TextBudget): string {
  const whole = measureTextBudget(text);
  if (whole.chars <= chars && whole.bytes <= bytes) return text;
  const ellipsis = measureTextBudget("…");
  const [start = ""] = splitTextByCharsAndBytes(
    text,
    chars - ellipsis.chars,
    bytes - ellipsis.bytes,
  );
  return `${start}…`;
}

export type UsageMetadata = NonNullable<ChatCompletionResponse["usage"]>;

export interface FinalMetadata {
  showDetails: boolean;
  model?: string;
  provider?: string;
  /** Milliseconds from sending the request to the finished answer, not to the first token. */
  latency?: number;
  usage?: UsageMetadata;
  /** Shown next to the search count; only replies that searched show it. */
  webSearchEngine?: string;
  /** Pages `openrouter:web_fetch` returned; `usage` counts only searches. */
  fetchCount?: number;
  /** Generated images attached to the reply. */
  imageCount?: number;
  /** Shown next to the image count. */
  imageModel?: string;
  /** Seconds of audio transcribed for the reply. */
  audioSeconds?: number;
  /**
   * Short user-facing annotation, such as a non-`stop` completion
   * (finishReason "length"/"content_filter"). Shown
   * regardless of `showDetails`, since it describes the response itself
   * rather than optional LLM diagnostics.
   */
  note?: string;
}

interface ChatContainerBaseParams {
  /** この message の本文（既に splitTextIntoMessages で分割済みのチャンク） */
  text: string;
  modelName: string;
  color: number;
  /** 先頭 message か（Model badge を表示するか） */
  isFirst: boolean;
  /** 末尾 message か（Section / footer を表示するか） */
  isLast: boolean;
}

/** Model badge の TextDisplay 文言 */
export function badgeText(modelName: string): string {
  return `**Model:** ${modelName}`;
}

/**
 * text を「char 数 <= maxChars かつ UTF-8 byte 数 <= maxBytes」を満たす最大位置ごとに分割する。
 * 改行優先（cut 位置の 80% 以降に改行があればそこで切る。改行そのものは含めた上で両予算を満たす）。
 * コードポイント単位でイテレートするため、サロゲートペア（絵文字等）や結合文字の途中で切れることはない。
 *
 * 契約: maxChars / maxBytes が 1 コードポイント分未満（例: 0 や、その文字のサイズより小さい値）の
 * 極端な場合は、無限ループを避けて必ず前進するため、コードポイント 1 個を 1 chunk として押し出す。
 * この場合、その chunk は maxChars / maxBytes を超過しうる（呼び出し側の予算計算が呼び出し不能な
 * ほど小さい値を渡さない限り実運用では到達しない分岐であり、意図的に例外を投げない）。
 */
export function splitTextByCharsAndBytes(
  text: string,
  maxChars: number,
  maxBytes: number,
): string[] {
  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxChars && byteLength(remaining) <= maxBytes) {
      chunks.push(remaining);
      break;
    }

    let charCount = 0;
    let byteCount = 0;
    let cutIndex = 0; // remaining 内の UTF-16 コードユニット位置

    for (const codePoint of remaining) {
      const cpChars = codePoint.length; // サロゲートペアなら2
      const cpBytes = byteLength(codePoint);
      if (charCount + cpChars > maxChars || byteCount + cpBytes > maxBytes) {
        break;
      }
      charCount += cpChars;
      byteCount += cpBytes;
      cutIndex += cpChars;
    }

    // 1コードポイントも入らない極端なケースの保険（無限ループ防止、コードポイント境界は保つ）。
    // 上記の契約どおり、この場合は予算超過を許容してでも前進する。
    if (cutIndex === 0) {
      const firstCodePoint = remaining[Symbol.iterator]().next().value as string | undefined;
      cutIndex = firstCodePoint?.length ?? 1;
    }

    // 改行優先: cutIndex 直前（cutIndex自身は次chunkの先頭候補で未確定のため除外）に改行があり、
    // それが80%以降の位置なら改行を含めてそこで切る。cutIndex 自身を検索範囲に含めると、直後の
    // 改行が「まだ含めていないのに含めた」形で誤検出され、両予算を超過しうる（レビュー指摘）。
    const lastNewline = remaining.lastIndexOf("\n", cutIndex - 1);
    if (lastNewline > cutIndex * 0.8) {
      cutIndex = lastNewline + 1;
    }

    chunks.push(remaining.slice(0, cutIndex));
    remaining = remaining.slice(cutIndex);
  }

  return chunks;
}

interface CodeFenceState {
  language: string;
}

export interface MessageSplitPosition {
  offset: number;
  fence: CodeFenceState | null;
}

export interface MessageSplitPage {
  text: string;
  end: MessageSplitPosition;
  rawChars: number;
}

const MESSAGE_SPLIT_START: MessageSplitPosition = { offset: 0, fence: null };

interface MarkdownSplitCandidate {
  end: number;
  state: CodeFenceState | null;
  rawChars: number;
  endsWithNewline: boolean;
}

interface MarkdownUnit {
  text: string;
  nextState: CodeFenceState | null;
  opensFence: boolean;
}

/** Discord の syntax highlight 名として再利用する先頭 token だけを安全な長さで保持する。 */
function readFenceLanguage(text: string, fenceStart: number): string {
  const lineEnd = text.indexOf("\n", fenceStart + 3);
  const info = text.slice(fenceStart + 3, lineEnd === -1 ? text.length : lineEnd).trim();
  const language = info.split(/\s+/, 1)[0] ?? "";
  return language.length <= 64 && /^[\w#+.-]*$/.test(language) ? language : "";
}

function reopenedFence(state: CodeFenceState | null): string {
  return state ? `\`\`\`${state.language}\n` : "";
}

function temporaryFenceClose(state: CodeFenceState | null, endsWithNewline: boolean): string {
  if (!state) return "";
  return `${endsWithNewline ? "" : "\n"}\`\`\``;
}

function readUnsplitMarkupAt(text: string, cursor: number): string | undefined {
  return (
    readLinkAt(text, cursor) ??
    (text[cursor] === "<" ? /^<a?:\w{2,32}:\d{1,20}>/u.exec(text.slice(cursor))?.[0] : undefined)
  );
}

/** opening fence は info string と改行までを1単位にし、言語指定の途中で分割しない。 */
function readMarkdownUnit(
  text: string,
  cursor: number,
  state: CodeFenceState | null,
  maxChars: number,
  maxBytes: number,
): MarkdownUnit {
  const markup = !state ? readUnsplitMarkupAt(text, cursor) : undefined;
  if (markup && markup.length <= maxChars && byteLength(markup) <= maxBytes) {
    return { text: markup, nextState: state, opensFence: false };
  }
  if (!text.startsWith("```", cursor)) {
    const codePoint = text.codePointAt(cursor);
    return {
      text: codePoint === undefined ? text[cursor] : String.fromCodePoint(codePoint),
      nextState: state,
      opensFence: false,
    };
  }

  if (state) {
    return { text: "```", nextState: null, opensFence: false };
  }

  const lineEnd = text.indexOf("\n", cursor + 3);
  const sameLineClosingFence = text.indexOf("```", cursor + 3);
  if (sameLineClosingFence !== -1 && (lineEnd === -1 || sameLineClosingFence < lineEnd)) {
    return { text: "```", nextState: { language: "" }, opensFence: true };
  }

  return {
    text: text.slice(cursor, lineEnd === -1 ? text.length : lineEnd + 1),
    nextState: { language: readFenceLanguage(text, cursor) },
    opensFence: true,
  };
}

/**
 * Markdown の fenced code block を各 Discord message 内で閉じた形に保ちながら分割する。
 *
 * 生テキスト上の fence 状態だけを次 chunk へ引き継ぎ、表示用に追加した一時 close/reopen は状態へ
 * 反映しない。そのため streaming のたびに累積生テキストから再計算しても scaffold が重複しない。
 * triple backtick は1単位で走査し、その3文字の途中を chunk 境界にしない。
 */
function splitMarkdownPages(
  text: string,
  start: MessageSplitPosition,
  maxChars: number,
  maxBytes: number,
  firstChunk?: { maxChars: number; maxBytes: number; minEnd?: number },
): MessageSplitPage[] {
  const chunks: MessageSplitPage[] = [];
  let { offset: position, fence: state } = start;

  while (position < text.length) {
    // 直前 chunk の表示用 close が、生テキスト上の closing fence の役割をすでに果たしている。
    // 再開直後に closing fence だけの空 code block を作らず、その fence は状態遷移として消費する。
    if (state && text.startsWith("```", position)) {
      position += 3;
      state = null;
      continue;
    }

    const first = chunks.length === 0 ? firstChunk : undefined;
    const limitChars = first?.maxChars ?? maxChars;
    const limitBytes = first?.maxBytes ?? maxBytes;
    const prefix = reopenedFence(state);
    const prefixChars = prefix.length;
    const prefixBytes = byteLength(prefix);
    let cursor = position;
    let workingState = state;
    let rawBytes = 0;
    let lastFit: MarkdownSplitCandidate | null = null;
    let lastNewlineFit: MarkdownSplitCandidate | null = null;

    while (cursor < text.length) {
      const markdownUnit = readMarkdownUnit(text, cursor, workingState, maxChars, maxBytes);
      const unit = markdownUnit.text;
      const nextState = markdownUnit.nextState;

      const nextCursor = cursor + unit.length;
      const nextRawBytes = rawBytes + byteLength(unit);
      const endsWithNewline = unit.endsWith("\n");
      const suffix = temporaryFenceClose(nextState, endsWithNewline);
      const projectedChars = prefixChars + (nextCursor - position) + suffix.length;
      const projectedBytes = prefixBytes + nextRawBytes + byteLength(suffix);

      if (projectedChars > limitChars || projectedBytes > limitBytes) {
        break;
      }

      cursor = nextCursor;
      rawBytes = nextRawBytes;
      workingState = nextState;
      if (markdownUnit.opensFence) {
        // opening fence だけで chunk を確定すると空の code block が残るため、少なくとも本文1単位まで読む。
        continue;
      }
      const candidate: MarkdownSplitCandidate = {
        end: cursor,
        state: workingState,
        rawChars: cursor - position,
        endsWithNewline,
      };
      lastFit = candidate;
      if (endsWithNewline) lastNewlineFit = candidate;
    }

    let chosen = lastFit;
    // Backing up to a newline only helps when text is left over: once the
    // rest fits, the last line would otherwise become a page of its own.
    const textRemains = lastFit !== null && lastFit.end < text.length;
    if (
      textRemains &&
      lastFit &&
      lastNewlineFit &&
      lastNewlineFit.end >= (first?.minEnd ?? 0) &&
      lastNewlineFit.rawChars > lastFit.rawChars * 0.8
    ) {
      chosen = lastNewlineFit;
    }

    // 実運用の本文予算では到達しないが、極端に小さい予算でもコードポイントまたは fence 単位で前進する。
    if (!chosen) {
      const markdownUnit = readMarkdownUnit(text, position, state, maxChars, maxBytes);
      const unit = markdownUnit.text;
      // A link or emoji can fit a normal page but exceed the first page's reasoning reserve.
      if (
        chunks.length === 0 &&
        firstChunk &&
        (unit.length > limitChars || byteLength(unit) > limitBytes) &&
        readUnsplitMarkupAt(text, position) === unit
      ) {
        chunks.push({ text: "", end: { offset: position, fence: state }, rawChars: 0 });
        continue;
      }
      chosen = {
        end: position + unit.length,
        state: markdownUnit.nextState,
        rawChars: unit.length,
        endsWithNewline: unit.endsWith("\n"),
      };
    }

    const raw = text.slice(position, chosen.end);
    const suffix = temporaryFenceClose(chosen.state, chosen.endsWithNewline);
    chunks.push({
      text: `${prefix}${raw}${suffix}`,
      end: { offset: chosen.end, fence: chosen.state },
      rawChars: chosen.rawChars,
    });
    position = chosen.end;
    state = chosen.state;
  }

  return chunks;
}

/**
 * 本文を「1 message に載る本文量」ごとに分割する。1 message の全 TextDisplay 合計が
 * 文字数上限 (MAX_TOTAL_CHARS_PER_MESSAGE) と UTF-8 バイト数上限 (MAX_TOTAL_BYTES_PER_MESSAGE) の
 * 両方を満たすことを保証する。badge / footer はその message に同居しうる TextBudget（文字数・
 * バイト数）で、両方の合計予算から差し引く。badge は先頭 message、footer は末尾 message にしか
 * 実際には乗らないが、簡潔さと安全性を優先し全 message に同一予算を適用する。
 */
export function splitTextIntoMessages(
  text: string,
  badge: TextBudget,
  footer: TextBudget,
  /** Budget taken from the first page only, on top of badge and footer. */
  firstPageReserve: TextBudget = ZERO_TEXT_BUDGET,
): string[] {
  return splitPreparedTextIntoMessages(
    markThematicBreaks(text),
    badge,
    footer,
    MESSAGE_SPLIT_START,
    { reserve: firstPageReserve },
  ).map((page) => page.text);
}

/** Offsets refer to the full text after marking thematic breaks, before adding display fences. */
export function splitPreparedTextIntoMessages(
  text: string,
  badge: TextBudget,
  footer: TextBudget,
  start: MessageSplitPosition = MESSAGE_SPLIT_START,
  firstPage: { reserve?: TextBudget; minEnd?: number } = {},
): MessageSplitPage[] {
  const bodyBudgetChars = Math.max(1, MAX_TOTAL_CHARS_PER_MESSAGE - badge.chars - footer.chars);
  const bodyBudgetBytes = Math.max(1, MAX_TOTAL_BYTES_PER_MESSAGE - badge.bytes - footer.bytes);
  const reserve = firstPage.reserve ?? ZERO_TEXT_BUDGET;
  const chunks = splitMarkdownPages(text, start, bodyBudgetChars, bodyBudgetBytes, {
    maxChars: Math.max(1, bodyBudgetChars - reserve.chars),
    maxBytes: Math.max(1, bodyBudgetBytes - reserve.bytes),
    minEnd: firstPage.minEnd,
  });
  return chunks.length > 0 ? chunks : [{ text: "", end: start, rawChars: 0 }];
}

/**
 * LLM 詳細情報（Tokens/Cost/Model/Time/Provider/Cached/Cache write/Reasoning/Searches/Fetches/Images/Server tools/Audio/TPS）の " | " 区切り文字列。
 * showDetails=false の場合と、usage 未取得で取得したページも無い場合は undefined。
 */
export function buildUsageDetailsText(metadata: FinalMetadata): string | undefined {
  if (!metadata.showDetails) return undefined;
  const { usage } = metadata;
  const fetches = metadata.fetchCount ? `Fetches: ${metadata.fetchCount}` : undefined;
  if (!usage) return fetches;

  const details: string[] = [];

  // Zero when only generated images reported a cost.
  if (usage.total_tokens > 0) {
    details.push(`Tokens: ${usage.prompt_tokens}+${usage.completion_tokens}=${usage.total_tokens}`);
  }
  if (usage.cost !== undefined) {
    details.push(`Cost: $${usage.cost.toFixed(6)}`);
  }
  if (metadata.model) {
    details.push(`Model: ${metadata.model}`);
  }
  if (metadata.latency !== undefined) {
    // "Time", not "Latency": in LLM usage latency reads as time to first token.
    details.push(`Time: ${(metadata.latency / 1000).toFixed(1)}s`);
  }
  if (metadata.provider) {
    details.push(`Provider: ${metadata.provider}`);
  }
  if (usage.prompt_tokens_details?.cached_tokens) {
    details.push(`Cached: ${usage.prompt_tokens_details.cached_tokens}`);
  }
  if (usage.prompt_tokens_details?.cache_write_tokens) {
    details.push(`Cache write: ${usage.prompt_tokens_details.cache_write_tokens}`);
  }
  if (usage.completion_tokens_details?.reasoning_tokens) {
    details.push(`Reasoning: ${usage.completion_tokens_details.reasoning_tokens}`);
  }
  // Billed searches only: openapi.json's `web_search_requests` leaves out calls
  // refused past `max_uses` or the key spend limit and calls that failed.
  if (usage.server_tool_use_details?.web_search_requests) {
    const engine = metadata.webSearchEngine ? ` (${metadata.webSearchEngine})` : "";
    details.push(`Searches: ${usage.server_tool_use_details.web_search_requests}${engine}`);
  }
  if (fetches) details.push(fetches);
  if (metadata.imageCount) {
    const model = metadata.imageModel ? ` (${metadata.imageModel})` : "";
    details.push(`Images: ${metadata.imageCount}${model}`);
  }
  // The total of every metered server tool, already part of `Cost`. Which tool
  // it went to is not reported, so it is not labelled as the shell's.
  if (usage.cost_details?.server_tool_cost !== undefined) {
    details.push(`Server tools: $${usage.cost_details.server_tool_cost.toFixed(6)}`);
  }
  if (metadata.audioSeconds) {
    details.push(`Audio: ${Math.ceil(metadata.audioSeconds)}s`);
  }
  if (usage.completion_tokens && metadata.latency) {
    const tokensPerSecond = usage.completion_tokens / (metadata.latency / 1000);
    details.push(`TPS: ${tokensPerSecond.toFixed(2)}`);
  }

  return details.join(" | ");
}

/**
 * message の footer 文字列（ページ番号 + LLM 詳細情報）。
 * ページ番号は pageInfo.total > 1 のとき（複数 message 時）常に含む。LLM 詳細情報は
 * showLlmDetails=false や usage 未取得時は含めない（buildUsageDetailsText が undefined を返す）。
 * どちらも無ければ footer 自体を出さない（undefined）。
 */
export function buildFinalFooterText(
  metadata: FinalMetadata,
  pageInfo?: { page: number; total: number },
): string | undefined {
  const details = buildUsageDetailsText(metadata);
  const pageText =
    pageInfo && pageInfo.total > 1 ? `ページ ${pageInfo.page}/${pageInfo.total}` : undefined;

  const parts = [metadata.note, pageText, details].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  return parts.join(" | ") || undefined;
}

export function appendReplyNotes(text: string, ...notes: Array<string | undefined>): string {
  const suffix = notes.filter(Boolean).join("\n\n");
  if (!suffix) return text;
  if (!text) return suffix;
  // An answer cut off inside a code block would otherwise render the notes as code.
  const openFence = (text.match(/```/g)?.length ?? 0) % 2 === 1;
  return `${text}${openFence ? "\n```" : ""}\n\n${suffix}`;
}

export type StopReason = "user" | "shutdown" | "deadline";

/**
 * 停止時の footer 文字列（"🛑 Stopped | xx.xs | NNN字"）。
 * usage は取得できないため Tokens は含めず、代わりに受信済み文字数を確定情報として表示する。
 * receivedChars が 0 の場合は文字数部を省略する。
 */
export function buildStoppedFooterText(
  elapsedSeconds: number,
  receivedChars: number,
  reason: StopReason = "user",
  usedTools?: string,
): string {
  const label = {
    user: "Stopped",
    shutdown: "Stopped by restart",
    deadline: "Stopped (time limit)",
  }[reason];
  const status = [
    `🛑 ${label}`,
    `${elapsedSeconds.toFixed(1)}s`,
    receivedChars > 0 ? `${receivedChars}字` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(" | ");
  return [status, usedTools].filter(Boolean).join("\n");
}

/**
 * footer の TextBudget 見積り（ページ番号 prefix のマージン + LLM 詳細情報）。
 * ページ番号は message 数が確定するまで有無が分からないため、details の有無によらず常に
 * ページ prefix 分のマージンを確保する。
 */
export function estimateFinalFooterBudget(metadata: FinalMetadata): TextBudget {
  const details = buildUsageDetailsText(metadata);
  const detailsBudget = details ? measureTextBudget(details) : ZERO_TEXT_BUDGET;
  // " | " suffix reserved alongside the note itself: an over-estimate is
  // harmless (the split just reserves a few extra bytes/chars), but an
  // under-estimate could let the note push a message over Discord's limits.
  const noteBudget = metadata.note ? measureTextBudget(`${metadata.note} | `) : ZERO_TEXT_BUDGET;
  return {
    chars: PAGE_PREFIX_RESERVE_CHARS + detailsBudget.chars + noteBudget.chars,
    bytes: PAGE_PREFIX_RESERVE_BYTES + detailsBudget.bytes + noteBudget.bytes,
  };
}

/** A Markdown thematic break: three or more `-`, `*`, or `_` alone on a line. */
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/u;
/**
 * Breaks drawn as Separators on one page. Each costs two components (the
 * Separator and the next TextDisplay) against Discord's 40 per message, so
 * the rest stay as text.
 */
export const MAX_THEMATIC_BREAKS_PER_PAGE = 8;

/**
 * The line `markThematicBreaks` puts in place of a thematic break until a page
 * is built. Private-use, so a model cannot plausibly write it. It is as long
 * as `---`, the text a break past the per-page allowance turns back into, so
 * restoring it never makes a page longer than the paging measured, and a break
 * line carries no other content that a page cut could lose.
 */
export const THEMATIC_BREAK_MARK = "\uE000".repeat(3);

/**
 * Replaces each thematic break line outside code fences with
 * THEMATIC_BREAK_MARK. It runs over the whole answer before paging, because a
 * fence can span pages and a page alone cannot tell whether it is inside one.
 */
export function markThematicBreaks(text: string): string {
  return markNormalizedThematicBreaks(text.replaceAll("\r\n", "\n"));
}

function markNormalizedThematicBreaks(text: string, replacements?: TextReplacement[]): string {
  return transformOutsideCodeFences(text, (outside, offset) =>
    outside
      .split("\n")
      .map((line) => {
        const start = offset;
        offset += line.length + 1;
        if (!THEMATIC_BREAK.test(line)) return line;
        replacements?.push({
          start,
          end: start + line.length,
          outputLength: THEMATIC_BREAK_MARK.length,
        });
        return THEMATIC_BREAK_MARK;
      })
      .join("\n"),
  );
}

interface ReplacementPosition {
  offset: number;
  withinReplacement: number;
}

function inputPosition(offset: number, replacements: TextReplacement[]): ReplacementPosition {
  let delta = 0;
  for (const { start, end, outputLength } of replacements) {
    const outputStart = start + delta;
    if (offset <= outputStart) break;
    if (offset < outputStart + outputLength) {
      return { offset: start, withinReplacement: offset - outputStart };
    }
    delta += outputLength - (end - start);
  }
  return { offset: offset - delta, withinReplacement: 0 };
}

function outputOffset(
  offset: number,
  withinReplacement: number,
  replacements: TextReplacement[],
): number {
  let delta = 0;
  for (const { start, end, outputLength } of replacements) {
    if (offset < start) break;
    if (offset < end) {
      return start + delta + Math.min(outputLength, offset - start + withinReplacement);
    }
    delta += outputLength - (end - start);
  }
  return offset + delta;
}

export interface MessageSourcePosition {
  offset: number;
  withinLink: number;
  withinBreak: number;
}

interface PreparedMessageText {
  text: string;
  sourcePosition: (offset: number) => MessageSourcePosition;
  preparedOffset: (position: MessageSourcePosition) => number;
}

/** A fixed page needs a source position because new text can shorten a link label on that page. */
export function prepareStreamingText(linked: LinkedMessageText): PreparedMessageText {
  const lineEndings: TextReplacement[] = [];
  const normalized = linked.text.replace(/\r\n/gu, (_lineEnding: string, start: number) => {
    lineEndings.push({ start, end: start + 2, outputLength: 1 });
    return "\n";
  });
  const breaks: TextReplacement[] = [];
  const text = markNormalizedThematicBreaks(normalized, breaks);

  return {
    text,
    sourcePosition: (offset): MessageSourcePosition => {
      const beforeBreaks = inputPosition(offset, breaks);
      const beforeNormalization = inputPosition(beforeBreaks.offset, lineEndings);
      const beforeLinks = inputPosition(beforeNormalization.offset, linked.replacements);
      return {
        offset: beforeLinks.offset,
        withinLink: beforeLinks.withinReplacement,
        withinBreak: beforeBreaks.withinReplacement,
      };
    },
    preparedOffset: ({ offset, withinLink, withinBreak }): number => {
      const afterLinks = outputOffset(offset, withinLink, linked.replacements);
      const afterNormalization = outputOffset(afterLinks, 0, lineEndings);
      return outputOffset(afterNormalization, withinBreak, breaks);
    },
  };
}

/**
 * Splits a page at the break lines `markThematicBreaks` left, so each can be
 * drawn as a Separator. Empty segments (a break at the start or end of the
 * page, or two in a row) are dropped: at a page boundary the page break itself
 * separates the text. Breaks past the per-page allowance become `---` text.
 * A page cut can split a mark line; the cut-off pieces are dropped.
 */
export function splitAtThematicBreaks(text: string): string[] {
  const segments: string[] = [];
  let current: string[] = [];
  for (const line of text.split("\n")) {
    if (line === THEMATIC_BREAK_MARK && segments.length < MAX_THEMATIC_BREAKS_PER_PAGE) {
      const segment = current.join("\n");
      if (segment.trim().length > 0) segments.push(segment);
      current = [];
      continue;
    }
    // A line of only one or two mark characters is a mark cut by a page boundary.
    if (/^\uE000{1,2}$/u.test(line)) continue;
    current.push(line === THEMATIC_BREAK_MARK ? "---" : line);
  }
  const last = current.join("\n");
  if (last.trim().length > 0) segments.push(last);
  // A page holding only breaks (an answer of just `---`, or a break pushed onto
  // a page of its own) still needs non-empty text.
  return segments.length > 0 ? segments : ["---"];
}

function addBadgeAndBody(
  container: ContainerBuilder,
  params: ChatContainerBaseParams,
  {
    reasoning,
    toolItems = [],
    omitEmptyBody = false,
    body = [],
    omitBadge = false,
  }: Pick<
    FinalContainerParams,
    "reasoning" | "toolItems" | "omitEmptyBody" | "body" | "omitBadge"
  > = {},
): void {
  if (params.isFirst && !omitBadge) {
    container.addTextDisplayComponents((td) => td.setContent(badgeText(params.modelName)));
  }
  if (reasoning || toolItems.length > 0)
    container.addCollapsibleComponents((collapsible) => {
      collapsible.setId(REASONING_COMPONENT_ID);
      if (reasoning) {
        const { text, description, needsFile } = reasoning;
        collapsible.addItems((item) => {
          item.setLabel(REASONING_LABEL);
          if (description) item.setDescription(description);
          if (text) item.addTextDisplayComponents((td) => td.setContent(text));
          if (needsFile) item.addFileComponents((file) => file.setURL("attachment://reasoning.md"));
          return item;
        });
      }
      for (const { label, text } of toolItems)
        collapsible.addItems((item) =>
          item.setLabel(label).addTextDisplayComponents((td) => td.setContent(text)),
        );
      return collapsible;
    });
  // Paging leaves the first page empty when a link at the start of the answer
  // only fits a page without the reasoning; the answer starts on the next page.
  // `reasoning` can be absent here: nothing of it may fit once its file is refused.
  const isEmpty = body.length === 0 && !params.text.trim();
  if (isEmpty && (omitEmptyBody || (params.isFirst && !params.isLast))) return;
  const parts =
    body.length > 0
      ? body
      : splitAtThematicBreaks(params.text || EMPTY_TEXT_PLACEHOLDER).flatMap(
          (text, index): MathPagePart[] => [
            ...(index > 0 ? [{ kind: "separator" as const }] : []),
            { kind: "text", text },
          ],
        );
  for (const part of parts) {
    if (part.kind === "separator") {
      // A visible divider. The footer's Separator has none, which is how
      // readers of a page tell the two apart (discordMessageNormalizer).
      container.addSeparatorComponents((sep) =>
        sep.setDivider(true).setSpacing(SeparatorSpacingSize.Small),
      );
    } else if (part.kind === "math" && part.image) {
      addArtifacts(container, [part.image]);
    } else {
      const content = part.kind === "text" ? part.text : part.fallback;
      container.addTextDisplayComponents((td) => td.setContent(content));
    }
  }
}

function addRegenerateButton(
  container: ContainerBuilder,
  { isLast, regenerateMessageId }: { isLast: boolean; regenerateMessageId?: MessageId },
): void {
  if (isLast && regenerateMessageId)
    container.addActionRowComponents(createRegenerateRow(regenerateMessageId));
}

/** One gallery for the images, then each file on its own. The caller sends the files under the same names. */
export function addArtifacts(
  container: ContainerBuilder,
  artifacts: readonly ResponseArtifact[],
): void {
  const images = artifacts.filter(({ kind }) => kind === "image");
  if (images.length > 0) {
    container.addMediaGalleryComponents((gallery) =>
      gallery.addItems(
        images.map(({ filename, description }) => {
          const item = new MediaGalleryItemBuilder().setURL(`attachment://${filename}`);
          return description ? item.setDescription(description) : item;
        }),
      ),
    );
  }
  for (const { kind, filename } of artifacts) {
    if (kind === "file")
      container.addFileComponents((file) => file.setURL(`attachment://${filename}`));
  }
}

export interface StreamingContainerParams extends ChatContainerBaseParams {
  /** 停止ボタンの custom_id に埋め込む、トリガーとなったユーザー入力メッセージの ID */
  triggerMessageId: MessageId;
  /** 停止ボタンの横に出す文字列。省略時は `STREAMING_LABEL` */
  label?: string;
}

/**
 * ストリーミング中の Container を構築する。
 * 停止ボタン（Section accessory）は isLast の message にのみ配置する。
 */
export function buildStreamingContainer(params: StreamingContainerParams): ContainerBuilder {
  const container = new ContainerBuilder().setAccentColor(params.color);
  // A tool can run before any text, and the label already says that the reply is being made.
  addBadgeAndBody(container, params, { omitEmptyBody: params.isLast });

  if (params.isLast) {
    container.addSeparatorComponents((sep) =>
      sep.setDivider(false).setSpacing(SeparatorSpacingSize.Small),
    );
    container.addSectionComponents((section) =>
      section
        .addTextDisplayComponents((td) => td.setContent(params.label ?? STREAMING_LABEL))
        .setButtonAccessory(createStopButton(params.triggerMessageId)),
    );
  }

  return container;
}

export interface FinalContainerParams extends ChatContainerBaseParams {
  /** For a page that goes on with a reply whose first page names the model. */
  omitBadge?: boolean;
  metadata: FinalMetadata;
  /** 全 message 数（footer のページ番号表示に使用）。isLast の message でのみ参照される */
  pageInfo?: { page: number; total: number };
  /** The answer in parts, with math drawn as images, in place of `text`. */
  body?: readonly MathPagePart[];
  /** Reasoning shown between the badge and the answer on the first page. */
  reasoning?: FittedReasoning;
  /** The calls of MCP tools, foldable one by one below the reasoning. */
  toolItems?: readonly UsedToolItem[];
  /** `formatSearchResultLinks()` output, shown closed right after the answer. */
  searchLinks?: readonly string[];
  /** Shown between the answer and the warning. */
  artifacts?: readonly ResponseArtifact[];
  /** `buildWarningText()` output, shown right before the footer. */
  warning?: string;
  /** Leaves an empty body out instead of writing EMPTY_TEXT_PLACEHOLDER. */
  omitEmptyBody?: boolean;
  /** The message to answer again; puts the regenerate button at the end of the last page. */
  regenerateMessageId?: MessageId;
}

/** Component id of the warnings about a reply, by which readers of a page keep them out of the answer. */
export const WARNING_COMPONENT_ID = 1_000_001;

/** Component id of the Collapsible with the links of a web search, by which readers of a page find them. */
export const SEARCH_LINKS_COMPONENT_ID = 1_000_002;
/** Component id of the Collapsible with one code execution (shellResultPublisher). */
export const SHELL_RUN_COMPONENT_ID = 1_000_003;

/** What the links take of a page's text budget; the label is not counted. */
export function searchLinksBudget(links: readonly string[]): TextBudget {
  return measureTextBudget(links.join("\n"));
}

function addSearchLinks(container: ContainerBuilder, links: readonly string[]): void {
  if (links.length === 0) return;
  container.addCollapsibleComponents((collapsible) =>
    collapsible
      .setId(SEARCH_LINKS_COMPONENT_ID)
      .addItems((item) =>
        item
          .setLabel(`検索結果 ${links.length} 件`)
          .addTextDisplayComponents((td) => td.setContent(links.join("\n"))),
      ),
  );
}

/** One line per warning. The warnings are fixed sentences of the bot's own, so nothing is escaped. */
export function buildWarningText(warnings: readonly string[]): string | undefined {
  return warnings.length > 0 ? warnings.map((text) => `-# ⚠️ ${text}`).join("\n") : undefined;
}

/**
 * 完了時の Container を構築する。
 * footer のページ番号（"ページ n/N"）は pageInfo.total > 1 のとき全 message に表示する
 * （旧 embed 実装の挙動）。LLM 詳細情報（Tokens/Cost 等）は isLast かつ showLlmDetails 有効・
 * usage ありの場合のみ末尾に追加する。Section は使わない（ボタン不要な状態のため）。
 */
export function buildFinalContainer(params: FinalContainerParams): ContainerBuilder {
  const container = new ContainerBuilder().setAccentColor(params.color);
  addBadgeAndBody(container, params, {
    ...params,
    reasoning: params.isFirst ? params.reasoning : undefined,
  });
  addSearchLinks(container, params.searchLinks ?? []);
  addArtifacts(container, params.artifacts ?? []);
  const { warning } = params;
  if (warning) {
    container.addTextDisplayComponents((td) => td.setId(WARNING_COMPONENT_ID).setContent(warning));
  }

  // LLM 詳細情報は末尾 message のみ。非末尾 message は showDetails: false 相当にしてページ番号のみにする
  const footerMetadata: FinalMetadata = params.isLast ? params.metadata : { showDetails: false };
  const footerText = buildFinalFooterText(footerMetadata, params.pageInfo);
  if (footerText) {
    container.addSeparatorComponents((sep) =>
      sep.setDivider(false).setSpacing(SeparatorSpacingSize.Small),
    );
    container.addTextDisplayComponents((td) => td.setContent(footerText));
  }
  addRegenerateButton(container, params);

  return container;
}

/** What one final page leaves of the per-message TextDisplay budget after its body, badge, and footer. */
export function remainingPageBudget(
  body: string,
  badgeModelName: string | undefined,
  footer: TextBudget,
): TextBudget {
  const bodyBudget = measureTextBudget(body);
  const badge = badgeModelName ? measureTextBudget(badgeText(badgeModelName)) : ZERO_TEXT_BUDGET;
  return {
    chars: MAX_TOTAL_CHARS_PER_MESSAGE - bodyBudget.chars - badge.chars - footer.chars,
    bytes: MAX_TOTAL_BYTES_PER_MESSAGE - bodyBudget.bytes - badge.bytes - footer.bytes,
  };
}

/**
 * Component id of the Collapsible with the reasoning and the calls of MCP tools, and of the spoiler TextDisplay in replies sent before
 * it. Readers of the conversation (discordMessageNormalizer) and the e2e reader tell the reasoning
 * from the answer by this id, never by its text, which the model could imitate.
 */
export const REASONING_COMPONENT_ID = 1_000_000;
export const REASONING_LABEL = "推論";
const REASONING_TRUNCATED_NOTE = "長いため途中までです。全文は reasoning.md にあります。";
const REASONING_CUT_NOTE = "長いため途中までです。";
const REASONING_FILE_ONLY_NOTE = "長いため、全文は reasoning.md にあります。";
/** Below this many characters of room the reasoning is not worth showing inline; only the file is attached. */
const REASONING_MIN_INLINE_CHARS = 200;

/** At least one of `text` and `needsFile` is set: a Collapsible item cannot be empty. */
export interface FittedReasoning {
  /** The reasoning, or the part of it that fits; absent when too little fits to be worth showing. */
  text?: string;
  /** Shown under the label while the reasoning is closed; says that it was cut. */
  description?: string;
  /** The reasoning was cut, so the full text must be attached as reasoning.md. */
  needsFile: boolean;
}

/** Room kept on the first page for the reasoning, so a long answer does not leave it nothing. */
const REASONING_RESERVE: TextBudget = { chars: 1500, bytes: 4500 };

/**
 * What to take off the first page's budget before splitting the answer when
 * reasoning will be shown: all of it when short, otherwise REASONING_RESERVE.
 */
export function reasoningReserve(reasoning: string): TextBudget {
  if (!reasoning.trim()) return ZERO_TEXT_BUDGET;
  const whole = measureTextBudget(reasoning);
  return {
    chars: Math.min(whole.chars, REASONING_RESERVE.chars),
    bytes: Math.min(whole.bytes, REASONING_RESERVE.bytes),
  };
}

/**
 * The provider-authored reasoning for the Collapsible above the answer. Discord counts the text
 * inside it, though not its label and description, against the message's TextDisplay budget, so
 * `remaining` is what the page left; reasoning that does not fit is cut there and the full text
 * goes to reasoning.md. Without `canAttach` nothing refers to reasoning.md, for a page Discord
 * refused with its files. Undefined when there is nothing to show.
 */
export function fitReasoning(
  reasoning: string,
  remaining: TextBudget,
  canAttach = true,
): FittedReasoning | undefined {
  if (!reasoning.trim()) return undefined;
  const whole = measureTextBudget(reasoning);
  if (whole.chars <= remaining.chars && whole.bytes <= remaining.bytes) {
    return { text: reasoning, needsFile: false };
  }
  const ellipsis = measureTextBudget("…");
  const maxChars = remaining.chars - ellipsis.chars;
  const maxBytes = remaining.bytes - ellipsis.bytes;
  const cut =
    maxChars < REASONING_MIN_INLINE_CHARS || maxBytes < REASONING_MIN_INLINE_CHARS
      ? ""
      : cutBeforeSplitLink(reasoning, maxChars, maxBytes);
  if (!cut.trim()) {
    return canAttach ? { description: REASONING_FILE_ONLY_NOTE, needsFile: true } : undefined;
  }
  return {
    text: `${cut}…`,
    description: canAttach ? REASONING_TRUNCATED_NOTE : REASONING_CUT_NOTE,
    needsFile: canAttach,
  };
}

/** The start of `text` that fits, ending before a link that the cut would split. */
function cutBeforeSplitLink(text: string, maxChars: number, maxBytes: number): string {
  const cut = splitTextByCharsAndBytes(text, maxChars, maxBytes)[0] ?? "";
  for (let cursor = 0; cursor < cut.length; ) {
    const link = readLinkAt(text, cursor);
    if (link && cursor + link.length > cut.length) return text.slice(0, cursor);
    cursor += link?.length ?? 1;
  }
  return cut;
}

export interface StoppedContainerParams extends ChatContainerBaseParams {
  reason?: StopReason;
  elapsedSeconds: number;
  /** 受信済み文字数（Abort 時点までに届いた実テキスト長）。0 なら footer に含めない */
  receivedChars: number;
  /** As in `FinalMetadata`. */
  note?: string;
  /** As in `FinalContainerParams`. */
  regenerateMessageId?: MessageId;
}

/**
 * 停止時の Container を構築する。
 * usage は取得できないため Tokens は含めず、経過秒数と受信済み文字数を footer に表示する。
 * Section は使わない。
 */
export function buildStoppedContainer(params: StoppedContainerParams): ContainerBuilder {
  const container = new ContainerBuilder().setAccentColor(params.color);
  addBadgeAndBody(container, params);

  if (params.isLast) {
    container.addSeparatorComponents((sep) =>
      sep.setDivider(false).setSpacing(SeparatorSpacingSize.Small),
    );
    container.addTextDisplayComponents((td) =>
      td.setContent(
        buildStoppedFooterText(
          params.elapsedSeconds,
          params.receivedChars,
          params.reason,
          params.note,
        ),
      ),
    );
  }
  addRegenerateButton(container, params);

  return container;
}

/** エラー表示用の Container を構築する（accent: RED、単一 TextDisplay） */
export function buildErrorContainer(message: string, title = "エラー"): ContainerBuilder {
  // The message can quote user input (an unknown model ID can be up to 6000
  // characters), and a TextDisplay over 4000 characters throws while building.
  const content = `## ⚠️ ${title}\n\n${message}`;
  return new ContainerBuilder()
    .setAccentColor(EmbedColors.RED)
    .addTextDisplayComponents((td) => td.setContent(ellipsizeUtf16(content, 4000)));
}

/** 成功通知用の Container を構築する（accent: BLURPLE、単一 TextDisplay） */
export function buildSuccessNoticeContainer(message: string, title?: string): ContainerBuilder {
  const content = title ? `## ${title}\n\n${message}` : message;
  return new ContainerBuilder()
    .setAccentColor(EmbedColors.BLURPLE)
    .addTextDisplayComponents((td) => td.setContent(content.slice(0, 4000)));
}

/** interaction.reply / followUp 用の通知 Components V2 payload を構築する */
export function toNoticePayload(
  container: ContainerBuilder,
  ephemeral = false,
): InteractionReplyOptions {
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0),
    allowedMentions: { parse: [] },
  };
}

/** embed を使っていた interaction reply を edit するときの Components V2 payload を構築する */
export function toNoticeEditPayload(container: ContainerBuilder): {
  components: ContainerBuilder[];
  embeds: [];
  flags: MessageFlags.IsComponentsV2;
  allowedMentions: { parse: [] };
} {
  return {
    components: [container],
    embeds: [],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

// --- 送信 payload ヘルパ ---
// allowedMentions / flags を必ず内包し、呼び出し側で上書きできない形にする（mention 漏れ事故防止）。

/** channel.send 用の Components V2 payload を構築する */
export function toComponentsV2Payload(
  container: ContainerBuilder,
  files?: MessageCreateOptions["files"],
): MessageCreateOptions {
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
    ...(files && { files }),
  };
}

/** message.edit 用の Components V2 payload を構築する */
export function toComponentsV2EditPayload(
  container: ContainerBuilder,
  files?: MessageEditOptions["files"],
): MessageEditOptions {
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
    // An edit without files clears attachments: discord.js keeps them when
    // `attachments` is omitted, so an error or stopped page rewritten after
    // the final page would otherwise keep reasoning.md.
    ...(files ? { files } : { attachments: [] }),
  };
}

/** message.reply 用の Components V2 payload を構築する（repliedUser: false も強制） */
export function toComponentsV2ReplyPayload(container: ContainerBuilder): MessageReplyOptions {
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [], repliedUser: false },
  };
}
