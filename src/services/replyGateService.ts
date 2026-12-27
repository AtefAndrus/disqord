import type { DecisionsNoulQuestion, IDecisionsClient } from "../llm/openrouter";
import type { ApiKeySource } from "../types";
import {
  formatExpression,
  type NormalizedAttachment,
  type NormalizedMessage,
} from "../utils/discordMessageNormalizer";
import { errorName } from "../utils/errorName";
import { logger } from "../utils/logger";
import { estimateTextTokens } from "../utils/tokenEstimate";

export const REPLY_GATE_MODEL = "typesafe/jev-1.14";
export const REPLY_GATE_TIMEOUT_MS = 3000;

export function buildReplyGateQuestion(botName: string): DecisionsNoulQuestion {
  return {
    type: "noul",
    instructions: `Discord のチャンネルに常駐する AI アシスタント「${botName}」が、新しい発言に返答すべきかを判定する。`,
    criteria: {
      true: `${botName} に向けた発言（名前で呼ぶ、${botName} の直前の回答への続きの質問）、または参加者が答えや作業を求めていて ${botName} が役に立つ発言。調べれば答えの出る外部の事実（作品、製品、出来事、用語など）について、特定の人ではなく場に向けた疑問文。リンクや画像を共有して感想を添えただけの発言は含まない。`,
      false: `人どうしで続いている会話、相づちや感想、特定の人に向けた発言、${botName} の回答への礼や人どうしの反応。${botName} に黙る、口を挟まないよう求める発言（${botName} に向けていても黙る）。${botName} に答えを求めず、${botName} の仕組みや挙動について人どうしで推測や感想を述べる発言。独り言やメモ。`,
    },
  };
}

interface ReplyGateMessage {
  kind?: NormalizedMessage["kind"];
  /** A reply of the bot's that the gate chose, rather than one it was called for. */
  autoReply?: boolean;
  author: string;
  text: string;
  poll?: string;
  attachments: (Pick<NormalizedAttachment, "kind" | "filename"> | NormalizedAttachment)[];
}

/**
 * The question names the bot, so the bot's own replies (author "assistant"
 * in the window) and mentions of it (`<@id>` in raw content) are rewritten
 * to that name; otherwise "a follow-up to the bot's answer" has nothing in
 * the state to match. Any other user mention becomes `@メンバー`: a bare id
 * does not tell the model the message is addressed to a person, and Jev
 * scored "<@id> この英文訳せる？" as one for the bot. Names are not looked up,
 * since the window keeps no member data and a lookup per mention would delay
 * every judged message.
 */
export function nameMentions(text: string, botName: string, botUserId: string): string {
  return text.replace(/<@!?(\d+)>/g, (_, id: string) =>
    id === botUserId ? `@${botName}` : "@メンバー",
  );
}

/**
 * A reply the gate chose is marked `（自動応答）`. Without the mark, every
 * reply reads as one the bot was asked for, so after a run of unasked replies
 * the next person's message reads as a follow-up to the bot.
 */
function formatMessage(
  message: ReplyGateMessage,
  botName: string,
  botUserId: string,
  text = joinBatch([], bodyOf(message, botName, botUserId)).text,
): string {
  const author =
    message.kind === "assistant"
      ? `${botName}${message.autoReply ? AUTO_REPLY_MARK : ""}`
      : message.author;
  const labels = {
    image: "画像",
    pdf: "PDF",
    audio: "ファイル",
    video: "ファイル",
    other: "ファイル",
  };
  const attachments = message.attachments.map((attachment) =>
    "expression" in attachment && attachment.expression
      ? formatExpression(attachment)
      : `[${labels[attachment.kind]} ${attachment.filename}]`,
  );
  return `${author}: ${text}${attachments.map((label) => ` ${label}`).join("")}`;
}

function bodyOf(message: ReplyGateMessage, botName: string, botUserId: string): string {
  return nameMentions([message.text, message.poll].filter(Boolean).join("\n"), botName, botUserId);
}

/**
 * Cuts a batch at its start, because its last message is the one most likely to hold the request.
 * `whole` counts the fragments, from the latest, that are in `text` in full.
 */
function joinBatch(fragments: readonly string[], last: string): { text: string; whole: number } {
  const lastChars = Array.from(last);
  if (lastChars.length > MAX_MESSAGE_CHARS)
    return { text: `${lastChars.slice(0, MAX_MESSAGE_CHARS).join("")}…`, whole: 0 };
  const chars = Array.from([...fragments, last].filter(Boolean).join("\n"));
  if (chars.length <= MAX_MESSAGE_CHARS) return { text: chars.join(""), whole: fragments.length };
  let length = lastChars.length;
  let whole = 0;
  for (const fragment of fragments.toReversed()) {
    // As in the join above, a text without characters takes no separator.
    if (fragment) length += (length > 0 ? 1 : 0) + Array.from(fragment).length;
    if (length > MAX_MESSAGE_CHARS) break;
    whole += 1;
  }
  return { text: `…${chars.slice(-MAX_MESSAGE_CHARS).join("")}`, whole };
}

export const AUTO_REPLY_MARK = "（自動応答）";
const MAX_MESSAGE_CHARS = 400;

