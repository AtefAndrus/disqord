import {
  type APIMessage,
  type APIMessageComponent,
  type APIUnfurledMediaItem,
  ComponentType,
  type ContainerBuilder,
  DiscordAPIError,
  type MessageContextMenuCommandInteraction,
  type MessageCreateOptions,
  MessageFlags,
  MessageReferenceType,
  MessageType,
  RESTJSONErrorCodes,
  Routes,
} from "discord.js";
import { isChannelAllowed } from "../../db/repositories/cronRepository";
import { AppError } from "../../errors";
import { countFetchedPages } from "../../llm/tools/webFetch";
import { formatSearchResultLinks, type WebSearchEngine } from "../../llm/tools/webSearch";
import type { IApiKeyService } from "../../services/apiKeyService";
import {
  audioAvailability,
  audioFormat,
  describeRejectedAttachments,
  describeUnsupportedInput,
  type IAttachmentInput,
  isSupportedVideo,
  parseAttachments,
  type RejectedAttachment,
  SUPPORTED_FILE_MIME,
  SUPPORTED_IMAGE_MIME,
} from "../../services/attachmentParser";
import type { IChatService } from "../../services/chatService";
import { type ConversationWindowService, untilAborted } from "../../services/conversationWindow";
import type { ITranscriptionModels } from "../../services/mediaModelService";
import type { AuthorizationChannelLike } from "../../services/messageAuthorization";
import type { IModelService } from "../../services/modelService";
import type { ISettingsService } from "../../services/settingsService";
import { TranscriptionSession } from "../../services/transcriptionSession";
import {
  appendReplyNotes,
  buildErrorContainer,
  buildStoppedContainer,
  buildStreamingContainer,
  REASONING_COMPONENT_ID,
  SEARCH_LINKS_COMPONENT_ID,
  SHELL_RUN_COMPONENT_ID,
  toComponentsV2EditPayload,
  toComponentsV2Payload,
} from "../../utils/chatContainerBuilder";
import {
  formatExpression,
  messageBody,
  type NormalizedMessage,
  type RawDiscordMessage,
} from "../../utils/discordMessageNormalizer";
import { getColorForModel } from "../../utils/embedBuilder";
import { logger } from "../../utils/logger";
import { EXPLAIN_BACKGROUND_PROMPT, EXPLAIN_SYSTEM_PROMPT } from "../commands/explain";
import {
  buildFinishReasonNote,
  cleanupBotMessagesOnFatalError,
  DiscordStreamingUpdater,
  type IReplyDestination,
  type IStreamingPageSend,
  updateFinalMessages,
  updateStoppedMessages,
} from "./streamingUpdater";

const EXPLAIN_DEADLINE_MS = 13 * 60_000;
const REPLY_LOOKUP_TIMEOUT_MS = 3_000;
const CHANNEL_LOOKUP_TIMEOUT_MS = 3_000;
const ORIGINAL_REPLY = "@original";
const REPLY_UNAVAILABLE_NOTE = "返信先のメッセージは取得できませんでした。";

export class InteractionReplyDestination implements IReplyDestination<string> {
  private readonly pages = [ORIGINAL_REPLY];
  private displayQueue = Promise.resolve();
  private deletionQueue = Promise.resolve();
  private closed = false;

  constructor(private readonly interaction: MessageContextMenuCommandInteraction) {}

  get requestId(): string {
    return this.interaction.id;
  }

  get messages(): readonly string[] {
    return this.pages;
  }

