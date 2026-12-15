import { AttachmentBuilder, type Message, MessageType, type Poll } from "discord.js";
import type { ReplyGeneration } from "../../db/repositories/replyRecord";
import { ApiKeyUnreadableError, AppError } from "../../errors";
import { formatSearchResultLinks, type WebSearchEngine } from "../../llm/tools/webSearch";
import type { IApiKeyService } from "../../services/apiKeyService";
import { parseAttachments, parseExpressionImages } from "../../services/attachmentParser";
import type { IChatService } from "../../services/chatService";
import {
  type ConversationWindowContext,
  type ConversationWindowService,
  untilAborted,
} from "../../services/conversationWindow";
import type { ICronService } from "../../services/cronService";
import { CronToolSession } from "../../services/cronToolContext";
import { DiscordActionService } from "../../services/discordActionService";
import { DiscordInfoService } from "../../services/discordInfoService";
import {
  type AuthorizationChannelLike,
  type AuthorizationMessageLike,
  reauthorizeConversationAccess,
} from "../../services/messageAuthorization";
import type { IModelService } from "../../services/modelService";
import {
  type IReactionGateService,
  keepsLastBotMessage,
  MAX_REACTION_GATE_CHARS,
  withBotMessageEnd,
} from "../../services/reactionGateService";
import {
  buildReplyGateState,
  type IReplyGateService,
  nameMentions,
} from "../../services/replyGateService";
import type { IReplyRecordService } from "../../services/replyRecordService";
import type { ISettingsService } from "../../services/settingsService";
import type { ResolvedApiKey } from "../../types";
import { isAutoReplyChannel } from "../../utils/autoReplyChannel";
import {
  badgeText,
  buildErrorContainer,
  buildFinalContainer,
  buildStoppedContainer,
  buildStoppedFooterText,
  buildStreamingContainer,
  estimateFinalFooterBudget,
  type FinalMetadata,
  fitReasoning,
  measureTextBudget,
  reasoningReserve,
  remainingPageBudget,
  type StopReason,
  splitTextIntoMessages,
  toComponentsV2EditPayload,
  toComponentsV2Payload,
  toComponentsV2ReplyPayload,
  ZERO_TEXT_BUDGET,
} from "../../utils/chatContainerBuilder";
import { createGuildEmojiCache, readEmojiShortcode } from "../../utils/customEmoji";
import {
  authorNames,
  formatExpression,
  formatPoll,
  normalizeExpressions,
  type RawDiscordMessage,
  type RawDiscordPoll,
} from "../../utils/discordMessageNormalizer";
import { getColorForModel } from "../../utils/embedBuilder";
import { logger } from "../../utils/logger";
import {
  createMessageRefResolver,
  type LinkedMessageText,
  linkMessageRefs,
  linkMessageRefsWithPositions,
} from "../../utils/messageRefLinks";
import { type DeleteOwnMessage, DiscordStreamingUpdater } from "./streamingUpdater";

const GIF_SERVICE_HOSTS = ["klipy.com", "tenor.com", "giphy.com"];
const GIF_EMBED_WAIT_MS = 1_500;

function hasGifServiceUrl(content: string): boolean {
  return [...content.matchAll(/https?:\/\/[^\s<>]+/giu)].some(([value]) => {
    const url = URL.parse(value);
    return (
      url &&
      GIF_SERVICE_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
    );
  });
}

async function refreshGifEmbeds(message: Message, raw: RawDiscordMessage): Promise<void> {
  if (raw.embeds?.some(({ type }) => type === "gifv") || !hasGifServiceUrl(raw.content)) return;
  await Bun.sleep(GIF_EMBED_WAIT_MS);
  try {
    const refreshed = await message.channel.messages.fetch({
      message: message.id,
      force: true,
      cache: false,
    });
    raw.embeds = refreshed.embeds.map((embed) => embed.toJSON());
  } catch (error) {
    logger.warn("Failed to refresh a GIF embed", {
      messageId: message.id,
      error: operationError(error),
    });
  }
}