export function buildReplyGateState(input: {
  botName: string;
  botUserId: string;
  /** The last message of the batch, with the attachments of the whole batch. */
  current: ReplyGateMessage;
  /** The same person's messages just before `current`, judged as one message with it. */
  fragments?: readonly { id: string; text: string }[];
  conversation?: { messages: NormalizedMessage[]; replyTarget?: NormalizedMessage };
  isReplyToBot: boolean;
  /** Whether a bot reply in the conversation was one the gate chose. */
  isAutoReply?: (message: NormalizedMessage) => boolean;
}): Record<string, unknown> {
  const format = (message: ReplyGateMessage | NormalizedMessage): string =>
    formatMessage(
      "exchangeId" in message && message.kind === "assistant"
        ? { ...message, autoReply: input.isAutoReply?.(message) ?? false }
        : message,
      input.botName,
      input.botUserId,
    );
  const fragments = input.fragments ?? [];
  const joined = joinBatch(
    fragments.map(({ text }) => nameMentions(text, input.botName, input.botUserId)),
    bodyOf(input.current, input.botName, input.botUserId),
  );
  const newMessage = formatMessage(input.current, input.botName, input.botUserId, joined.text);
  const inNewMessage = new Set(
    fragments.slice(fragments.length - joined.whole).map(({ id }) => id),
  );
  if (!input.conversation) {
    return {
      bot_name: input.botName,
      new_message: newMessage,
      is_reply_to_bot: input.isReplyToBot,
    };
  }
  const target = input.conversation.replyTarget;
  // The reply target is its own field, so it neither takes one of the 20 places nor counts twice.
  const recent = input.conversation.messages
    .filter((message) => message.id !== target?.id && !inNewMessage.has(message.id))
    .slice(-20)
    .map(format);
  const replyTarget = target ? format(target) : undefined;
  let tokens =
    estimateTextTokens(newMessage) +
    (replyTarget ? estimateTextTokens(replyTarget) : 0) +
    recent.reduce((total, message) => total + estimateTextTokens(message), 0);
  // Required messages and attachment labels stay intact even if they alone exceed the budget.
  while (tokens > 3000 && recent.length > 0) {
    tokens -= estimateTextTokens(recent.shift() as string);
  }
  return {
    bot_name: input.botName,
    recent_messages: recent,
    ...(replyTarget !== undefined && { reply_target: replyTarget }),
    new_message: newMessage,
  };
}

interface ReplyGateInput {
  cancelled?: () => boolean;
  guildId: string;
  channelId: string;
  messageId: string;
  state: Record<string, unknown>;
  botName: string;
}

export interface IReplyGateService {
  judge(
    input: ReplyGateInput,
    client: IDecisionsClient,
    source: ApiKeySource,
  ): Promise<"reply" | "silent">;
  wasSilenced(messageId: string): boolean;
  /** Whether this message was answered because the gate chose it (or failed and fell back to replying). */
  wasAnswered(messageId: string): boolean;
}

/** Both are kept as long as the conversation window looks back (`WINDOW_RAW_AGE_MS`). */
const REMEMBER_MS = 60 * 60 * 1000;

export class ReplyGateService implements IReplyGateService {
  private readonly silenced = new Map<string, number>();
  private readonly answered = new Map<string, number>();

  constructor(
    private readonly client: IDecisionsClient,
    private readonly threshold: number,
    private readonly now: () => number = Date.now,
  ) {}

  async judge(
    input: ReplyGateInput,
    client: IDecisionsClient = this.client,
    source: ApiKeySource = "default",
  ): Promise<"reply" | "silent"> {
    this.prune();
    const startedAt = this.now();
    const meta = {
      guildId: input.guildId,
      channelId: input.channelId,
      messageId: input.messageId,
      threshold: this.threshold,
    };
    try {
      const result = await client.decideNoul(
        {
          model: REPLY_GATE_MODEL,
          state: input.state,
          questions: { should_reply: buildReplyGateQuestion(input.botName) },
        },
        "should_reply",
        AbortSignal.timeout(REPLY_GATE_TIMEOUT_MS),
      );
      const decision = result.noul >= this.threshold ? "reply" : "silent";
      if (!input.cancelled?.())
        (decision === "silent" ? this.silenced : this.answered).set(
          input.messageId,
          this.now() + REMEMBER_MS,
        );
      logger.info("Reply gate", {
        ...meta,
        decision,
        noul: result.noul,
        elapsed: this.now() - startedAt,
        cost: result.cost,
        model: result.model ?? REPLY_GATE_MODEL,
      });
      return decision;
    } catch (error) {
      const status =
        typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
      const silent =
        source !== "default" &&
        typeof status === "number" &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429;
      logger.info("Reply gate", {
        ...meta,
        decision: silent ? "silent" : "error",
        elapsed: this.now() - startedAt,
        model: REPLY_GATE_MODEL,
        error: typeof status === "number" ? status : errorName(error),
      });
      if (!input.cancelled?.())
        (silent ? this.silenced : this.answered).set(input.messageId, this.now() + REMEMBER_MS);
      return silent ? "silent" : "reply";
    }
  }

  wasSilenced(messageId: string): boolean {
    this.prune();
    return this.silenced.has(messageId);
  }

  wasAnswered(messageId: string): boolean {
    this.prune();
    return this.answered.has(messageId);
  }

  private prune(): void {
    const now = this.now();
    for (const map of [this.silenced, this.answered]) {
      for (const [id, expiry] of map) {
        if (expiry <= now) map.delete(id);
      }
    }
  }
}