  private display<T>(write: () => Promise<T>): Promise<T> {
    const result = this.displayQueue.then(write);
    this.displayQueue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private writeEdit(
    page: string,
    container: ContainerBuilder,
    files?: MessageCreateOptions["files"],
  ): Promise<unknown> {
    const payload = toComponentsV2EditPayload(container, files);
    return page === ORIGINAL_REPLY
      ? this.interaction.editReply(payload)
      : this.interaction.webhook.editMessage(page, payload);
  }

  edit(
    page: string,
    container: ContainerBuilder,
    files?: MessageCreateOptions["files"],
  ): Promise<unknown> {
    if (this.closed) return Promise.resolve();
    return this.display(async () => {
      if (!this.closed && this.pages.includes(page)) await this.writeEdit(page, container, files);
    });
  }

  send(
    container: ContainerBuilder,
    files?: MessageCreateOptions["files"],
    streaming?: IStreamingPageSend,
  ): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    return this.display(async () => {
      if (this.closed || streaming?.shouldDiscard()) return false;
      const page = await this.interaction.followUp({
        ...toComponentsV2Payload(container, files),
        flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2],
      });
      if (this.closed || streaming?.shouldDiscard()) {
        this.queueDeletion(page.id);
        return false;
      }
      this.pages.push(page.id);
      streaming?.onAdded();
      return true;
    });
  }

  delete(page: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (page === ORIGINAL_REPLY) {
      const neutral = buildErrorContainer("この解説は終了しました。");
      return this.edit(page, neutral).then(() => {});
    }
    const index = this.pages.indexOf(page);
    if (index !== -1) {
      this.pages.splice(index, 1);
      this.queueDeletion(page);
    }
    return Promise.resolve();
  }

  private queueDeletion(page: string): void {
    // An edit of this page may already be in flight when a later render removes it.
    const acceptedDisplays = this.displayQueue;
    this.deletionQueue = this.deletionQueue
      .then(() => acceptedDisplays)
      .then(() => this.interaction.webhook.deleteMessage(page))
      .catch((error: unknown) => {
        logger.warn("Failed to delete an explanation page", { error, messageId: page });
      });
  }

  expire(cancel: () => void, stopped: (isFirst: boolean) => ContainerBuilder): void {
    if (this.closed) return;
    this.closed = true;
    cancel();
    void this.display(async () => {
      const page = this.pages.at(-1) ?? ORIGINAL_REPLY;
      await this.writeEdit(page, stopped(page === ORIGINAL_REPLY));
    }).catch((error: unknown) => {
      logger.warn("Failed to show the explanation deadline", { error, requestId: this.requestId });
    });
  }
}

type MessageMaterial = Pick<APIMessage, "content" | "components" | "embeds" | "attachments">;

/** `isOwn` leaves out the reasoning of the bot's own replies; anyone else can use the same id. */
function collectMessageText(message: MessageMaterial, isOwn: boolean): string {
  const text = [message.content];
  function collectComponent(component: APIMessageComponent): void {
    if (isOwn && component.id === REASONING_COMPONENT_ID) return;
    if (component.type === ComponentType.TextDisplay) text.push(component.content);
    // Any other Collapsible can be the reasoning in a forwarded reply, which `isOwn` cannot tell.
    if (
      component.type === ComponentType.Collapsible &&
      (component.id === SEARCH_LINKS_COMPONENT_ID || component.id === SHELL_RUN_COMPONENT_ID)
    ) {
      for (const item of component.items) {
        text.push(item.label, item.description ?? "");
        for (const child of item.components) collectComponent(child);
      }
    }
    if (component.type === ComponentType.Container || component.type === ComponentType.Section) {
      for (const child of component.components) collectComponent(child);
    }
  }
  for (const component of message.components ?? []) collectComponent(component);
  for (const embed of message.embeds ?? []) {
    text.push(
      embed.title ?? "",
      embed.description ?? "",
      ...(embed.fields ?? []).flatMap((field) => [field.name, field.value]),
      embed.footer?.text ?? "",
    );
  }
  return text.filter((part) => part?.trim()).join("\n");
}