function operationError(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** As long as the reply gate remembers what it silenced, and for the same reason: the event can arrive again. */
const REACTION_ONLY_REMEMBER_MS = 60 * 60 * 1000;
/** The permission checks behind a reaction take over a second; past this the message gets text instead. */
const REACTION_TIMEOUT_MS = 10_000;
const CUSTOM_EMOJI_NAME = /^[a-zA-Z0-9_]{2,32}$/u;

function shouldRespond(
  message: Message,
  botId: string,
  autoReplyChannels: string[],
  parentChannelId: string | null,
): { respond: boolean; isMention: boolean } {
  // discord.js の has() は @everyone と @here にも true を返すため、対象から外す。
  const isMention = message.mentions.has(botId, { ignoreEveryone: true });
  const respond =
    isMention || isAutoReplyChannel(autoReplyChannels, message.channel.id, parentChannelId);
  return { respond, isMention };
}

/**
 * finishReason が "stop" 以外（打ち切り/モデレーション）で終わった最終応答に付ける短い注記。
 * 履歴に積む raw content 自体は変えず、UI 表示にだけ付加する（設計「終了判定マトリクス」）。
 */
function buildFinishReasonNote(
  finishReason: "stop" | "length" | "content_filter",
): string | undefined {
  switch (finishReason) {
    case "length":
      return "応答が最大出力長に達したため途中で打ち切られました";
    case "content_filter":
      return "プロバイダのコンテンツフィルタにより応答が制限されました";
    default:
      return undefined;
  }
}

function messageCreatedAt(message: Message): number {
  return Number.isFinite(message.createdTimestamp) ? message.createdTimestamp : Date.now();
}

function asJson(value: unknown): unknown {
  if (typeof value === "object" && value !== null && "toJSON" in value) {
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function") return toJson.call(value);
  }
  return value;
}

/**
 * Leaves out `results`: discord.js fills every answer's `voteCount` with 0
 * when Discord sent no counts, so unknown and zero cannot be told apart here.
 */
export function toRawDiscordPoll(poll: Poll): RawDiscordPoll {
  return {
    question: { text: poll.question.text },
    answers: [...poll.answers.values()].map((answer) => ({
      answer_id: answer.id,
      poll_media: {
        text: answer.text,
        emoji: answer.emoji ? { id: answer.emoji.id, name: answer.emoji.name } : null,
      },
    })),
    expiry: poll.expiresTimestamp === null ? null : new Date(poll.expiresTimestamp).toISOString(),
    allow_multiselect: poll.allowMultiselect,
  };
}

export function toRawDiscordMessage(message: Message): RawDiscordMessage {
  const attachments = [...message.attachments.values()].map((attachment) => ({
    id: attachment.id,
    filename: attachment.name,
    url: attachment.url,
    content_type: attachment.contentType,
    size: attachment.size,
  }));
  const reference = message.reference
    ? {
        ...(message.reference.channelId !== undefined && {
          channel_id: message.reference.channelId,
        }),
        ...(message.reference.messageId !== undefined && {
          message_id: message.reference.messageId,
        }),
      }
    : null;
  return {
    id: message.id,
    channel_id: message.channel.id,
    guild_id: message.guild?.id ?? null,
    content: message.content,
    timestamp: new Date(messageCreatedAt(message)).toISOString(),
    author: {
      id: message.author.id,
      username: message.author.username ?? message.author.id,
      global_name: message.author.globalName,
      bot: message.author.bot,
    },
    webhook_id: message.webhookId ?? undefined,
    type: message.type,
    components: Array.isArray(message.components)
      ? message.components.map((component) => asJson(component))
      : [],
    attachments,
    embeds: message.embeds?.map((embed) => embed.toJSON()),
    sticker_items: [...(message.stickers?.values() ?? [])].map((sticker) => ({
      id: sticker.id,
      name: sticker.name,
      format_type: sticker.format,
    })),
    message_reference: reference,
    poll: message.poll ? toRawDiscordPoll(message.poll) : null,
    // A pinned message read through discord.js (list_pins) carries its reactions here.
    reactions: [...(message.reactions?.cache.values() ?? [])].map((reaction) => ({
      count: reaction.count,
      emoji: { id: reaction.emoji.id, name: reaction.emoji.name },
      me: reaction.me,
    })),
  };
}

export function createDeleteOwnMessage(
  replyRecordService: IReplyRecordService | undefined,
  triggerMessageId: string | undefined,
  modelName: string,
  color: number,
): DeleteOwnMessage {
  return async (botMessage: Message): Promise<void> => {
    const neutralize = async (): Promise<void> => {
      try {
        const neutralContainer = buildFinalContainer({
          text: "（このメッセージは不要になりました）",
          modelName,
          color,
          isFirst: false,
          isLast: false,
          metadata: { showDetails: false },
        });
        await botMessage.edit(toComponentsV2EditPayload(neutralContainer));
      } catch (neutralizeError) {
        logger.warn("Failed to neutralize bot message", {
          error: operationError(neutralizeError),
          messageId: botMessage.id,
        });
      }
    };

    if (replyRecordService && triggerMessageId) {
      try {
        const removed = await replyRecordService.removePage(botMessage.id);
        if (!removed) throw new Error("removePage returned false");
      } catch (removePageError) {
        logger.warn("Failed to remove reply record, attempting to neutralize instead", {
          error: operationError(removePageError),
          messageId: botMessage.id,
        });
        await neutralize();
        return;
      }
    }
    try {
      await botMessage.delete();
    } catch (deleteError) {
      logger.warn("Failed to delete bot message, attempting to neutralize instead", {
        error: operationError(deleteError),
        messageId: botMessage.id,
      });
      await neutralize();
    }
  };
}

export function createMessageCreateHandler(
  chatService: IChatService,
  settingsService: ISettingsService,
  modelService: IModelService,
  apiKeyService: IApiKeyService,
  options: {
    e2eTesterBotId?: string;
    webSearchEngine?: WebSearchEngine;
    conversationWindow?: ConversationWindowService;
    replyRecordService?: IReplyRecordService;
    cronService?: ICronService;
    replyGate?: IReplyGateService;
    reactionGate?: IReactionGateService;
  } = {},
) {
  // Deleting the reply record is what ends a reaction-only reply, and the record is also what stops
  // a repeated event; these take its place.
  const answeredWithReaction = new Set<string>();
  const getGuildEmojis = createGuildEmojiCache();

  return async function onMessageCreate(message: Message): Promise<void> {
    // Bots are ignored, with one exception: the e2e tester bot, so that
    // `bun run e2e` can drive the real message path. This bot's own messages
    // stay ignored even if the tester id is misconfigured to its own id,
    // which would otherwise make it answer itself forever.
    const isE2eTester =
      options.e2eTesterBotId !== undefined &&
      message.author.id === options.e2eTesterBotId &&
      message.author.id !== message.client.user?.id;
    if (message.author.bot && !isE2eTester) {
      return;
    }

    // システムメッセージ（スレッド作成通知等）を無視
    if (message.type !== MessageType.Default && message.type !== MessageType.Reply) {
      return;
    }

    if (!message.guild) {
      return;
    }

    const botId = message.client.user?.id;
    if (!botId) {
      return;
    }

    // Guild設定を取得して応答判定
    const settings = await settingsService.getGuildSettings(message.guild.id);
    const parentChannelId = message.channel.isThread() ? message.channel.parentId : null;
    if (
      settings.allowedChannels !== null &&
      !settings.allowedChannels.includes(message.channel.id) &&
      (!parentChannelId || !settings.allowedChannels.includes(parentChannelId))
    ) {
      return;
    }
    const { respond, isMention } = shouldRespond(
      message,
      botId,
      settings.autoReplyChannels,
      parentChannelId,
    );

    if (!respond) {
      return;
    }

    const directMention = message.mentions.has(botId, { ignoreEveryone: true, ignoreRoles: true });
    let payer: ResolvedApiKey | null;
    try {
      payer = directMention
        ? apiKeyService.resolveForMention(message.author.id, message.guild.id)
        : apiKeyService.resolveForGuild(message.guild.id);
    } catch (error) {
      if (!(error instanceof ApiKeyUnreadableError)) throw error;
      logger.warn("OpenRouter key unreadable", { guildId: message.guild.id });
      if (directMention)
        await message.reply(toComponentsV2ReplyPayload(buildErrorContainer(error.userMessage)));
      return;
    }
    if (!payer) {
      if (directMention)
        await message.reply(
          toComponentsV2ReplyPayload(
            buildErrorContainer("`/connect user` で OpenRouter アカウントを接続してください。"),
          ),
        );
      return;
    }

    const gated =
      !isMention &&
      settings.replyGateEnabled &&
      !settings.freeModelsOnly &&
      options.replyGate !== undefined;
    if (gated && options.replyGate?.wasSilenced(message.id)) return;

    // メンションの場合のみメンション部分を除去
    const rawMessage = toRawDiscordMessage(message);
    if (isMention) await refreshGifEmbeds(message, rawMessage);
    const expressions = normalizeExpressions([rawMessage]);
    const content = isMention ? expressions.text.replace(/<@!?\d+>/g, "").trim() : expressions.text;
    const embeddedExpressions = expressions.attachments.filter(
      ({ expression }) => expression?.label !== "絵文字",
    );
    const pollText = message.poll
      ? formatPoll(toRawDiscordPoll(message.poll), Date.now(), false)
      : "";
    const inputText = [
      content,
      pollText,
      ...embeddedExpressions.map((attachment) => formatExpression(attachment)),
    ]
      .filter(Boolean)
      .join("\n");

    // The tester bot must mention this bot and say something. Without this,
    // two development instances that name each other as tester in an
    // auto-reply channel answer each other forever: their replies are
    // Components V2 messages with empty `content`, which each side would
    // take as a new (empty) request.
    if (isE2eTester && (!isMention || inputText.length === 0)) {
      return;
    }

    if (gated && !inputText && message.attachments.size === 0) return;

    const prepareInput = async (): Promise<
      | {
          parts: Awaited<ReturnType<typeof parseAttachments>>["parts"];
          modelName: string;
          color: number;
        }
      | undefined
    > => {
      // 添付ファイルをパース（画像はそのまま、PDF は data URL 化）
      const attachmentResult = await parseAttachments(message.attachments);

      if (attachmentResult.rejected.length > 0) {
        const rejectionLines = attachmentResult.rejected
          .map((r) => {
            switch (r.reason) {
              case "MISSING_MIME":
                return `- ${r.filename}: MIME を判定できませんでした`;
              case "FETCH_FAILED":
                return `- ${r.filename}: ファイルの取得に失敗しました`;
              case "FILE_TOO_LARGE":
                return `- ${r.filename}: PDF のサイズ上限 (1ファイル 20MB / 合計 40MB) を超えています`;
              default:
                return `- ${r.filename}: サポート外の形式です`;
            }
          })
          .join("\n");
        const errorContainer = buildErrorContainer(
          `添付ファイルを処理できませんでした。\n対応形式: 画像 (PNG / JPEG / GIF / WebP) と PDF (application/pdf)\n\n${rejectionLines}`,
          "添付ファイルエラー",
        );
        await message.reply(toComponentsV2ReplyPayload(errorContainer));
        return;
      }

      if (!inputText && attachmentResult.parts.length === 0) {
        const errorContainer = buildErrorContainer("メッセージを入力してください。", "入力エラー");
        await message.reply(toComponentsV2ReplyPayload(errorContainer));
        return;
      }

      if (!("send" in message.channel)) {
        return;
      }

      // 事前にモデル情報を取得
      const modelName =
        (await modelService.getModelName(settings.defaultModel)) ?? settings.defaultModel;
      const color = getColorForModel(settings.defaultModel);

      // 画像添付がある場合、モデルが画像入力に対応するかを事前判定
      // null（メタ取得不可 / architecture 欠落）は判定不能のため透過し OpenRouter 側に委ねる
      const hasExpressionImages =
        isMention && expressions.attachments.some(({ kind }) => kind === "image");
      const parts = [...attachmentResult.parts];
      if (attachmentResult.hasImage || hasExpressionImages) {
        const capable = await modelService.isMultimodalCapable(settings.defaultModel, "image");
        if (attachmentResult.hasImage && capable === false) {
          const errorContainer = buildErrorContainer(
            `現在のモデル \`${settings.defaultModel}\` は画像入力に対応していません。\n\`/disqord model set\` で画像対応モデルに切り替えてください。`,
            "モデル非対応",
          );
          await message.reply(toComponentsV2ReplyPayload(errorContainer));
          return;
        }
        if (capable === true && hasExpressionImages) {
          parts.push(...(await parseExpressionImages(expressions.attachments)));
        }
      }
      return { parts, modelName, color };
    };

    let prepared = gated ? undefined : await prepareInput();
    if (!gated && !prepared) return;

    // 致命的エラー時のクリーンアップで参照するため、外側 catch と共有できるようにホイストする
    // （初期メッセージ送信前に例外が起きた場合は undefined のまま — cleanupBotMessagesOnFatalError は
    // 空配列を渡されると何もしない）
    let updater: DiscordStreamingUpdater | undefined;
    const guildId = message.guild.id;
    let replyRecordCreated = false;
    // Checked on both sides of createPending: a repeated event can already be past any earlier check
    // when the first one ends and deletes its record, and that can also land while this awaits, after
    // createPending saw the record and before findByTrigger looks for it.
    if (answeredWithReaction.has(message.id)) return;
    if (options.replyRecordService) {
      replyRecordCreated = await options.replyRecordService.createPending({
        triggerMsgId: message.id,
        channelId: message.channel.id,
        guildId,
        createdAt: messageCreatedAt(message),
      });
      if (
        !replyRecordCreated &&
        (answeredWithReaction.has(message.id) ||
          options.replyRecordService.findByTrigger(message.id))
      )
        return;
    }

    const authorizationMessage: AuthorizationMessageLike = {
      channel: message.channel as unknown as AuthorizationChannelLike,
      author: message.author,
      member: message.member,
      client: { user: message.client.user },
    };
    let conversation: ConversationWindowContext | null | undefined;
    if (settings.historyEnabled && options.conversationWindow) {
      try {
        conversation = await options.conversationWindow.build({
          current: rawMessage,
          guildId,
          userId: message.author.id,
          botUserId: botId,
          botUser: message.client.user,
          channel: message.channel as unknown as AuthorizationChannelLike,
          authorizationMessage,
          reauthorize: (budget, signal) =>
            reauthorizeConversationAccess(message as Message<true>, budget, signal),
          historyEnabled: true,
          e2eTesterBotId: options.e2eTesterBotId,
          nodeEnv: process.env.NODE_ENV,
        });
      } catch (error) {
        logger.warn("Failed to build the conversation window", {
          error: operationError(error),
          messageId: message.id,
        });
      }
    }

    const botName = message.guild.members.me?.displayName ?? message.client.user.username;
    const judgedConversation = conversation
      ? {
          messages: conversation.messages,
          replyTarget:
            conversation.replyTarget ??
            (conversation.replyTargetRef === undefined
              ? undefined
              : conversation.messages.find((item) => item.ref === conversation.replyTargetRef)),
        }
      : undefined;
    const judgmentState = (text: string): Record<string, unknown> =>
      buildReplyGateState({
        botName,
        botUserId: botId,
        current: {
          author: authorNames(rawMessage.author).label,
          text,
          attachments: [...message.attachments.values()].map((attachment) => ({
            kind: attachment.contentType?.startsWith("image/")
              ? "image"
              : attachment.contentType === "application/pdf"
                ? "pdf"
                : "other",
            filename: attachment.name,
          })),
        },
        ...(judgedConversation && { conversation: judgedConversation }),
        isReplyToBot: message.mentions.repliedUser?.id === botId,
        // A bot reply's exchange is the message it answered.
        isAutoReply: (reply) => options.replyGate?.wasAnswered(reply.exchangeId) ?? false,
      });
    if (gated && options.replyGate) {
      const decision = await options.replyGate.judge(
        {
          guildId,
          channelId: message.channel.id,
          messageId: message.id,
          botName,
          state: judgmentState(inputText),
        },
        apiKeyService.clientFor(payer),
        payer.source,
      );
      if (decision === "silent") {
        if (replyRecordCreated)
          await options.replyRecordService?.deletePendingWithoutPages(message.id);
        return;
      }
      // The record exists from here on, unlike on the ungated path where these checks run
      // before createPending, so a failed or throwing check must not leave it pending.
      try {
        prepared = await prepareInput();
      } finally {
        if (!prepared && replyRecordCreated)
          await options.replyRecordService?.deletePendingWithoutPages(message.id);
      }
      if (!prepared) return;
    }
    if (!prepared || !("send" in message.channel)) return;
    const { parts, modelName, color } = prepared;

    const resolveRef = conversation
      ? createMessageRefResolver(guildId, conversation.toolContext, botName, {
          messageId: rawMessage.id,
          channelId: rawMessage.channel_id,
          author: authorNames(rawMessage.author).displayName,
          kind: "user",
        })
      : undefined;
    // 終了処理が始まっていたら初期メッセージを送らない: 送った直後に停止表示へ書き換えるだけで、
    // 限られた待機時間の中で書き換えが間に合わなければ「生成中...」が残る。pending の記録は次の起動で failed になる。
    if (chatService.isClosing) return;

    // Decided before the model is called and before anything is posted, so a reply that is only a
    // reaction shows no page and pays for no answer. Any failure here falls through to a text reply.
    // Free-only guilds are left out as the reply gate is: the judgment model is not free.
    // The judgment is asked only with what it needs in its state. Without the conversation, without
    // the message a reply answers, or without the bot's last message, "了解" to an offer and "了解" to
    // a finished answer are the same input; text can at least ask what to continue, while a reaction
    // ends the exchange there.
    // The mention stays in the text: it is how the judgment sees the message is for the bot. The state
    // cuts the text after naming the mention, so that is the length that has to fit.
    const judgedText = isMention ? expressions.text : inputText;
    if (
      options.reactionGate &&
      judgedConversation &&
      (!rawMessage.message_reference?.message_id || judgedConversation.replyTarget) &&
      settings.discordToolsEnabled &&
      !settings.freeModelsOnly &&
      message.attachments.size === 0 &&
      embeddedExpressions.length === 0 &&
      !message.poll &&
      Array.from(nameMentions(judgedText, botName, botId)).length <= MAX_REACTION_GATE_CHARS
    ) {
      const state = judgmentState(judgedText);
      const emoji = keepsLastBotMessage(state, judgedConversation)
        ? await options.reactionGate.judge(
            {
              guildId,
              channelId: message.channel.id,
              messageId: message.id,
              botName,
              state: withBotMessageEnd(state, judgedConversation),
              customEmoji: [...(message.guild.emojis?.cache.values() ?? [])].flatMap((item) =>
                item.available !== false && item.name && CUSTOM_EMOJI_NAME.test(item.name)
                  ? [item.name]
                  : [],
              ),
            },
            apiKeyService.clientFor(payer),
            payer.source,
          )
        : null;
      if (emoji !== null && !chatService.isClosing) {
        // The service does not abort a request in flight, so the wait is what the timeout ends. The
        // reaction can still land after the text reply; a message left unanswered would be worse.
        const reactionSignal = AbortSignal.timeout(REACTION_TIMEOUT_MS);
        const added =
          (await untilAborted(
            new DiscordActionService(message as Message<true>, () => undefined).addReaction(
              emoji,
              undefined,
              reactionSignal,
            ),
            reactionSignal,
          ).catch(() => '{"ok":false,"reason":"threw"}')) ?? '{"ok":false,"reason":"timeout"}';
        const parsed = JSON.parse(added) as { ok?: unknown; reason?: unknown };
        if (parsed.ok === true) {
          // Before the record goes, so that a repeated event always meets one or the other.
          answeredWithReaction.add(message.id);
          setTimeout(
            () => answeredWithReaction.delete(message.id),
            REACTION_ONLY_REMEMBER_MS,
          ).unref();
          // `completed` with no pages would read as a reply the window cannot confirm, and list_pins
          // would skip the message; without a record, or `failed`, it reads as an unanswered message.
          if (
            replyRecordCreated &&
            !(await options.replyRecordService?.deletePendingWithoutPages(message.id))
          ) {
            await options.replyRecordService?.finalize(message.id, "failed", 0);
          }
          logger.info("Reaction-only reply", {
            guildId,
            messageId: message.id,
            emoji,
            keySource: payer.source,
          });
          return;
        }
        logger.warn("Failed to add the reaction; answering in text", {
          messageId: message.id,
          emoji,
          reason: parsed.reason,
        });
      }
      // The judgment and the reaction both wait, and shutdown can begin during either. As above, a
      // reply with no page leaves its pending record for the next start to fail.
      if (chatService.isClosing) return;
    }

    const customEmojis = await getGuildEmojis(message.guild);
    if (chatService.isClosing) return;
    const transformWithPositions =
      resolveRef || customEmojis.length > 0
        ? (text: string): LinkedMessageText =>
            linkMessageRefsWithPositions(
              text,
              resolveRef ?? (() => undefined),
              customEmojis.length > 0
                ? (source, cursor) => readEmojiShortcode(source, cursor, customEmojis)
                : undefined,
            )
        : undefined;
    const transformText = transformWithPositions
      ? (text: string): string => transformWithPositions(text).text
      : undefined;

    // Keep all reply-page writes behind this callback so sends from the initial,
    // streaming, final, stopped, and fatal-cleanup paths have identical ordering.
    const deleteMessage = createDeleteOwnMessage(
      options.replyRecordService,
      replyRecordCreated ? message.id : undefined,
      modelName,
      color,
    );
    const botMessageCreated = async (botMessage: Message): Promise<void> => {
      if (!replyRecordCreated || !options.replyRecordService) return;
      const result = await options.replyRecordService.appendPage(message.id, botMessage.id);
      if (result.finalized) await deleteMessage(botMessage);
    };
    let generations: ReplyGeneration[] | undefined;
    try {
      // 初期メッセージ送信（Components V2、停止ボタン付き Section）
      const initialContainer = buildStreamingContainer({
        text: "生成中...",
        modelName,
        color,
        isFirst: true,
        isLast: true,
        triggerMessageId: message.id,
      });
      const initialBotMessage = await message.channel.send(toComponentsV2Payload(initialContainer));
      updater = new DiscordStreamingUpdater(
        message,
        initialBotMessage,
        modelName,
        color,
        deleteMessage,
        botMessageCreated,
        transformWithPositions,
      );
      await botMessageCreated(initialBotMessage);

      const startTime = Date.now();
      const result = await chatService.generateChatResponse(
        message.guild.id,
        {
          text: inputText,
          parts,
          ...(customEmojis.length > 0 && {
            customEmojiNames: customEmojis.map(({ name }) => name),
          }),
          authorLabel: authorNames(rawMessage.author).label,
          // Also when the judgment failed and fell back to replying: the message still did not call the bot.
          ...(gated && { autoReply: true }),
          ...(conversation && { conversation }),
          ...(conversation && {
            discordInfo: new DiscordInfoService(
              message as Message<true>,
              conversation,
              toRawDiscordMessage,
            ),
          }),
          ...(settings.discordToolsEnabled && {
            discord: new DiscordActionService(message as Message<true>, (ref) =>
              conversation?.toolContext.resolveMessageRef(ref),
            ),
          }),
          ...(settings.cronEnabled &&
            options.cronService && {
              cron: new CronToolSession(
                message as Message<true>,
                options.cronService,
                settingsService,
                options.webSearchEngine ?? "perplexity",
              ),
            }),
        },
        message.id,
        updater,
        {
          channelId: message.channel.id,
          ...(parentChannelId && { parentChannelId }),
          userId: message.author.id,
          payer,
        },
      );
      generations = result.generations;

      if (result.status === "cancelled") {
        const reason = chatService.isClosing ? "shutdown" : "user";
        // 最終描画の直前に必ず finalize する: 放棄された（timeout/cancel で await が打ち切られた）
        // updater 呼び出しがこの後に遅れて解決しても、停止表示を stale な内容で上書きさせない。
        updater.markFinalized();
        // 停止時: Section を外し、経過秒数 + 受信済み文字数の footer TextDisplay を表示
        // （usage チャンクは届かず GET /api/v1/generation も 404 のため、確定情報として文字数を使う）
        const elapsedSeconds = updater.elapsedSeconds;
        // コードポイント数（UTF-16 コードユニット数だと絵文字等が 2 字以上に数えられる）
        const receivedChars = Array.from(updater.text).length;
        const renderedPageCount = await updateStoppedMessages(
          updater.messages,
          transformText
            ? transformText(updater.text || "（応答なし）")
            : updater.text || "（応答なし）",
          modelName,
          color,
          elapsedSeconds,
          receivedChars,
          reason,
          message,
          botMessageCreated,
          deleteMessage,
        );
        if (replyRecordCreated) {
          await options.replyRecordService?.finalize(message.id, "stopped", renderedPageCount);
          if (generations?.length)
            await options.replyRecordService?.saveGenerations(message.id, generations);
        }
        return;
      }

      if (result.status === "error") {
        throw result.error;
      }

      // A router model (openrouter/auto, a preset router) answers through
      // another model. The badge was drawn from the configured id before the
      // answer arrived; the final pages name the model that answered, as the
      // footer does. A failed name lookup must not turn the finished answer
      // into an error, so it falls back to the id.
      const answeredModelName =
        result.model && result.model !== settings.defaultModel
          ? ((await modelService.getModelName(result.model).catch(() => null)) ?? result.model)
          : modelName;

      // 最終更新（Components V2、footer 付き、Section なし）
      const latency = Date.now() - startTime;
      const metadata: FinalMetadata = {
        showDetails: settings.showLlmDetails,
        model: result.model,
        provider: result.provider,
        latency,
        usage: result.usage,
        webSearchEngine: options.webSearchEngine,
        note:
          [
            result.webSearchSkipped ? "Web 検索に失敗したため、検索なしで回答しました" : undefined,
            buildFinishReasonNote(result.finishReason),
          ]
            .filter((part): part is string => part !== undefined)
            .join(" / ") || undefined,
      };
      if (result.webSearch) {
        logger.info("Web search", {
          guildId: message.guild.id,
          messageId: message.id,
          engine: options.webSearchEngine,
          searches: result.webSearch.calls,
        });
      }
      const resultLinks = result.webSearch ? formatSearchResultLinks(result.webSearch) : undefined;
      // 表示には updater が保持する全表示テキスト（commit 済み過去ターンの preamble + 最終ターンの
      // content）を使う。result.text は最終ターンの content のみのため、tool_calls を挟んだ場合に
      // 使うと commit 済み preamble が最終描画から消えてしまう（tool 未登録時は preamble が無く
      // updater.text === result.text になるため挙動は変わらない）。
      // OpenRouter が空文字列で完了した場合、setContent("") の同期 throw を避けるためフォールバックする
      // 検索結果のリンクは本文の後ろに足してから分割し、長い回答では最終ページに載るようにする
      const answerText = updater.text || "（応答なし）";
      // 出力長の上限で code block の途中で終わった回答は、閉じてから付けないとリンクまでコードになる
      const openFence = (answerText.match(/```/g)?.length ?? 0) % 2 === 1;
      const finalText = resultLinks
        ? `${answerText}${openFence ? "\n```" : ""}\n\n${resultLinks}`
        : answerText;
      const footerBudget = estimateFinalFooterBudget(metadata);
      const reasoningText =
        settings.reasoningDisplayEnabled && result.reasoningText
          ? resolveRef
            ? linkMessageRefs(result.reasoningText, resolveRef)
            : result.reasoningText
          : undefined;
      const chunks = splitTextIntoMessages(
        transformText ? transformText(finalText) : finalText,
        measureTextBudget(badgeText(answeredModelName)),
        footerBudget,
        reasoningText ? reasoningReserve(reasoningText) : undefined,
      );

      const botMessages = updater.messages;

      // 最終描画の直前に必ず finalize する: 放棄された updater 呼び出しがこの後に遅れて解決しても、
      // これから送る確定表示を停止ボタン付きの stale な内容で上書きさせない。
      updater.markFinalized();

      // 既存メッセージを更新し、必要に応じて新しいメッセージを追加
      for (let i = 0; i < chunks.length; i++) {
        const isFirst = i === 0;
        const isLast = i === chunks.length - 1;
        // Reasoning reads before the answer, so it goes between the badge and
        // the first page's answer and shares that page's budget. `footerBudget`
        // is the last page's footer estimate, which also covers an earlier
        // page's page-number footer.
        const reasoning =
          isFirst && reasoningText
            ? fitReasoning(
                reasoningText,
                remainingPageBudget(chunks[i], answeredModelName, footerBudget),
              )
            : undefined;
        const container = buildFinalContainer({
          text: chunks[i],
          modelName: answeredModelName,
          color,
          isFirst,
          isLast,
          metadata,
          pageInfo: { page: i + 1, total: chunks.length },
          ...(reasoning && { reasoning }),
        });
        const files = reasoning?.needsFile
          ? [
              new AttachmentBuilder(
                Buffer.from(`${result.model ?? settings.defaultModel}\n\n${reasoningText}`, "utf8"),
                { name: "reasoning.md" },
              ),
            ]
          : undefined;

        if (i < botMessages.length) {
          await botMessages[i].edit(toComponentsV2EditPayload(container, files));
        } else {
          // 致命的エラー時のクリーンアップが送信済みmessageを再取得できるよう、streaming/stopped経路と
          // 同様にbotMessagesへ追跡する（追跡しないと後続chunkのsend失敗時に既送信分が重複送信されうる）
          const newMessage = await message.channel.send(toComponentsV2Payload(container, files));
          botMessages.push(newMessage);
          await botMessageCreated(newMessage);
        }
      }

      // 余分なメッセージを削除（生成途中で複数メッセージになったが、最終的に少なくなった場合）
      for (let i = chunks.length; i < botMessages.length; i++) {
        await deleteOrNeutralize(botMessages[i], modelName, color, deleteMessage);
      }
      if (replyRecordCreated) {
        await options.replyRecordService?.finalize(message.id, "completed", chunks.length);
        if (generations?.length)
          await options.replyRecordService?.saveGenerations(message.id, generations);
      }
    } catch (error) {
      // ログ検索とユーザーからの問い合わせ突合用の短いID（先頭8桁の16進数）
      const errorId = crypto.randomUUID().slice(0, 8);
      logger.error("Failed to generate response", {
        errorId,
        error: operationError(error),
        guildId: message.guild.id,
        // message.channel はスレッドが削除されると null になるため使わない
        channelId: message.channelId,
        messageId: message.id,
        model: settings.defaultModel,
      });

      // 最終描画の直前に必ず finalize する: 放棄された updater 呼び出しがこの後に遅れて解決しても、
      // これから行うクリーンアップ表示を停止ボタン付きの stale な内容で上書きさせない。
      updater?.markFinalized();

      // 「生成中...」+ 停止ボタンが残置されないよう best-effort でクリーンアップする
      const renderedPageCount = await cleanupBotMessagesOnFatalError(
        updater?.messages ?? [],
        transformText ? transformText(updater?.text ?? "") : (updater?.text ?? ""),
        modelName,
        color,
        message,
        botMessageCreated,
        deleteMessage,
      );
      if (replyRecordCreated) {
        await options.replyRecordService?.finalize(message.id, "failed", renderedPageCount);
        if (generations?.length)
          await options.replyRecordService?.saveGenerations(message.id, generations);
      }

      const userMessage =
        error instanceof AppError
          ? error.userMessage
          : "予期しないエラーが発生しました。問題が続く場合は管理者にお問い合わせください。";

      try {
        const errorContainer = buildErrorContainer(`${userMessage}\n\nエラーID: \`${errorId}\``);
        await message.reply(toComponentsV2ReplyPayload(errorContainer));
      } catch (replyError) {
        logger.error("Failed to send error message", {
          error: operationError(replyError),
          errorId,
          guildId: message.guild.id,
        });
      }
    }
  };
}

/**
 * message の delete を試み、失敗したら「Section なしの中立プレースホルダー」への edit にフォールバックする。
 * Section 付き stale メッセージ（「生成中...」+ 死んだ停止ボタン等）が恒久残置しないための best-effort 処理。
 * どちらも失敗した場合は warn ログのみで諦める。
 */
async function deleteOrNeutralize(
  botMessage: Message,
  _modelName: string,
  _color: number,
  deleteMessage: DeleteOwnMessage,
): Promise<void> {
  await deleteMessage(botMessage);
}

/**
 * ストリーミング中に AbortError 以外の致命的エラーが発生した場合、
 * 「生成中...」プレースホルダー + 停止ボタン（Section）が残置されないよう best-effort でクリーンアップする。
 * 部分テキストは splitTextIntoMessages で再分割した chunks 全体を Section なしの Container として保持し
 * （footer なし）、既存 message は edit、不足分は新規 send する。chunks より botMessages が多い場合の
 * 余剰は delete（失敗時は中立プレースホルダーへ edit）。fullText が空なら全 message を削除する。
 * クリーンアップ自体の失敗は warn ログのみで無視する（エラー reply は呼び出し元が別途送る）。
 */
async function cleanupBotMessagesOnFatalError(
  botMessages: Message[],
  fullText: string,
  modelName: string,
  color: number,
  originalMessage: Message,
  botMessageCreated: (message: Message) => Promise<void>,
  deleteMessage: DeleteOwnMessage,
): Promise<number> {
  if (botMessages.length === 0) {
    return 0;
  }

  if (!fullText) {
    for (const botMessage of botMessages) {
      try {
        await deleteOrNeutralize(botMessage, modelName, color, deleteMessage);
      } catch (error) {
        logger.warn("Failed to clean up a bot message after a fatal error", {
          error: operationError(error),
        });
      }
    }
    return 0;
  }

  const metadata: FinalMetadata = { showDetails: false };
  const chunks = splitTextIntoMessages(
    fullText,
    measureTextBudget(badgeText(modelName)),
    ZERO_TEXT_BUDGET,
  );
  const messageCount = Math.max(chunks.length, botMessages.length);

  for (let i = 0; i < messageCount; i++) {
    if (i < chunks.length) {
      const isFirst = i === 0;
      const isLast = i === chunks.length - 1;
      const container = buildFinalContainer({
        text: chunks[i],
        modelName,
        color,
        isFirst,
        isLast,
        metadata,
      });
      try {
        if (i < botMessages.length) {
          await botMessages[i].edit(toComponentsV2EditPayload(container));
        } else if ("send" in originalMessage.channel) {
          const newMessage = await originalMessage.channel.send(toComponentsV2Payload(container));
          botMessages.push(newMessage);
          await botMessageCreated(newMessage);
        }
      } catch (error) {
        logger.warn("Failed to clean up a bot message", { error: operationError(error) });
      }
    } else {
      try {
        await deleteOrNeutralize(botMessages[i], modelName, color, deleteMessage);
      } catch (error) {
        logger.warn("Failed to delete an excess bot message", { error: operationError(error) });
      }
    }
  }
  return chunks.length;
}

/**
 * 停止（キャンセル）時のメッセージを更新する。
 * Section を持たず、経過秒数 + 受信済み文字数の footer TextDisplay のみを末尾メッセージに表示する。
 */
async function updateStoppedMessages(
  botMessages: Message[],
  fullText: string,
  modelName: string,
  color: number,
  elapsedSeconds: number,
  receivedChars: number,
  reason: StopReason,
  originalMessage: Message,
  botMessageCreated: (message: Message) => Promise<void>,
  deleteMessage: DeleteOwnMessage,
): Promise<number> {
  const footerText = buildStoppedFooterText(elapsedSeconds, receivedChars, reason);
  const chunks = splitTextIntoMessages(
    fullText,
    measureTextBudget(badgeText(modelName)),
    measureTextBudget(footerText),
  );

  for (let i = 0; i < chunks.length; i++) {
    const isFirst = i === 0;
    const isLast = i === chunks.length - 1;
    const container = buildStoppedContainer({
      text: chunks[i],
      modelName,
      color,
      isFirst,
      isLast,
      elapsedSeconds,
      receivedChars,
      reason,
    });

    if (i < botMessages.length) {
      await botMessages[i].edit(toComponentsV2EditPayload(container));
    } else if ("send" in originalMessage.channel) {
      const newMessage = await originalMessage.channel.send(toComponentsV2Payload(container));
      botMessages.push(newMessage);
      await botMessageCreated(newMessage);
    }
  }
  for (let i = chunks.length; i < botMessages.length; i++) {
    await deleteOrNeutralize(botMessages[i], modelName, color, deleteMessage);
  }
  return chunks.length;
}
