import { type ContainerBuilder, type Message, MessageType, type Poll } from "discord.js";
import type {
  CreateReplyRecordInput,
  IContinuedRecords,
  ReplyGeneration,
  ReplyRecordStatus,
} from "../../db/repositories/replyRecord";
import type { IReplyResultRepository } from "../../db/repositories/replyResult";
import { ApiKeyUnreadableError, AppError } from "../../errors";
import { ContainerFileClient } from "../../llm/containerFileClient";
import { countFetchedPages } from "../../llm/tools/webFetch";
import { formatSearchResultLinks, type WebSearchEngine } from "../../llm/tools/webSearch";
import type { IApiKeyService } from "../../services/apiKeyService";
import {
  audioAvailability,
  describeRejectedAttachments,
  describeUnsupportedInput,
  type IAttachmentInput,
  parseAttachments,
  parseExpressionImages,
  type RejectedAttachment,
  transcribableAudio,
} from "../../services/attachmentParser";
import { type IChatService, pruneDeleted } from "../../services/chatService";
import {
  type ConversationWindowContext,
  type ConversationWindowService,
  untilAborted,
} from "../../services/conversationWindow";
import { classifyCronResponse, type ICronService } from "../../services/cronService";
import { CronToolSession } from "../../services/cronToolContext";
import { DiscordActionService } from "../../services/discordActionService";
import { DiscordInfoService } from "../../services/discordInfoService";
import type { IGuildMessageSearcher } from "../../services/discordMessageReader";
import type { McpService } from "../../services/mcpService";
import {
  describeUsedMcpTools,
  type McpContinuation,
  type McpRequest,
  McpToolSession,
} from "../../services/mcpToolSession";
import type { ITranscriptionModels } from "../../services/mediaModelService";
import {
  type AuthorizationChannelLike,
  type AuthorizationMessageLike,
  hasPostPermissions,
  reauthorizeConversationAccess,
} from "../../services/messageAuthorization";
import type { MessageBatcher, MessageFragment } from "../../services/messageBatcher";
import { MessageSearchService } from "../../services/messageSearchService";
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
import { TranscriptionSession } from "../../services/transcriptionSession";
import type { ResolvedApiKey } from "../../types";
import { getChannelResponseMode } from "../../utils/autoReplyChannel";
import {
  appendReplyNotes,
  buildErrorContainer,
  buildFinalContainer,
  buildStreamingContainer,
  type FinalMetadata,
  STREAMING_LABEL,
  toComponentsV2EditPayload,
  toComponentsV2Payload,
  toComponentsV2ReplyPayload,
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
import { errorName } from "../../utils/errorName";
import { logger } from "../../utils/logger";
import { rewriteOutsideMath } from "../../utils/mathSegments";
import {
  createMessageRefResolver,
  type LinkedMessageText,
  linkMessageRefs,
  linkMessageRefsWithPositions,
} from "../../utils/messageRefLinks";
import type { IMcpApprovals, McpReplySaid } from "../mcpApprovals";
import type { IReplyDeletion } from "../replyDeletion";
import {
  deleteShellResults,
  publishShellResults,
  type ShellPublication,
} from "../shellResultPublisher";
import {
  clearPage,
  clearRegenerateButton,
  REGENERATE_REFUSED_TITLE,
  removeRegenerateButton,
} from "./regenerateButton";
import {
  buildFinishReasonNote,
  ChannelReplyDestination,
  cleanupBotMessagesOnFatalError,
  type DeleteOwnMessage,
  DiscordStreamingUpdater,
  updateFinalMessages,
  updateStoppedMessages,
} from "./streamingUpdater";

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
      error: errorName(error),
    });
  }
}

/** As long as the reply gate remembers what it silenced, and for the same reason: the event can arrive again. */
const REACTION_ONLY_REMEMBER_MS = 60 * 60 * 1000;
/** The permission checks behind a reaction take over a second; past this the message gets text instead. */
const REACTION_TIMEOUT_MS = 10_000;
const CUSTOM_EMOJI_NAME = /^[a-zA-Z0-9_]{2,32}$/u;

function joinTexts(fragments: readonly { text: string }[], last: string): string {
  return [...fragments.map(({ text }) => text), last].filter(Boolean).join("\n");
}