function collectAttachments(
  message: MessageMaterial,
  attachments: Map<string, IAttachmentInput>,
  includeAudio: boolean,
): void {
  function isSupportedMime(contentType: string | null | undefined): contentType is string {
    return (
      !!contentType &&
      (SUPPORTED_IMAGE_MIME.has(contentType) ||
        SUPPORTED_FILE_MIME.has(contentType) ||
        isSupportedVideo(contentType) ||
        (includeAudio && audioFormat(contentType) !== undefined))
    );
  }

  function addMedia(media: APIUnfurledMediaItem, name?: string, size?: number): void {
    if (!media.attachment_id || attachments.has(media.attachment_id)) return;
    if (!isSupportedMime(media.content_type)) return;
    const url = URL.parse(media.url);
    const cdn = url?.protocol === "attachment:" ? URL.parse(media.proxy_url ?? "") : url;
    if (cdn?.protocol !== "https:") return;
    attachments.set(media.attachment_id, {
      id: media.attachment_id,
      name: name ?? cdn.pathname.split("/").at(-1) ?? media.attachment_id,
      url: cdn.href,
      contentType: media.content_type,
      size,
    });
  }

  function collectComponent(component: APIMessageComponent): void {
    switch (component.type) {
      case ComponentType.Container:
        for (const child of component.components) collectComponent(child);
        break;
      case ComponentType.Section:
        collectComponent(component.accessory);
        break;
      case ComponentType.Thumbnail:
        addMedia(component.media);
        break;
      case ComponentType.MediaGallery:
        for (const item of component.items) addMedia(item.media);
        break;
      case ComponentType.File:
        addMedia(component.file, component.name, component.size);
        break;
    }
  }

  for (const attachment of message.attachments ?? []) {
    if (!isSupportedMime(attachment.content_type)) continue;
    attachments.set(attachment.id, {
      id: attachment.id,
      name: attachment.filename,
      url: attachment.url,
      contentType: attachment.content_type,
      size: attachment.size,
      duration: attachment.duration_secs,
      waveform: attachment.waveform,
    });
  }
  for (const component of message.components ?? []) collectComponent(component);
}

async function collectMaterials(
  interaction: MessageContextMenuCommandInteraction,
  includeAudio: boolean,
): Promise<{
  target: APIMessage;
  text: string;
  attachments: Map<string, IAttachmentInput>;
  replyUnavailable: boolean;
}> {
  const rest = interaction.client.rest;
  let target: APIMessage;
  try {
    target = (await rest.get(
      Routes.channelMessage(interaction.channelId, interaction.targetId),
    )) as APIMessage;
  } catch (error) {
    const code = error instanceof DiscordAPIError ? error.code : undefined;
    const reason =
      code === RESTJSONErrorCodes.UnknownMessage
        ? "メッセージが見つかりません。"
        : code === RESTJSONErrorCodes.MissingAccess ||
            code === RESTJSONErrorCodes.MissingPermissions
          ? "Bot にメッセージを読む権限がありません。"
          : "メッセージの取得に失敗しました。";
    throw new AppError(
      `Failed to read the target message: ${error instanceof Error ? error.message : String(error)}`,
      `対象のメッセージを読めませんでした。\n${reason}`,
    );
  }
  const text: string[] = [];
  const attachments = new Map<string, IAttachmentInput>();
  const botUserId = interaction.client.user.id;
  const appendText = (label: string, message: MessageMaterial & Partial<APIMessage>): void => {
    // A forwarded message names no author, so its reasoning cannot be told from another bot's text.
    const body = collectMessageText(message, message.author?.id === botUserId);
    if (body) text.push(`${label}\n${body}`);
  };

  appendText("対象メッセージ", target);
  collectAttachments(target, attachments, includeAudio);

  const reference = target.message_reference;
  if (reference?.type === MessageReferenceType.Forward) {
    for (const { message } of target.message_snapshots ?? []) {
      appendText("転送されたメッセージ", message);
      collectAttachments(message, attachments, includeAudio);
    }
  }

  let replyUnavailable = false;
  if (
    target.type === MessageType.Reply &&
    (reference?.type ?? MessageReferenceType.Default) === MessageReferenceType.Default &&
    reference?.message_id
  ) {
    replyUnavailable = true;
    const signal = AbortSignal.timeout(REPLY_LOOKUP_TIMEOUT_MS);
    try {
      // Discord replies reference a message in the same channel.
      const reply = (await untilAborted(
        rest.get(Routes.channelMessage(interaction.channelId, reference.message_id), { signal }),
        signal,
      )) as APIMessage | undefined;
      if (reply) {
        appendText("返信先", reply);
        replyUnavailable = false;
      }
    } catch (error) {
      logger.warn("Failed to read the message being replied to", {
        error,
        requestId: interaction.id,
      });
    }
  }
  return { target, text: text.join("\n\n"), attachments, replyUnavailable };
}

/** What reading the conversation before the target needs; without it only the target is explained. */
export interface IExplainConversation {
  window: Pick<ConversationWindowService, "build">;
  e2eTesterBotId?: string;
}

// One JSON object per line, so that a message holding line breaks cannot pass for another speaker's.
function formatBackground(messages: readonly NormalizedMessage[]): string {
  const lines = messages.map((message) =>
    JSON.stringify({
      author: message.kind === "assistant" ? "この Bot" : message.author,
      text: messageBody(message),
      ...(message.attachments.length > 0 && {
        attachments: message.attachments.map((attachment) =>
          attachment.expression ? formatExpression(attachment) : attachment.filename,
        ),
      }),
    }),
  );
  return ["対象メッセージより前の会話", ...lines].join("\n");
}

/** The conversation before the target, or undefined when there is none or it cannot be read. */
async function readBackground(
  interaction: MessageContextMenuCommandInteraction,
  guildId: string,
  target: APIMessage,
  conversation: IExplainConversation,
  channel: AuthorizationChannelLike,
): Promise<string | undefined> {
  try {
    const context = await conversation.window.build({
      // The message being replied to is already in the materials, so the window does not look it up.
      current: { ...target, message_reference: null } as RawDiscordMessage,
      guildId,
      userId: interaction.user.id,
      botUserId: interaction.client.user.id,
      botUser: interaction.client.user,
      channel,
      authorizationMessage: {
        channel,
        author: interaction.user,
        member: interaction.member,
        client: { user: interaction.client.user },
      },
      historyEnabled: true,
      detached: true,
      e2eTesterBotId: conversation.e2eTesterBotId,
      nodeEnv: process.env.NODE_ENV,
    });
    return context && context.messages.length > 0 ? formatBackground(context.messages) : undefined;
  } catch (error) {
    logger.warn("Failed to read the conversation before the explained message", {
      error,
      requestId: interaction.id,
    });
    return undefined;
  }
}