/** Names the attachments too: only those of the last message are sent, and the model should not answer as if there were none. */
function describeUnseenFragment(
  { message, text }: MessageFragment,
  transcribed: readonly IAttachmentInput[],
): { text: string } {
  const names = [...message.attachments.values()]
    .filter(({ id }) => !transcribed.some((audio) => audio.id === id))
    .map(({ name }) => name);
  return {
    text: [text, names.length > 0 && `[添付ファイルあり、内容は未取得: ${names.join(", ")}]`]
      .filter(Boolean)
      .join("\n"),
  };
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

/** Drops the mentions of the bot, and writes the others with the display name that `authorNames` gives. */
function nameOtherMentions(text: string, message: Message, botId: string): string {
  return text
    .replace(/<@!?(\d+)>/g, (mention, id: string) => {
      if (id === botId) return "";
      const user = message.mentions.users.get(id);
      if (!user) return mention;
      const { displayName } = authorNames({
        id,
        username: user.username,
        global_name: user.globalName,
      });
      return `@${displayName}`;
    })
    .trim();
}

export function toRawDiscordMessage(message: Message): RawDiscordMessage {
  const attachments = [...message.attachments.values()].map((attachment) => ({
    id: attachment.id,
    filename: attachment.name,
    url: attachment.url,
    content_type: attachment.contentType,
    size: attachment.size,
    ...(attachment.duration != null && { duration_secs: attachment.duration }),
    ...(attachment.waveform && { waveform: attachment.waveform }),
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

/** A run of the message handler that answers `message` again in the pages of its finished reply. */
export interface ReplyRegeneration {
  /** The reply's messages, in page order. */
  pages: readonly Message[];
  /** The person who pressed the button wrote the message, and did not only have the permission to. */
  byAuthor: boolean;
  /** Takes the reply record back to pending. False, after telling the presser, when it no longer can be. */
  begin(): Promise<boolean>;
  /** Shows a problem to the person who pressed the button only. */
  notify(container: ContainerBuilder): Promise<unknown>;
}

const REGENERATION_FAILED_NOTE = "-# ⚠️ 回答を作り直せませんでした";

/** Clears every page of the old answer, so that none of it shows beside the new one. */
async function showRegenerating(
  destination: ChannelReplyDestination,
  firstPage: ContainerBuilder,
  modelName: string,
  color: number,
): Promise<void> {
  const [first, ...rest] = destination.messages;
  await destination.edit(first, firstPage);
  // The first page shows the stop button by now, which does nothing until the generation starts.
  for (const page of rest)
    destination.editInBackground(
      page,
      buildStreamingContainer({
        text: STREAMING_LABEL,
        modelName,
        color,
        isFirst: false,
        isLast: false,
        triggerMessageId: destination.requestId,
      }),
    );
}

/** Discord shows the indicator for ten seconds. */
const TYPING_INTERVAL_MS = 8_000;

function keepTyping(channel: Message["channel"]): () => void {
  if (!("sendTyping" in channel)) return () => {};
  const show = (): void => void channel.sendTyping().catch(() => {});
  show();
  const timer = setInterval(show, TYPING_INTERVAL_MS);
  return () => clearInterval(timer);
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
          error: errorName(neutralizeError),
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
          error: errorName(removePageError),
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
        error: errorName(deleteError),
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
    messageSearcher?: IGuildMessageSearcher;
    replyRecordService?: IReplyRecordService;
    replyResults?: IReplyResultRepository;
    replyDeletion?: IReplyDeletion;
    cronService?: ICronService;
    replyGate?: IReplyGateService;
    reactionGate?: IReactionGateService;
    batcher?: MessageBatcher;
    /** Audio is transcribed only with it. */
    mediaModels?: ITranscriptionModels;
    /** Undefined when the deployment has MCP off. */
    mcp?: {
      service: McpService;
      approvals: Pick<IMcpApprovals, "propose" | "cancel" | "replyEnded">;
      records: IContinuedRecords;
    };
  } = {},
) {
  // Deleting the reply record is what ends a reaction-only reply, and the record is also what stops
  // a repeated event; these take its place.
  const answeredWithReaction = new Set<string>();
  const { mcp } = options;
  const getGuildEmojis = createGuildEmojiCache();

  /**
   * `claimRecovered` is given only for a message that arrived while the bot was down; it takes its reply record.
   * `earlier` is given only once the wait for the author's next message is over.
   * `continuation` is given to go on with a completed reply: what follows is added to it as further pages,
   * once it is whole, because the model may have nothing to say.
   */
  return async function onMessageCreate(
    message: Message,
    claimRecovered?: (input: CreateReplyRecordInput) => boolean,
    regeneration?: ReplyRegeneration,
    earlier?: readonly MessageFragment[],
    batch: { session?: TranscriptionSession; payerKey?: string; cancelled?: () => boolean } = {},
    continuation?: McpContinuation,
  ): Promise<void> {
    const mcpSteps = continuation?.steps;
    const recovered = claimRecovered !== undefined;
    const deleted = (id: string): boolean => options.replyDeletion?.isDeleted(id) ?? false;
    const isDeleted = (): boolean => deleted(message.id);
    // Another process can refuse the same message in its normal path, where no record is there to
    // stop the second refusal, and a refusal that arrives late helps nobody.
    const refuse = async (container: ContainerBuilder): Promise<void> => {
      if (regeneration) await regeneration.notify(container);
      else if (recovered) logger.info("Missed message not answered", { messageId: message.id });
      else if (!isDeleted()) await message.reply(toComponentsV2ReplyPayload(container));
    };
    const refuseRegeneration = async (reason: string): Promise<void> => {
      await regeneration?.notify(buildErrorContainer(reason, REGENERATE_REFUSED_TITLE));
    };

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

    const guildId = message.guild.id;
    const logDeleted = (): void => {
      logger.info("Not answering a deleted message", { guildId, messageId: message.id });
    };
    const botId = message.client.user?.id;
    if (!botId) {
      return;
    }

    // Guild設定を取得して応答判定
    const settings = await settingsService.getGuildSettings(message.guild.id);
    const parentChannelId = message.channel.isThread() ? message.channel.parentId : null;
    const responseMode = getChannelResponseMode(settings, message.channel.id, parentChannelId);
    if (responseMode === "blocked") {
      await refuseRegeneration("今の設定では、このチャンネルで返答しません。");
      return;
    }
    // discord.js の has() は @everyone と @here にも true を返すため、対象から外す。
    const isMention = message.mentions.has(botId, { ignoreEveryone: true });
    if (!isMention && responseMode === "mention-only") {
      await refuseRegeneration(
        "元の発言にメンションが無く、今の設定ではこのチャンネルで自動応答しません。",
      );
      return;
    }

    const directMention = message.mentions.has(botId, { ignoreEveryone: true, ignoreRoles: true });
    const continued = mcpSteps && options.replyRecordService?.findByTrigger(message.id);
    // An edit can have removed the mention since, and a regeneration replaces the answer.
    if (mcpSteps && (!directMention || continued?.status !== "completed")) return;
    /** From then on, the cards of the reply belong to the answer that took its place. */
    const wasAnsweredAnew = (): boolean => {
      if (!mcpSteps) return false;
      const record = options.replyRecordService?.findByTrigger(message.id);
      return record?.status !== "completed" || record.settledAt !== continued?.settledAt;
    };
    let payer: ResolvedApiKey | null;
    try {
      payer = directMention
        ? apiKeyService.resolveForMention(message.author.id, message.guild.id)
        : apiKeyService.resolveForGuild(message.guild.id);
    } catch (error) {
      if (!(error instanceof ApiKeyUnreadableError)) throw error;
      logger.warn("OpenRouter key unreadable", { guildId: message.guild.id });
      if (directMention || regeneration) await refuse(buildErrorContainer(error.userMessage));
      return;
    }
    if (!payer) {
      if (regeneration)
        await refuseRegeneration(
          "元の発言への返答に使える OpenRouter の接続がありません。質問した人の `/account` か、サーバーの接続を確認してください。",
        );
      else if (directMention)
        await refuse(
          buildErrorContainer("`/account` で OpenRouter アカウントを接続してください。"),
        );
      return;
    }

    const autoReply =
      !isMention &&
      settings.replyGateEnabled &&
      !settings.freeModelsOnly &&
      options.replyGate !== undefined;
    const gated = autoReply && !regeneration;
    if (gated && options.replyGate?.wasSilenced(message.id)) return;
    // Before the batch is touched: an event that arrives again must not take it or join it. A
    // recovered message has a claim of its own, which also takes a record that failed without a page.
    if (
      options.batcher &&
      !earlier &&
      !regeneration &&
      !mcpSteps &&
      (options.batcher.has(message.id) ||
        (!recovered &&
          (answeredWithReaction.has(message.id) ||
            options.replyRecordService?.findByTrigger(message.id))))
    )
      return;
    const answerBatch = async (items: readonly MessageFragment[]): Promise<void> => {
      const remaining = items.filter((item) => !deleted(item.message.id));
      const last = remaining.at(-1);
      if (last)
        await onMessageCreate(last.message, undefined, undefined, remaining.slice(0, -1), batch);
    };

    const rawMessage = continuation?.request.message ?? toRawDiscordMessage(message);
    let fragments = earlier ?? [];
    // Not after the GIF wait below, during which the batch could settle and get a reply of its own.
    // A mention with nothing else is only refused, so the batch keeps waiting for its own judgment.
    // With `earlier`, an edit made this a mention, and what waits now was sent after it.
    if (
      isMention &&
      !recovered &&
      !regeneration &&
      !mcpSteps &&
      !earlier &&
      (nameOtherMentions(message.content, message, botId) ||
        message.attachments.size > 0 ||
        rawMessage.sticker_items?.length ||
        message.poll)
    ) {
      if (isDeleted()) return logDeleted();
      const taken = options.batcher ? options.batcher.takeFor(message) : [];
      if (!taken) return;
      fragments = taken;
    }
    if (isMention && !continuation) await refreshGifEmbeds(message, rawMessage);
    const expressions = normalizeExpressions([rawMessage]);
    const content = isMention
      ? nameOtherMentions(expressions.text, message, botId)
      : expressions.text;
    const embeddedExpressions = expressions.attachments.filter(
      ({ expression }) => expression?.label !== "絵文字",
    );
    const pollText = message.poll
      ? formatPoll(toRawDiscordPoll(message.poll), Date.now(), false)
      : "";
    const inputText =
      continuation?.request.text ??
      [content, pollText, ...embeddedExpressions.map((attachment) => formatExpression(attachment))]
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

    // An edit during the wait can leave the last message empty; the ones before it still want a reply.
    if (earlier?.length && !isMention && !inputText && message.attachments.size === 0)
      return answerBatch(earlier);
    if ((gated || recovered) && !inputText && message.attachments.size === 0) return;

    const plain =
      message.attachments.size === 0 && embeddedExpressions.length === 0 && !message.poll;
    if (options.batcher && !isMention && !recovered && !regeneration && !earlier) {
      if (isDeleted()) return logDeleted();
      const settled = await options.batcher.add(
        { message, text: inputText, plain },
        // Without the conversation window, a later reply would not see these attachments, so what
        // they belong to is answered at once.
        !settings.historyEnabled && message.attachments.size > 0,
      );
      // From the start again, because the settings and the paying key can change during the wait.
      if (settled) await answerBatch(settled);
      return;
    }

    const fragmentIds = new Set(fragments.map((fragment) => fragment.message.id));
    const otherIds = continuation?.request.otherIds ?? [...fragmentIds];
    const replying = rawMessage.message_reference?.message_id
      ? undefined
      : fragments.findLast((fragment) => fragment.message.type === MessageType.Reply)?.message;
    if (replying) rawMessage.message_reference = toRawDiscordMessage(replying).message_reference;

    // History can have been turned off during the wait, and then no tool opens the earlier ones'.
    const attachments =
      continuation?.request.attachments ??
      [...(settings.historyEnabled ? [] : fragments.map((item) => item.message)), message].flatMap(
        (source) => [...source.attachments.values()],
      );
    const needsRestart = (): boolean => isDeleted() || otherIds.some(deleted);
    batch.cancelled = needsRestart;
    const audioUse = audioAvailability(settings);
    let transcription: TranscriptionSession | undefined;
    if (audioUse === "on" && options.mediaModels) {
      if (batch.payerKey !== payer.key) {
        batch.payerKey = payer.key;
        batch.session = undefined;
      }
      batch.session ??= new TranscriptionSession(
        apiKeyService.clientFor(payer),
        message.id,
        settings.transcriptionModel,
        options.mediaModels,
        (id) => deleted(id) || batch.cancelled?.() === true,
      );
      transcription = batch.session;
    }
    const replyRejected = async (rejected: readonly RejectedAttachment[]): Promise<void> => {
      const errorContainer = buildErrorContainer(
        describeRejectedAttachments(rejected, audioUse),
        "添付ファイルエラー",
      );
      await refuse(errorContainer);
    };
    type PreparedInput = {
      parts: Awaited<ReturnType<typeof parseAttachments>>["parts"];
      modelName: string;
      color: number;
      resolved: Awaited<ReturnType<ISettingsService["resolveSettings"]>>;
    };
    const prepareInput = async (): Promise<PreparedInput | (() => Promise<void>) | undefined> => {
      // 添付ファイルをパース（画像はそのまま、PDF と動画は data URL 化）
      const attachmentResult = await parseAttachments(attachments, audioUse);

      if (attachmentResult.rejected.length > 0) {
        return () => replyRejected(attachmentResult.rejected);
      }

      if (
        !joinTexts(fragments, inputText) &&
        attachmentResult.parts.length === 0 &&
        attachmentResult.audio.length === 0 &&
        fragments.every((fragment) => fragment.message.attachments.size === 0)
      ) {
        const errorContainer = buildErrorContainer("メッセージを入力してください。", "入力エラー");
        return () => refuse(errorContainer);
      }

      if (!("send" in message.channel)) {
        return;
      }

      const resolved = await settingsService.resolveSettings(
        settings,
        {
          channelId: message.channel.id,
          parentChannelId,
          userId: message.author.id,
          keySource: payer.source,
        },
        modelService,
      );
      const { modelError } = resolved;
      if (modelError) {
        return () => refuse(buildErrorContainer(modelError));
      }
      const model = resolved.model.value;
      const modelName = (await modelService.getModelName(model)) ?? model;
      const color = getColorForModel(model);

      // 画像か動画の添付がある場合、モデルがその入力に対応するかを事前判定
      // null（メタ取得不可 / architecture 欠落）は判定不能のため透過し OpenRouter 側に委ねる
      if (
        attachmentResult.hasVideo &&
        (await modelService.isMultimodalCapable(model, "video")) === false
      ) {
        return () =>
          refuse(buildErrorContainer(describeUnsupportedInput(model, "動画"), "モデル非対応"));
      }
      const hasExpressionImages =
        isMention && expressions.attachments.some(({ kind }) => kind === "image");
      const parts = [...attachmentResult.parts];
      if (attachmentResult.hasImage || hasExpressionImages) {
        const capable = await modelService.isMultimodalCapable(model, "image");
        if (attachmentResult.hasImage && capable === false) {
          return () =>
            refuse(buildErrorContainer(describeUnsupportedInput(model, "画像"), "モデル非対応"));
        }
        if (capable === true && hasExpressionImages) {
          parts.push(...(await parseExpressionImages(expressions.attachments)));
        }
      }
      return { parts, modelName, color, resolved };
    };

    let replyRecordCreated = false;
    // Without the record, a crash or a restart would have a recovered message judged and billed again.
    const endWithoutReply = async (): Promise<boolean> =>
      recovered
        ? ((await options.replyRecordService?.finalize(message.id, "failed", 0)) ?? false)
        : ((await options.replyRecordService?.deletePendingWithoutPages(message.id)) ?? false);
    if (claimRecovered) {
      // Before the attachments are read, so that a message which brings the process down is not
      // picked up again by every start.
      if (chatService.isClosing || answeredWithReaction.has(message.id)) return;
      replyRecordCreated = claimRecovered({
        triggerMsgId: message.id,
        channelId: message.channel.id,
        guildId,
        createdAt: messageCreatedAt(message),
      });
      if (!replyRecordCreated) return;
    }

    // The gate appends transcripts to the text, so retry from the original fragments.
    const originalFragments = fragments;
    const endDeleted = async (): Promise<void> => {
      if (originalFragments.length) {
        if (replyRecordCreated) await endWithoutReply();
        return answerBatch([...originalFragments, { message, text: inputText, plain }]);
      }
      logDeleted();
      if (regeneration) await refuseRegeneration("元の発言が削除されたため、作り直せません。");
      else if (replyRecordCreated) await endWithoutReply();
    };
    const prepare = async (): Promise<PreparedInput | undefined> => {
      let result: Awaited<ReturnType<typeof prepareInput>>;
      try {
        result = await prepareInput();
      } catch (error) {
        if (needsRestart()) {
          await endDeleted();
          return;
        }
        if (replyRecordCreated) await endWithoutReply();
        throw error;
      }
      if (result && typeof result !== "function") return result;
      if (needsRestart()) {
        await endDeleted();
        return;
      }
      try {
        await result?.();
      } finally {
        if (replyRecordCreated) await endWithoutReply();
      }
    };
    let prepared: PreparedInput | undefined;
    if (!gated) {
      prepared = await prepare();
      if (!prepared) return;
    }
    if (regeneration) replyRecordCreated = true;

    const recordings = new Map(
      [...fragments.map((fragment) => fragment.message), message].map((source) => [
        source.id,
        // With history on, nothing checks the other attachments of an earlier message, so a refused
        // one does not keep the reply from being given.
        source !== message && settings.historyEnabled
          ? [...source.attachments.values()].flatMap((one) => transcribableAudio([one], audioUse))
          : transcribableAudio(source.attachments, audioUse),
      ]),
    );
    // A recording is billed and leaves Discord, so not for an answer that could not be posted.
    if (
      transcription &&
      [...recordings.values()].some((audio) => audio.length > 0) &&
      !hasPostPermissions(
        message.channel as unknown as AuthorizationChannelLike,
        message.client.user,
      )
    ) {
      logger.warn("Not transcribing: the bot cannot post in the channel", {
        guildId,
        channelId: message.channel.id,
        messageId: message.id,
      });
      if (replyRecordCreated) await endWithoutReply();
      return;
    }

    let updater: DiscordStreamingUpdater<Message> | undefined;
    let destination: ChannelReplyDestination | undefined;
    // Checked on both sides of createPending: a repeated event can already be past any earlier check
    // when the first one ends and deletes its record, and that can also land while this awaits, after
    // createPending saw the record and before findByTrigger looks for it.
    if (answeredWithReaction.has(message.id)) return;
    if (options.replyRecordService && !recovered && !regeneration && !mcpSteps) {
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
          botUserId: botId,
          botUser: message.client.user,
          authorizationMessage,
          reauthorize: (budget, signal) =>
            reauthorizeConversationAccess(message as Message<true>, budget, signal),
          historyEnabled: true,
          ...(transcription && { transcription }),
          ...(recovered && { detached: true }),
          e2eTesterBotId: options.e2eTesterBotId,
          nodeEnv: process.env.NODE_ENV,
        });
      } catch (error) {
        logger.warn("Failed to build the conversation window", {
          error: errorName(error),
          messageId: message.id,
        });
      }
    }

    // Before the first step that is paid for.
    if (needsRestart()) return endDeleted();

    // Billed, so it waits for createPending, which stops a repeated event, and for the checks above.
    // The gate reads the transcript, so on that path only the attachments' metadata is checked first.
    const transcripts = new Map<string, string>();
    let rejectedAudio: readonly RejectedAttachment[] = [];
    // The request to go on with holds the transcripts already.
    if (transcription && !continuation) {
      for (const [id, audio] of recordings) {
        const { texts, rejected } = await transcription.transcribeAll(
          id,
          audio,
          chatService.closingSignal,
        );
        rejectedAudio = rejected;
        if (rejected.length > 0) break;
        if (texts.length > 0) transcripts.set(id, texts.join("\n"));
      }
    }
    // Nothing is posted about a recording the shutdown cut off, as for the replies below.
    if (transcription && chatService.isClosing) return;
    if (needsRestart()) return endDeleted();
    const withTranscript = (id: string, text: string): string =>
      [text, transcripts.get(id)].filter(Boolean).join("\n");
    const lastText = withTranscript(message.id, inputText);
    fragments = fragments.map((fragment) => ({
      ...fragment,
      text: withTranscript(fragment.message.id, fragment.text),
    }));

    const botName = message.guild.members.me?.displayName ?? message.client.user.username;
    const currentConversation = ():
      | Pick<ConversationWindowContext, "messages" | "replyTarget">
      | undefined => {
      pruneDeleted(conversation, options.replyDeletion && deleted);
      return conversation
        ? {
            messages: conversation.messages,
            replyTarget:
              conversation.replyTarget ??
              (conversation.replyTargetRef === undefined
                ? undefined
                : conversation.messages.find((item) => item.ref === conversation.replyTargetRef)),
          }
        : undefined;
    };
    let judgedConversation = currentConversation();
    const judgmentState = (text: string): Record<string, unknown> =>
      buildReplyGateState({
        botName,
        botUserId: botId,
        current: {
          author: authorNames(rawMessage.author).label,
          text,
          attachments: [...fragments.map((fragment) => fragment.message), message]
            .flatMap(({ attachments }) => [...attachments.values()])
            .map((attachment) => ({
              kind: attachment.contentType?.startsWith("image/")
                ? "image"
                : attachment.contentType === "application/pdf"
                  ? "pdf"
                  : "other",
              filename: attachment.name,
            })),
        },
        fragments: fragments.map((fragment) => ({ id: fragment.message.id, text: fragment.text })),
        ...(judgedConversation && { conversation: judgedConversation }),
        isReplyToBot: (replying ?? message).mentions.repliedUser?.id === botId,
        // A bot reply's exchange is the message it answered.
        isAutoReply: (reply) => options.replyGate?.wasAnswered(reply.exchangeId) ?? false,
      });
    // As below, a pending record without a page is failed by the next start.
    if (chatService.isClosing) return;
    if (gated && options.replyGate) {
      const decision = await options.replyGate.judge(
        {
          guildId,
          channelId: message.channel.id,
          messageId: message.id,
          botName,
          state: judgmentState(lastText),
          cancelled: needsRestart,
        },
        apiKeyService.clientFor(payer),
        payer.source,
      );
      if (needsRestart()) return endDeleted();
      if (decision === "silent") {
        if (replyRecordCreated) await endWithoutReply();
        return;
      }
      prepared = await prepare();
      if (!prepared) return;
    }
    if (needsRestart()) return endDeleted();
    if (rejectedAudio.length > 0) {
      try {
        await replyRejected(rejectedAudio);
      } finally {
        if (replyRecordCreated) await endWithoutReply();
      }
      return;
    }
    if (!prepared || !("send" in message.channel)) return;
    const { parts, modelName, color, resolved } = prepared;
    const selectedModel = resolved.model.value;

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
    judgedConversation = currentConversation();
    const judgedText = isMention ? expressions.text : inputText;
    if (needsRestart()) return endDeleted();
    if (
      !regeneration &&
      !mcpSteps &&
      options.reactionGate &&
      judgedConversation &&
      (!rawMessage.message_reference?.message_id || judgedConversation.replyTarget) &&
      settings.discordToolsEnabled &&
      !settings.freeModelsOnly &&
      plain &&
      fragments.every((fragment) => fragment.plain) &&
      Array.from(nameMentions(joinTexts(fragments, judgedText), botName, botId)).length <=
        MAX_REACTION_GATE_CHARS
    ) {
      const state = judgmentState(judgedText);
      // Within the length above, every fragment is in the new message and not in the recent ones.
      const messages = judgedConversation.messages.filter(({ id }) => !fragmentIds.has(id));
      const emoji = keepsLastBotMessage(state, { ...judgedConversation, messages })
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
      if (needsRestart()) return endDeleted();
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
          if (replyRecordCreated && !(await endWithoutReply())) {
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
    const transformText = (text: string): string =>
      transformWithPositions
        ? rewriteOutsideMath(text, (prose) => transformWithPositions(prose).text)
        : text;

    // Keep all reply-page writes behind this callback so sends from the initial,
    // streaming, final, stopped, and fatal-cleanup paths have identical ordering.
    const deleteMessage = createDeleteOwnMessage(
      options.replyRecordService,
      replyRecordCreated ? message.id : undefined,
      modelName,
      color,
    );
    // A regeneration rewrites the recorded pages only, so it would leave this one behind.
    let hasUnrecordedPage = false;
    const botMessageCreated = async (botMessage: Message): Promise<void> => {
      if (!replyRecordCreated || !options.replyRecordService) return;
      const result = await options.replyRecordService.appendPage(message.id, botMessage.id);
      if (result.finalized) {
        await deleteMessage(botMessage);
        return;
      }
      if (!result.recorded) hasUnrecordedPage = true;
      if (hasUnrecordedPage) await removeRegenerateButton(botMessage);
    };
    const shownIds = new Set(
      [...(conversation?.messages ?? []), conversation?.replyTarget].map((shown) => shown?.id),
    );
    // Without text of its own, the last message would be sent with a made-up request ("describe the
    // image") in place of the one its author wrote just before.
    const requestText = joinTexts(
      fragments.flatMap((fragment) => {
        if (!settings.historyEnabled) return [fragment];
        const { id } = fragment.message;
        const transcript = transcripts.get(id);
        if (!lastText || !shownIds.has(id))
          return [describeUnseenFragment(fragment, (transcript && recordings.get(id)) || [])];
        // The window reads the message from Discord again, without what was said in it.
        return transcript ? [{ text: transcript }] : [];
      }),
      lastText,
    );
    const isLatestReply = (): boolean => {
      const records = options.replyRecordService;
      if (!(replyRecordCreated || continued) || hasUnrecordedPage || !records) return false;
      try {
        return records.strict.findLatestReply(message.channelId)?.triggerMsgId === message.id;
      } catch (error) {
        // A button on an older reply is refused when pressed; one left off the latest does not come back.
        logger.error("Failed to check whether a reply is the latest", { error: errorName(error) });
        return true;
      }
    };
    if (needsRestart()) return endDeleted();
    // Right before the first write to Discord: nothing that can end this run early comes after it,
    // so the record cannot be left pending over an answer that is still shown.
    if (regeneration) {
      if (!(await regeneration.begin())) return;
      // The reply can be going on after a card.
      chatService.cancelRequest(message.id);
      // They show what the old answer ran. Not awaited, because it never rejects and the pages come first.
      if (options.replyResults)
        void deleteShellResults(message.id, options.replyResults, () => message.channel.messages);
      // The cards stay: without them, a user could ask for a write again that was already done.
      void mcp?.approvals.cancel(message.id, "regenerated");
    }
    let generations: ReplyGeneration[] | undefined;
    let mcpNote: string | undefined;
    const settleRecord = async (
      status: Exclude<ReplyRecordStatus, "pending">,
      pageCount: number,
      model: string,
    ): Promise<void> => {
      if (!replyRecordCreated) return;
      await options.replyRecordService?.finalize(message.id, status, pageCount, model);
      if (generations?.length)
        await options.replyRecordService?.saveGenerations(message.id, generations);
      // A reply that started while this one was drawing its last page found it pending and left the button.
      clearButtonIfOvertaken();
    };
    const clearButtonIfOvertaken = (): void => {
      const settled = options.replyRecordService?.findByTrigger(message.id);
      const latest = options.replyRecordService?.findLatestReply(message.channelId);
      if (options.replyRecordService && settled && latest && latest.triggerMsgId !== message.id)
        void clearRegenerateButton(message.channel, options.replyRecordService, settled);
    };
    /** Adds the pages that go on with the reply to it, or takes them back when it was answered anew. */
    const settleContinuation = async (
      pages: readonly Message[],
      model: string,
    ): Promise<boolean> => {
      if (!mcp || !continued || !options.replyRecordService) return false;
      const earlierLast = options.replyRecordService.listPages(message.id).at(-1);
      const added = mcp.records.appendToCompleted(
        message.id,
        continued.settledAt,
        pages.map(({ id }) => id),
      );
      if (!added) {
        await Promise.all(pages.map(deleteMessage));
        return false;
      }
      if (generations?.length)
        await options.replyRecordService.saveGenerations(message.id, generations);
      logger.info("Went on with a reply after an MCP confirmation card", {
        guildId,
        messageId: message.id,
        model,
      });
      if (earlierLast)
        void clearPage(
          message.channel,
          options.replyRecordService,
          message.id,
          earlierLast.pageMsgId,
        );
      clearButtonIfOvertaken();
      return true;
    };
    let shell: Pick<ShellPublication, "runs" | "completed"> | undefined;
    const request: McpRequest = { text: requestText, message: rawMessage, attachments, otherIds };
    let said: McpReplySaid | undefined;
    const recordNow = (): string => {
      const record = options.replyRecordService?.findByTrigger(message.id);
      return `${record?.status} ${record?.settledAt}`;
    };
    let recordWhenSaid = "";
    const stopTyping = mcpSteps ? keepTyping(message.channel) : undefined;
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
      const initialPages =
        regeneration?.pages ??
        (mcpSteps
          ? []
          : [
              recovered
                ? await message.reply(toComponentsV2ReplyPayload(initialContainer))
                : await message.channel.send(toComponentsV2Payload(initialContainer)),
            ]);
      destination = new ChannelReplyDestination(
        message,
        initialPages,
        deleteMessage,
        botMessageCreated,
        isLatestReply,
      );
      updater = new DiscordStreamingUpdater(destination, modelName, color, transformWithPositions);
      if (regeneration) {
        await showRegenerating(destination, initialContainer, modelName, color);
      } else if (mcpSteps) {
        // From here on it only collects the text.
        updater.markFinalized();
      } else {
        const previous = replyRecordCreated
          ? options.replyRecordService?.findLatestReply(message.channelId)
          : undefined;
        await botMessageCreated(initialPages[0]);
        if (previous && options.replyRecordService)
          void clearRegenerateButton(message.channel, options.replyRecordService, previous);
      }

      if (fragments.length && needsRestart()) {
        updater.markFinalized();
        await deleteMessage(initialPages[0]);
        return endDeleted();
      }
      if (isDeleted()) {
        updater.markFinalized();
        await options.replyRecordService?.finalize(
          message.id,
          "stopped",
          destination.messages.length,
          selectedModel,
        );
        return;
      }

      const startTime = Date.now();
      batch.cancelled = undefined;
      let requested = false;
      const cancelBeforeFirstRequest = (): boolean => {
        if (needsRestart()) return true;
        requested = true;
        return false;
      };
      pruneDeleted(conversation, options.replyDeletion && deleted);
      // Until the request below is under way, a regeneration has nothing to cancel.
      if (wasAnsweredAnew()) return;
      const result = await chatService.generateChatResponse(
        message.guild.id,
        {
          text: requestText,
          ...(options.replyDeletion && { isDeleted: deleted }),
          ...((fragments.length || options.replyDeletion) && { cancelBeforeFirstRequest }),
          parts,
          ...(transcription && { transcription }),
          ...(customEmojis.length > 0 && {
            customEmojiNames: customEmojis.map(({ name }) => name),
          }),
          authorLabel: authorNames(rawMessage.author).label,
          // Also when the judgment failed and fell back to replying: the message still did not call the bot.
          ...(autoReply && { autoReply: true }),
          ...(recovered && { missedAt: messageCreatedAt(message) }),
          ...(conversation && { conversation }),
          ...(conversation && {
            discordInfo: new DiscordInfoService(
              message as Message<true>,
              conversation,
              toRawDiscordMessage,
            ),
          }),
          ...(conversation &&
            settings.messageSearchEnabled &&
            options.messageSearcher && {
              messageSearch: new MessageSearchService(
                message as Message<true>,
                conversation,
                options.messageSearcher,
                () => settingsService.getGuildSettings(guildId),
              ),
            }),
          ...(settings.discordToolsEnabled && {
            discord: new DiscordActionService(message as Message<true>, (ref) => {
              // The actions work on this channel only, and a search result can be from another.
              const target = conversation?.toolContext.describeMessageRef(ref);
              return target?.channelId === message.channelId ? target.messageId : undefined;
            }),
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
          // Only for a reply its user asked for: it reads with that user's grants.
          ...(mcp &&
            directMention &&
            regeneration?.byAuthor !== false && {
              mcp: new McpToolSession(
                mcp.service,
                guildId,
                message.author.id,
                message.id,
                (grant, args, signal) =>
                  mcp.approvals.propose({ trigger: message, grant, args, signal }),
              ),
            }),
          ...(mcpSteps && { mcpSteps }),
          rendersArtifacts: true,
        },
        message.id,
        updater,
        {
          channelId: message.channel.id,
          ...(parentChannelId && { parentChannelId }),
          userId: message.author.id,
          payer,
          settings: { guild: settings, resolved },
        },
      );
      if (
        fragments.length &&
        !requested &&
        !result.stoppedByUser &&
        !chatService.isClosing &&
        needsRestart()
      ) {
        updater.markFinalized();
        await deleteMessage(initialPages[0]);
        return endDeleted();
      }
      generations = result.generations;
      mcpNote = describeUsedMcpTools(result.mcp?.usedTools ?? []);
      if (result.shellRuns && result.status !== "cancelled")
        shell = {
          runs: result.shellRuns,
          completed: result.status === "final" && result.finishReason === "stop",
        };

      if (result.status === "cancelled" && mcpSteps) {
        if (!wasAnsweredAnew()) await mcp?.approvals.cancel(message.id, "stopped");
        return;
      }
      if (result.status === "cancelled") {
        const cancelling = mcp?.approvals.cancel(message.id, "stopped");
        const reason = chatService.isClosing ? "shutdown" : "user";
        // 最終描画の直前に必ず finalize する: 放棄された（timeout/cancel で await が打ち切られた）
        // updater 呼び出しがこの後に遅れて解決しても、停止表示を stale な内容で上書きさせない。
        updater.markFinalized();
        // 停止時: Section を外し、経過秒数 + 受信済み文字数の footer TextDisplay を表示
        // （usage チャンクは届かず GET /api/v1/generation も 404 のため、確定情報として文字数を使う）
        const elapsedSeconds = updater.elapsedSeconds;
        // コードポイント数（UTF-16 コードユニット数だと絵文字等が 2 字以上に数えられる）
        const receivedChars = Array.from(updater.text).length;
        const renderedPageCount = isDeleted()
          ? destination.messages.length
          : await updateStoppedMessages(
              destination,
              transformText(updater.text || "（応答なし）"),
              modelName,
              color,
              elapsedSeconds,
              receivedChars,
              reason,
              mcpNote,
            );
        await settleRecord("stopped", renderedPageCount, selectedModel);
        await cancelling;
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
        result.model && result.model !== selectedModel
          ? ((await modelService.getModelName(result.model).catch(() => null)) ?? result.model)
          : modelName;

      // 最終更新（Components V2、footer 付き、Section なし）
      const latency = Date.now() - startTime;
      const images = result.artifacts?.filter(({ kind }) => kind === "image");
      const metadata: FinalMetadata = {
        showDetails: settings.showLlmDetails,
        model: result.model,
        provider: result.provider,
        latency,
        usage: result.usage,
        webSearchEngine: options.webSearchEngine,
        fetchCount: countFetchedPages(result.webFetches),
        imageCount: images?.length,
        imageModel: images?.[0]?.model,
        audioSeconds: result.audioSeconds,
        note:
          [
            result.webSearchSkipped ? "Web 検索に失敗したため、検索なしで回答しました" : undefined,
            result.mcp?.dropped
              ? "MCP のツールを使えなかったため、使わずに回答しました"
              : undefined,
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
          // The model can copy what it read from an MCP server into a query.
          searches: result.mcp || mcpSteps ? result.webSearch.calls.length : result.webSearch.calls,
        });
      }
      // 表示には updater が保持する全表示テキスト（commit 済み過去ターンの preamble + 最終ターンの
      // content）を使う。result.text は最終ターンの content のみのため、tool_calls を挟んだ場合に
      // 使うと commit 済み preamble が最終描画から消えてしまう（tool 未登録時は preamble が無く
      // updater.text === result.text になるため挙動は変わらない）。
      // OpenRouter が空文字列で完了した場合、setContent("") の同期 throw を避けるためフォールバックする
      // （画像などを返した回答は本文が空でも応答なしではないため、空のまま渡す）
      let finalText = updater.text || (result.artifacts?.length ? "" : "（応答なし）");
      if (mcpSteps) {
        // An earlier turn can have announced what the last one found not worth telling.
        const { silent } = classifyCronResponse(true, updater.text, undefined);
        // What a server was asked without a confirmation is always shown.
        if (silent && !result.artifacts?.length && !result.mcp?.usedTools.length) {
          if (wasAnsweredAnew()) return;
          // They also keep what the model was given from being shown to whoever asks for it.
          await options.replyRecordService?.saveGenerations(message.id, result.generations);
          mcp?.approvals.replyEnded(message.id, { request, answer: "", earlier: mcpSteps });
          return;
        }
        if (silent) finalText = result.artifacts?.length ? "" : "（伝えることはありません）";
      }
      const reasoningText =
        settings.reasoningDisplayEnabled && result.reasoningText
          ? resolveRef
            ? linkMessageRefs(result.reasoningText, resolveRef)
            : result.reasoningText
          : undefined;
      // 最終描画の直前に必ず finalize する: 放棄された updater 呼び出しがこの後に遅れて解決しても、
      // これから送る確定表示を停止ボタン付きの stale な内容で上書きさせない。
      updater.markFinalized();

      if (wasAnsweredAnew()) return;
      const renderedPageCount = await updateFinalMessages(
        destination,
        transformText(finalText),
        answeredModelName,
        color,
        metadata,
        reasoningText,
        result.model ?? selectedModel,
        {
          searchLinks: result.webSearch && formatSearchResultLinks(result.webSearch),
          artifacts: result.artifacts,
          warnings: result.warnings,
          usedTools: result.mcp?.usedTools,
          // The history reads the line as the answer on any page but the first of the reply.
          omitBadge: mcpSteps !== undefined,
        },
      );
      if (mcpSteps) {
        if (!(await settleContinuation(destination.messages, result.model ?? selectedModel))) {
          return;
        }
      } else await settleRecord("completed", renderedPageCount, result.model ?? selectedModel);
      said = { request, answer: finalText, earlier: mcpSteps ?? [] };
      recordWhenSaid = recordNow();
    } catch (error) {
      // ログ検索とユーザーからの問い合わせ突合用の短いID（先頭8桁の16進数）
      const errorId = crypto.randomUUID().slice(0, 8);
      logger.error("Failed to generate response", {
        errorId,
        error: errorName(error),
        guildId: message.guild.id,
        // message.channel はスレッドが削除されると null になるため使わない
        channelId: message.channelId,
        messageId: message.id,
        model: selectedModel,
      });

      const answeredAnew = wasAnsweredAnew();
      if (!answeredAnew) mcp?.approvals.replyEnded(message.id);

      // 最終描画の直前に必ず finalize する: 放棄された updater 呼び出しがこの後に遅れて解決しても、
      // これから行うクリーンアップ表示を停止ボタン付きの stale な内容で上書きさせない。
      updater?.markFinalized();

      // Part of what was to follow is not recorded, and would stay when the reply is deleted.
      if (mcpSteps && destination)
        for (const page of [...destination.messages]) await destination.delete(page);
      if (answeredAnew) {
        return;
      }

      // 「生成中...」+ 停止ボタンが残置されないよう best-effort でクリーンアップする
      const partialText = updater ? transformText(updater.text) : "";
      const renderedPageCount =
        destination && updater && !mcpSteps && !isDeleted()
          ? await cleanupBotMessagesOnFatalError(
              destination,
              // The old answer is gone from the pages, so one has to stay and say what happened.
              regeneration ? appendReplyNotes(partialText, REGENERATION_FAILED_NOTE) : partialText,
              modelName,
              color,
              mcpNote,
            )
          : 0;
      await settleRecord(isDeleted() ? "stopped" : "failed", renderedPageCount, selectedModel);

      // The pages were edited or sent after their trigger had gone, which nobody needs to hear of.
      if (isDeleted()) return;

      const userMessage =
        error instanceof AppError
          ? error.userMessage
          : "予期しないエラーが発生しました。問題が続く場合は管理者にお問い合わせください。";

      try {
        // Also when a page shows it: the write of the last one, which holds the footer, can have failed.
        const shownNote = mcpNote ? `\n\n${mcpNote}` : "";
        const errorContainer = buildErrorContainer(
          `${userMessage}${shownNote}\n\nエラーID: \`${errorId}\``,
        );
        // The failure of a late answer is not told, but that a server was asked is.
        if (recovered && mcpNote) await message.reply(toComponentsV2ReplyPayload(errorContainer));
        else await refuse(errorContainer);
      } catch (replyError) {
        logger.error("Failed to send error message", {
          error: errorName(replyError),
          errorId,
          guildId: message.guild.id,
        });
      }
    } finally {
      stopTyping?.();
      // The deletion removed the pages it found, but some can have been sent since.
      if (isDeleted())
        await options.replyDeletion?.deleteReply(
          message.id,
          () => message.channel.messages,
          destination?.messages,
        );
    }

    // After the record above is final, so that a slow file or send cannot delay the answer.
    if (shell && !isDeleted())
      await publishShellResults({
        ...shell,
        trigger: message,
        files: new ContainerFileClient(payer.key),
        results: options.replyResults,
        closing: chatService.closingSignal,
      });
    // After what the shell did is posted, because the reply that goes on can use the shell as well.
    // The cards can be those of a regeneration by then.
    if (said && recordNow() === recordWhenSaid) mcp?.approvals.replyEnded(message.id, said);
  };
}