export async function handleExplainCommand(
  interaction: MessageContextMenuCommandInteraction,
  settingsService: ISettingsService,
  modelService: IModelService,
  chatService: IChatService,
  apiKeyService: IApiKeyService,
  webSearchEngine: WebSearchEngine,
  mediaModels: ITranscriptionModels,
  conversation?: IExplainConversation,
): Promise<void> {
  const { guildId, channelId, id: requestId } = interaction;
  if (!guildId) return;
  const serverId = guildId;
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  } catch (error) {
    const rejected =
      error instanceof DiscordAPIError &&
      (error.code === RESTJSONErrorCodes.UnknownInteraction ||
        error.code === RESTJSONErrorCodes.InteractionHasAlreadyBeenAcknowledged);
    logger.warn(
      rejected ? "Discord rejected the explanation defer" : "Explanation defer was not confirmed",
      { error, requestId },
    );
    return;
  }

  const destination = new InteractionReplyDestination(interaction);
  const deadline = interaction.createdTimestamp + EXPLAIN_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let updater: DiscordStreamingUpdater<string> | undefined;
  let modelName = "解説";
  let color = getColorForModel(modelName);
  let replyUnavailable = false;
  let expired = false;
  const transcriptionStop = new AbortController();
  const expire = (): void => {
    expired = true;
    destination.expire(
      () => {
        transcriptionStop.abort();
        updater?.markFinalized();
        chatService.cancelRequest(requestId);
      },
      (isFirst) =>
        buildStoppedContainer({
          text: "解説が制限時間に達しました。",
          modelName,
          color,
          isFirst,
          isLast: true,
          elapsedSeconds: (Date.now() - interaction.createdTimestamp) / 1_000,
          receivedChars: Array.from(updater?.text ?? "").length,
          reason: "deadline",
        }),
    );
  };

  async function explain(): Promise<void> {
    const settings = await settingsService.getGuildSettings(serverId);
    const channel =
      interaction.channel ??
      (await untilAborted(
        interaction.client.channels.fetch(channelId),
        AbortSignal.timeout(CHANNEL_LOOKUP_TIMEOUT_MS),
      ).catch((error: unknown) => {
        logger.warn("Failed to read the channel of the explained message", { error, requestId });
        return undefined;
      }));
    if (
      !isChannelAllowed(
        settings.allowedChannels,
        channelId,
        channel?.isThread() ? channel.parentId : null,
      )
    ) {
      await destination.edit(
        ORIGINAL_REPLY,
        buildErrorContainer("このチャンネルでは解説を利用できません。"),
      );
      return;
    }

    const payer = apiKeyService.resolveForMention(interaction.user.id, serverId);
    if (!payer) {
      await destination.edit(
        ORIGINAL_REPLY,
        buildErrorContainer("`/account` で OpenRouter アカウントを接続してください。"),
      );
      return;
    }

    const audioUse = audioAvailability(settings);
    const rejectedContainer = (rejected: readonly RejectedAttachment[]): ContainerBuilder =>
      buildErrorContainer(describeRejectedAttachments(rejected, audioUse), "添付ファイルエラー");
    const material = await collectMaterials(interaction, audioUse === "on");
    replyUnavailable = material.replyUnavailable;
    const attachmentResult = await parseAttachments(material.attachments, audioUse);
    if (attachmentResult.rejected.length > 0) {
      await destination.edit(ORIGINAL_REPLY, rejectedContainer(attachmentResult.rejected));
      return;
    }
    if (
      !material.text &&
      attachmentResult.parts.length === 0 &&
      attachmentResult.audio.length === 0
    ) {
      await destination.edit(
        ORIGINAL_REPLY,
        buildErrorContainer("解説できる内容がありません", "入力エラー"),
      );
      return;
    }

    const parentChannelId = channel?.isThread() ? (channel.parentId ?? undefined) : undefined;
    const resolved = await settingsService.resolveSettings(
      settings,
      { channelId, parentChannelId, userId: interaction.user.id, keySource: payer.source },
      modelService,
    );
    if (resolved.modelError)
      throw new AppError("No eligible model for explanation", resolved.modelError);
    const model = resolved.model.value;
    modelName = (await modelService.getModelName(model)) ?? model;
    color = getColorForModel(model);
    const unsupported =
      attachmentResult.hasVideo &&
      (await modelService.isMultimodalCapable(model, "video")) === false
        ? "動画"
        : attachmentResult.hasImage &&
            (await modelService.isMultimodalCapable(model, "image")) === false
          ? "画像"
          : undefined;
    if (unsupported) {
      await destination.edit(
        ORIGINAL_REPLY,
        buildErrorContainer(describeUnsupportedInput(model, unsupported), "モデル非対応"),
      );
      return;
    }

    const background =
      settings.historyEnabled && conversation && channel
        ? await readBackground(
            interaction,
            serverId,
            material.target,
            conversation,
            channel as unknown as AuthorizationChannelLike,
          )
        : undefined;

    // Billed, so it comes after every check that can end the explanation.
    const transcription =
      attachmentResult.audio.length > 0
        ? new TranscriptionSession(
            apiKeyService.clientFor(payer),
            requestId,
            settings.transcriptionModel,
            mediaModels,
          )
        : undefined;
    const transcribed = await transcription?.transcribeAll(
      interaction.targetId,
      attachmentResult.audio,
      AbortSignal.any([transcriptionStop.signal, chatService.closingSignal]),
    );
    if (expired) return;
    // During shutdown the request below comes back cancelled and shows the restart, not a failure.
    if (transcribed?.rejected.length && !chatService.isClosing) {
      await destination.edit(ORIGINAL_REPLY, rejectedContainer(transcribed.rejected));
      return;
    }

    await destination.edit(
      ORIGINAL_REPLY,
      buildStreamingContainer({
        text: "生成中...",
        modelName,
        color,
        isFirst: true,
        isLast: true,
        triggerMessageId: requestId,
      }),
    );

    if (expired || Date.now() >= deadline) {
      expire();
      return;
    }
    updater = new DiscordStreamingUpdater(destination, modelName, color);
    const result = await chatService.generateChatResponse(
      serverId,
      // Passed as text rather than as a conversation, which would offer the client tools: with them a
      // response can take several turns and outlast the deadline.
      {
        text: [material.text, ...(transcribed?.texts ?? [])].filter(Boolean).join("\n\n"),
        parts: attachmentResult.parts,
        ...(transcription && { transcription }),
        systemPrompt: EXPLAIN_SYSTEM_PROMPT,
        ...(background && {
          background: { text: background, instruction: EXPLAIN_BACKGROUND_PROMPT },
        }),
      },
      requestId,
      updater,
      {
        channelId,
        parentChannelId,
        userId: interaction.user.id,
        payer,
        settings: { guild: settings, resolved },
      },
    );
    updater.markFinalized();
    if (result.status === "error") throw result.error;
    if (expired) return;

    const replyNote = replyUnavailable ? REPLY_UNAVAILABLE_NOTE : undefined;
    if (result.status === "cancelled") {
      await updateStoppedMessages(
        destination,
        appendReplyNotes(updater.text || "（応答なし）", replyNote),
        modelName,
        color,
        updater.elapsedSeconds,
        Array.from(updater.text).length,
        chatService.isClosing ? "shutdown" : "user",
      );
      return;
    }
    const answeredModelName =
      result.model && result.model !== model
        ? ((await modelService.getModelName(result.model).catch(() => null)) ?? result.model)
        : modelName;
    await updateFinalMessages(
      destination,
      appendReplyNotes(updater.text || "（応答なし）", replyNote),
      answeredModelName,
      color,
      {
        showDetails: settings.showLlmDetails,
        model: result.model,
        provider: result.provider,
        latency: updater.elapsedSeconds * 1_000,
        usage: result.usage,
        webSearchEngine,
        audioSeconds: result.audioSeconds,
        fetchCount: countFetchedPages(result.webFetches),
        note:
          [
            result.webSearchSkipped ? "Web 検索に失敗したため、検索なしで回答しました" : undefined,
            buildFinishReasonNote(result.finishReason),
          ]
            .filter(Boolean)
            .join(" / ") || undefined,
      },
      settings.reasoningDisplayEnabled ? result.reasoningText : undefined,
      result.model ?? model,
      { searchLinks: result.webSearch && formatSearchResultLinks(result.webSearch) },
    );
  }

  async function reportFailure(error: unknown): Promise<void> {
    const errorId = crypto.randomUUID().slice(0, 8);
    logger.error("Failed to explain a message", { error, requestId, errorId });
    if (expired) return;
    updater?.markFinalized();
    const userMessage =
      error instanceof AppError
        ? error.userMessage
        : "解説中にエラーが発生しました。問題が続く場合は管理者にお問い合わせください。";
    const container = buildErrorContainer(`${userMessage}\n\nエラーID: \`${errorId}\``);
    try {
      const partialText = updater?.text.trim() ? updater.text : "";
      if (partialText) {
        await cleanupBotMessagesOnFatalError(
          destination,
          appendReplyNotes(partialText, replyUnavailable ? REPLY_UNAVAILABLE_NOTE : undefined),
          modelName,
          color,
        );
        await destination.send(container);
      } else {
        for (const page of destination.messages.slice(1)) await destination.delete(page);
        await destination.edit(ORIGINAL_REPLY, container);
      }
    } catch (replyError) {
      logger.warn("Failed to show the explanation error", {
        error: replyError,
        requestId,
        errorId,
      });
    }
  }

  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      expire();
      return;
    }
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expire();
        resolve();
      }, remaining);
    });
    await Promise.race([explain().catch(reportFailure), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
