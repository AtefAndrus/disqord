import { StickerFormatType } from "discord.js";
import type { ReplyPage } from "../db/repositories/replyRecord";
import {
  REASONING_COMPONENT_ID,
  SEARCH_LINKS_COMPONENT_ID,
  WARNING_COMPONENT_ID,
} from "./chatContainerBuilder";
import { CUSTOM_EMOJI_MARKUP } from "./customEmoji";
import { GENERATED_IMAGE_PREFIX, MATH_IMAGE_PREFIX } from "./generatedImage";
import { estimateTextTokens } from "./tokenEstimate";

export interface RawDiscordAttachment {
  id: string;
  filename: string;
  url: string;
  content_type?: string | null;
  size: number;
  duration_secs?: number | null;
  /** Only a voice message's recording carries one. */
  waveform?: string | null;
}

export interface RawDiscordPollMedia {
  text?: string | null;
  emoji?: { id?: string | null; name?: string | null } | null;
}

export interface RawDiscordPoll {
  question: RawDiscordPollMedia;
  answers: Array<{ answer_id: number; poll_media: RawDiscordPollMedia }>;
  expiry?: string | null;
  allow_multiselect?: boolean;
  /** Discord may omit this; that means the counts are unknown, not zero. */
  results?: {
    is_finalized: boolean;
    answer_counts: Array<{ id: number; count: number }>;
  } | null;
}

export interface RawDiscordEmbed {
  type?: string;
  title?: string;
  description?: string;
  url?: string;
  author?: { name: string; url?: string };
  footer?: { text: string };
  fields?: Array<{ name: string; value: string }>;
  provider?: { name?: string };
  thumbnail?: { proxy_url?: string; url?: string };
}

interface RawDiscordSticker {
  id: string;
  name: string;
  format_type: StickerFormatType;
}

/** MessageType.PollResult: the notice Discord posts when a poll closes. */
export const POLL_RESULT_MESSAGE_TYPE = 46;

export interface RawDiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string | null;
  content: string;
  timestamp: string;
  author: {
    id: string;
    username: string;
    global_name?: string | null;
    bot?: boolean;
  };
  webhook_id?: string;
  type?: number;
  components?: unknown[];
  attachments?: RawDiscordAttachment[];
  message_reference?: { channel_id?: string; message_id?: string } | null;
  poll?: RawDiscordPoll | null;
  embeds?: RawDiscordEmbed[];
  sticker_items?: RawDiscordSticker[];
  reactions?: RawDiscordReaction[];
}

/** One emoji's reactions as REST returns them on a message; who reacted is not included. */
export interface RawDiscordReaction {
  count: number;
  emoji: { id?: string | null; name?: string | null };
  /** Whether the account that read the message reacted with this emoji; the window reads as the bot. */
  me?: boolean;
}

export type NormalizedMessageKind = "user" | "assistant";
export type NormalizedAttachmentKind = "image" | "pdf" | "audio" | "video" | "other";

export interface NormalizedAttachment {
  index: number;
  id: string;
  kind: NormalizedAttachmentKind;
  filename: string;
  sizeBytes: number;
  mimeType: string | null;
  url: string;
  durationSeconds?: number;
  voiceMessage?: boolean;
  expression?: { label: "スタンプ" | "GIF" | "絵文字"; messageId: string };
}

export interface NormalizedMessage {
  id: string;
  channelId: string;
  kind: NormalizedMessageKind;
  /** The name the model reads (`authorNames().label`), or `assistant` for the bot. */
  author: string;
  /** The name a link to the message shows; absent for the bot's own messages. */
  displayName?: string;
  /** Absent for the bot's own messages. */
  authorId?: string;
  time: string;
  timestampMs: number;
  text: string;
  /** The message's poll as text, placed after `text`. */
  poll?: string;
  /** The reactions on the message as one line, placed after the body. */
  reactions?: string;
  attachments: NormalizedAttachment[];
  exchangeId: string;
  triggerMsgId?: string;
  pageIds?: string[];
  ref?: string;
  toolTruncated?: boolean;
}

const ACTION_ROW = 1;
const TEXT_DISPLAY = 10;
const MEDIA_GALLERY = 12;
const SEPARATOR = 14;
const CONTAINER = 17;
const COLLAPSIBLE = 24;

type Component = Record<string, unknown>;

function isComponent(value: unknown): value is Component {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function childrenOf(container: Component | undefined): Component[] {
  return Array.isArray(container?.components) ? container.components.filter(isComponent) : [];
}

function itemsOf(component: Component): Component[] {
  return Array.isArray(component.items) ? component.items.filter(isComponent) : [];
}

function containerOf(message: RawDiscordMessage): Component | undefined {
  return (message.components ?? [])
    .filter(isComponent)
    .find((component) => component.type === CONTAINER);
}

function textDisplays(nodes: readonly Component[]): string[] {
  return nodes.flatMap((node) => {
    if (node.type !== TEXT_DISPLAY || typeof node.content !== "string") return [];
    // Neither the reasoning above an answer nor a warning below it is part of the answer, so
    // neither may reach later prompts.
    if (node.id === REASONING_COMPONENT_ID || node.id === WARNING_COMPONENT_ID) return [];
    return [node.content];
  });
}

/** Extracts the Components V2 footer using the same structural rule as the e2e reader. */
/**
 * The footer's Separator draws no divider; a Separator with a divider comes
 * from a thematic break in the answer (`splitAtThematicBreaks`).
 */
function isFooterSeparator(component: Component | undefined): boolean {
  return component?.type === SEPARATOR && component.divider === false;
}

export function extractComponentsV2Footer(message: RawDiscordMessage): string | undefined {
  // The regenerate button follows the footer.
  const children = childrenOf(containerOf(message)).filter(({ type }) => type !== ACTION_ROW);
  const last = children.at(-1);
  const beforeLast = children.at(-2);
  if (last?.type === TEXT_DISPLAY && isFooterSeparator(beforeLast)) {
    return typeof last.content === "string" ? last.content : undefined;
  }
  return undefined;
}

/** The file name of a component's media, which Discord returns only inside the attachment URL. */
function mediaAttachmentName(item: Component): string | undefined {
  const media = isComponent(item.media) ? item.media : undefined;
  const url = typeof media?.url === "string" ? URL.parse(media.url) : null;
  const encoded = /^\/attachments\/\d+\/\d+\/([^/]+)$/u.exec(url?.pathname ?? "")?.[1];
  if (encoded === undefined) return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

/**
 * What the bot's own images say in the text of its answer: math as its TeX, a generated
 * image as one line with its prompt, so that a later request can refer to either.
 */
function galleryLines(gallery: Component): string[] {
  return itemsOf(gallery).flatMap((item) => {
    const filename = mediaAttachmentName(item);
    const description = typeof item.description === "string" ? item.description : "";
    if (filename?.startsWith(MATH_IMAGE_PREFIX)) {
      return description ? [`$$\n${description}\n$$`] : [];
    }
    if (!filename?.startsWith(GENERATED_IMAGE_PREFIX)) return [];
    const prompt = description.replace(/\s+/gu, " ").trim();
    return [`[生成した画像${prompt && `: ${prompt}`}]`];
  });
}

/** The links of a web search, which a later request can refer to; the reasoning is left out. */
function searchLinkLines(collapsible: Component): string[] {
  if (collapsible.id !== SEARCH_LINKS_COMPONENT_ID) return [];
  return itemsOf(collapsible).flatMap((item) => [
    `-# ${item.label}`,
    ...textDisplays(childrenOf(item)),
  ]);
}

function stripModelBadge(texts: string[]): string[] {
  const first = texts[0];
  if (first?.startsWith("**Model:**")) return texts.slice(1);
  return texts;
}

/** Extracts one bot page's answer text and omits its footer and page-0 model badge. */
export function extractComponentsV2ReplyBody(
  message: RawDiscordMessage,
  isFirstPage: boolean,
): string {
  const children = childrenOf(containerOf(message));
  const separatorIndex = children.findLastIndex(isFooterSeparator);
  const bodyChildren = separatorIndex >= 0 ? children.slice(0, separatorIndex) : children;
  // A divider Separator is a thematic break in the answer; put it back as `---`.
  const parts = bodyChildren.flatMap((child) => {
    if (child.type === SEPARATOR) return ["---"];
    if (child.type === COLLAPSIBLE) return searchLinkLines(child);
    return child.type === MEDIA_GALLERY ? galleryLines(child) : textDisplays([child]);
  });
  const withoutBadge = isFirstPage ? stripModelBadge(parts) : parts;
  return withoutBadge.join("\n");
}

function normalizedFilename(filename: string): string {
  return filename.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/"/g, "'");
}

export function normalizeAuthorLabel(rawLabel: string, authorId: string): string {
  const withoutLineBreaks = rawLabel.replace(/[\r\n\t]/g, " ");
  const withoutControls = withoutLineBreaks.replace(/[\p{Cc}\p{Cf}]/gu, "");
  const trimmed = withoutControls.replace(/[[\]]/g, "").trim();
  if (trimmed.length === 0) return authorId;
  return Array.from(trimmed).slice(0, 32).join("");
}

export interface AuthorNames {
  /** What the model reads: the display name with the unique username, `佐藤 (@satou_jayo)`. */
  label: string;
  /** What a message link shows: the display name alone. */
  displayName: string;
}

/**
 * Names one author the same way in history and in the current message.
 * The username is what tells apart members who share a display name. The
 * server nickname is not used: history read over REST carries no member, so
 * the current message alone would name the same person differently.
 *
 * The label always has both parts, even when they are equal: a bare
 * `@alice:` reads to the reply gate as a message addressed to alice. ASCII
 * parentheses in the label become full-width, so a display name cannot
 * imitate the trailing `(@username)`; webhook and bot names are free text,
 * so the username side is converted too. A link shows `displayName` as
 * Discord does.
 */
export function authorNames(author: {
  id: string;
  username: string;
  global_name?: string | null;
}): AuthorNames {
  const username = normalizeAuthorLabel(author.username, author.id);
  const displayName = normalizeAuthorLabel(author.global_name ?? "", "") || username;
  const fullWidth = (name: string): string =>
    name.replace(/[()]/gu, (paren) => (paren === "(" ? "（" : "）"));
  return { label: `${fullWidth(displayName)} (@${fullWidth(username)})`, displayName };
}

function authorFields(
  message: RawDiscordMessage,
): Pick<NormalizedMessage, "author" | "displayName" | "authorId"> {
  const names = authorNames(message.author);
  return { author: names.label, displayName: names.displayName, authorId: message.author.id };
}

function attachmentKind(contentType: string | null | undefined): NormalizedAttachmentKind {
  if (contentType?.startsWith("image/")) return "image";
  if (contentType === "application/pdf") return "pdf";
  if (contentType?.startsWith("audio/")) return "audio";
  if (contentType?.startsWith("video/")) return "video";
  return "other";
}

/** An audio attachment's transcript as the model reads it, marked as heard rather than written. */
export function formatTranscript(
  audio: { name: string; duration?: number | null; waveform?: string | null },
  text: string,
): string {
  const label = audio.waveform ? "音声メッセージ" : `音声 "${normalizedFilename(audio.name)}"`;
  const duration = audio.duration == null ? "" : ` ${Math.ceil(audio.duration)} 秒`;
  return `[${label}${duration}の文字起こし]\n${text || "（話し声を聞き取れなかった）"}`;
}

function attachmentsOf(message: RawDiscordMessage): NormalizedAttachment[] {
  return (message.attachments ?? []).map((attachment, index) => ({
    index: index + 1,
    id: attachment.id,
    kind: attachmentKind(attachment.content_type),
    filename: normalizedFilename(attachment.filename),
    sizeBytes: attachment.size,
    mimeType: attachment.content_type ?? null,
    url: attachment.url,
    ...(attachment.duration_secs != null && { durationSeconds: attachment.duration_secs }),
    ...(attachment.waveform && { voiceMessage: true }),
  }));
}

export function isDiscordMediaUrl(url: URL | null, allowMediaProxy: boolean): boolean {
  return (
    !!url &&
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    (url.hostname === "cdn.discordapp.com" ||
      url.hostname === "media.discordapp.net" ||
      (allowMediaProxy && /^images-ext-\d+\.discordapp\.net$/u.test(url.hostname)))
  );
}

export function normalizeExpressions(
  messages: readonly Pick<RawDiscordMessage, "id" | "content" | "sticker_items" | "embeds">[],
  attachmentCount = 0,
): Pick<NormalizedMessage, "text" | "attachments"> {
  const expressions: NormalizedAttachment[] = [];
  const append = (
    label: NonNullable<NormalizedAttachment["expression"]>["label"],
    messageId: string,
    id: string,
    name: string,
    url = "",
    mimeType: string | null = null,
  ): void => {
    expressions.push({
      index: attachmentCount + expressions.length + 1,
      id,
      kind: url ? "image" : "other",
      filename: normalizedFilename(name),
      sizeBytes: 0,
      mimeType,
      url,
      expression: { label, messageId },
    });
  };
  for (const message of messages) {
    for (const sticker of message.sticker_items ?? []) {
      const gif = sticker.format_type === StickerFormatType.GIF;
      const png =
        sticker.format_type === StickerFormatType.PNG ||
        sticker.format_type === StickerFormatType.APNG;
      const id = /^\d{1,20}$/u.test(sticker.id) ? sticker.id : "";
      const url =
        id &&
        (gif
          ? `https://media.discordapp.net/stickers/${id}.gif`
          : png
            ? `https://cdn.discordapp.com/stickers/${id}.png`
            : "");
      append(
        "スタンプ",
        message.id,
        sticker.id,
        sticker.name,
        url,
        gif ? "image/gif" : "image/png",
      );
    }
  }
  for (const message of messages) {
    for (const [index, embed] of (message.embeds ?? []).entries()) {
      if (embed.type === "gifv") {
        const proxy = embed.thumbnail?.proxy_url;
        append(
          "GIF",
          message.id,
          embed.url ?? proxy ?? String(index),
          embed.provider?.name || "GIF",
          proxy && isDiscordMediaUrl(URL.parse(proxy), true) ? proxy : undefined,
        );
      }
    }
  }
  const seen = new Set<string>();
  const text = messages
    .map((message) =>
      message.content.replace(CUSTOM_EMOJI_MARKUP, (_markup: string, name: string, id: string) => {
        if (!seen.has(id)) {
          seen.add(id);
          append(
            "絵文字",
            message.id,
            id,
            name,
            `https://cdn.discordapp.com/emojis/${id}.webp`,
            "image/webp",
          );
        }
        return `:${name}:`;
      }),
    )
    .filter(Boolean)
    .join("\n");
  return { text, attachments: expressions };
}

export function formatExpression(attachment: NormalizedAttachment, ref?: string): string {
  const location = ref === undefined ? "" : ` ${ref}/${attachment.index}:`;
  return `[${attachment.expression?.label}${location} "${attachment.filename}"]`;
}

function normalizeMessageContent(
  message: RawDiscordMessage,
): Pick<NormalizedMessage, "text" | "attachments"> {
  const attachments = attachmentsOf(message);
  const expressions = normalizeExpressions([message], attachments.length);
  return { text: expressions.text, attachments: [...attachments, ...expressions.attachments] };
}

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
}

function pollMediaText(media: RawDiscordPollMedia): string {
  const emoji = media.emoji;
  // A custom emoji carries an id; its name alone is what the model can read.
  const emojiText = emoji?.name ? (emoji.id ? `:${emoji.name}:` : emoji.name) : "";
  return oneLine([emojiText, media.text ?? ""].filter((part) => part.length > 0).join(" "));
}

/**
 * The reactions on one message, or on all pages of one bot reply, as
 * `[リアクション 👍 2（Bot も付けた）、:kusa: 1]`, summed per emoji in the order
 * Discord lists them. The bot's own reactions are counted like anyone's and
 * marked, so that the model can tell what it already reacted with. REST data
 * is not typed at runtime, so malformed entries are skipped.
 */
export function formatReactions(messages: readonly RawDiscordMessage[]): string | undefined {
  const counts = new Map<string, { label: string; count: number; me: boolean }>();
  for (const message of messages) {
    if (!Array.isArray(message.reactions)) continue;
    for (const reaction of message.reactions as unknown[]) {
      if (typeof reaction !== "object" || reaction === null) continue;
      const { count, emoji, me } = reaction as Partial<RawDiscordReaction>;
      if (typeof count !== "number" || count <= 0 || typeof emoji !== "object" || emoji === null) {
        continue;
      }
      const name = typeof emoji.name === "string" ? emoji.name : undefined;
      // A custom emoji's name can repeat across guilds; its ID keeps the counts apart.
      const key = emoji.id ? `custom:${emoji.id}` : name ? `unicode:${name}` : undefined;
      if (key === undefined) continue;
      // Discord sends a null name when a custom emoji's data is unavailable (for example it was
      // deleted); its count still stands.
      // Only control characters are replaced: format characters such as the
      // zero-width joiner hold multi-part emoji like ❤️‍🔥 together.
      const label = emoji.id
        ? `:${name ? oneLine(name) : "名前の分からない絵文字"}:`
        : (name ?? "").replace(/\p{Cc}+/gu, " ").trim();
      if (label.length === 0) continue;
      const entry = counts.get(key) ?? { label, count: 0, me: false };
      entry.count += count;
      entry.me ||= me === true;
      counts.set(key, entry);
    }
  }
  if (counts.size === 0) return undefined;
  return `[リアクション ${[...counts.values()].map(({ label, count, me }) => `${label} ${count}${me ? "（Bot も付けた）" : ""}`).join("、")}]`;
}

const JST_OFFSET_MS = 9 * 3_600_000;

function formatJst(ms: number): string {
  return `${new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")} JST`;
}

/**
 * Formats a poll for the model. `includeCounts: false` is for a poll in the
 * message that called the bot, whose counts mean nothing yet and which
 * discord.js reports as 0 even when Discord sent none.
 */
export function formatPoll(poll: RawDiscordPoll, nowMs: number, includeCounts = true): string {
  const expiryMs = poll.expiry ? Date.parse(poll.expiry) : Number.NaN;
  const expiry = Number.isFinite(expiryMs)
    ? expiryMs <= nowMs
      ? `締め切り済み（${formatJst(expiryMs)}）`
      : `締め切り ${formatJst(expiryMs)}`
    : undefined;
  const results = includeCounts ? poll.results : undefined;
  const state = results ? (results.is_finalized ? "確定" : "集計中") : undefined;
  const header = [`投票 "${pollMediaText(poll.question)}"`, expiry].filter(Boolean).join(" ");
  const lines = [`[${header}${state ? `・${state}` : ""}]`];
  const counts = new Map(results?.answer_counts.map((entry) => [entry.id, entry.count]));
  for (const answer of poll.answers) {
    const label = pollMediaText(answer.poll_media);
    if (!includeCounts) {
      lines.push(`- ${label}`);
      continue;
    }
    // An answer nobody picked is absent from answer_counts.
    const count = results ? `${counts.get(answer.answer_id) ?? 0} 票` : "不明";
    lines.push(`- ${label}: ${count}`);
  }
  if (results) {
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    lines.push(`（延べ票数 ${total}${poll.allow_multiselect ? "、複数選択" : ""}）`);
  }
  return lines.join("\n");
}

/** The one line for a poll-closed notice (type 46), or undefined when it is not one. */
export function formatPollResultNotice(message: RawDiscordMessage): string | undefined {
  if (message.type !== POLL_RESULT_MESSAGE_TYPE) return undefined;
  const embed = message.embeds?.find((candidate) => candidate.type === "poll_result");
  if (!embed) return undefined;
  const field = (name: string): string | undefined =>
    embed.fields?.find((candidate) => candidate.name === name)?.value;
  const rawQuestion = field("poll_question_text");
  const total = field("total_votes");
  // A notice without these would name no poll or invent a total.
  if (rawQuestion === undefined || total === undefined) return undefined;
  const question = oneLine(rawQuestion);
  const victor = field("victor_answer_text");
  const victorVotes = field("victor_answer_votes");
  // Discord names no victor on a tie or when nobody voted.
  const outcome =
    victor !== undefined && victorVotes !== undefined
      ? `「${oneLine(victor)}」が ${victorVotes} 票で最多（総票数 ${total}）`
      : `総票数 ${total}`;
  return `[投票の締め切り "${question}": ${outcome}]`;
}

function timestampMs(message: RawDiscordMessage): number {
  const parsed = Date.parse(message.timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeHumanMessage(
  message: RawDiscordMessage,
  nowMs = Date.now(),
): NormalizedMessage {
  return {
    id: message.id,
    channelId: message.channel_id,
    kind: "user",
    ...authorFields(message),
    time: message.timestamp,
    timestampMs: timestampMs(message),
    ...normalizeMessageContent(message),
    ...(message.poll && { poll: formatPoll(message.poll, nowMs) }),
    ...reactionsOf([message]),
    exchangeId: message.id,
  };
}

function reactionsOf(messages: readonly RawDiscordMessage[]): Pick<NormalizedMessage, "reactions"> {
  const reactions = formatReactions(messages);
  return reactions === undefined ? {} : { reactions };
}

/** Explicit quotes of other bots retain their text without DisQord's page filtering. */
export function normalizeExternalBotMessage(
  message: RawDiscordMessage,
  nowMs = Date.now(),
): NormalizedMessage {
  const componentText = (nodes: readonly unknown[]): string[] =>
    nodes.flatMap((node) => {
      if (!isComponent(node)) return [];
      if (node.type === TEXT_DISPLAY && typeof node.content === "string") return [node.content];
      return componentText(childrenOf(node));
    });
  const embedText = (message.embeds ?? []).flatMap((embed) => [
    embed.title,
    embed.description,
    embed.url,
    embed.author?.name,
    embed.author?.url,
    ...(embed.fields ?? []).flatMap((field) => [field.name, field.value]),
    embed.footer?.text,
  ]);
  return normalizeHumanMessage(
    {
      ...message,
      content: [message.content, ...embedText, ...componentText(message.components ?? [])]
        .filter((part) => typeof part === "string" && part.length > 0)
        .join("\n"),
    },
    nowMs,
  );
}

/**
 * A poll the bot sent with `create_poll`. It is not a reply page, so it has
 * no reply record; `exchangeId` is the message it answered, so deleting that
 * message hides the poll the way it hides the reply.
 */
export function normalizeBotPoll(
  message: RawDiscordMessage,
  exchangeId: string,
  nowMs = Date.now(),
): NormalizedMessage {
  return {
    id: message.id,
    channelId: message.channel_id,
    kind: "assistant",
    author: "assistant",
    time: message.timestamp,
    timestampMs: timestampMs(message),
    text: message.content,
    ...(message.poll && { poll: formatPoll(message.poll, nowMs) }),
    ...reactionsOf([message]),
    attachments: [],
    exchangeId,
  };
}

/** A poll-closed notice, placed as its author's message; `exchangeId` is the poll's. */
export function normalizePollResultNotice(
  message: RawDiscordMessage,
  exchangeId: string,
  fromBot: boolean,
): NormalizedMessage {
  return {
    id: message.id,
    channelId: message.channel_id,
    kind: fromBot ? "assistant" : "user",
    ...(fromBot ? { author: "assistant" } : authorFields(message)),
    time: message.timestamp,
    timestampMs: timestampMs(message),
    text: formatPollResultNotice(message) ?? "",
    ...reactionsOf([message]),
    attachments: [],
    exchangeId,
  };
}

export function normalizeBotReply(
  triggerMsgId: string,
  pages: readonly (RawDiscordMessage & { page?: ReplyPage })[],
): NormalizedMessage {
  const ordered = [...pages].sort((left, right) => (left.page?.seq ?? 0) - (right.page?.seq ?? 0));
  const first = ordered[0];
  const expressions = normalizeExpressions(
    ordered.map((page, index) => ({
      ...page,
      content: extractComponentsV2ReplyBody(page, index === 0),
    })),
  );
  return {
    id: first?.id ?? triggerMsgId,
    channelId: first?.channel_id ?? "",
    kind: "assistant",
    author: "assistant",
    time: first?.timestamp ?? "",
    timestampMs: first ? timestampMs(first) : 0,
    text: expressions.text,
    ...reactionsOf(ordered),
    attachments: expressions.attachments,
    exchangeId: triggerMsgId,
    triggerMsgId,
    pageIds: ordered.map((page) => page.id),
  };
}

function formatAttachment(attachment: NormalizedAttachment, ref: string): string {
  if (attachment.expression) return formatExpression(attachment, ref);
  const kind = attachment.voiceMessage
    ? "音声メッセージ"
    : { image: "画像", pdf: "PDF", audio: "音声", video: "動画", other: "その他" }[attachment.kind];
  const duration =
    attachment.kind === "audio" && attachment.durationSeconds !== undefined
      ? ` ${Math.ceil(attachment.durationSeconds)} 秒`
      : "";
  return `[添付 ${ref}/${attachment.index}: ${kind} "${attachment.filename}"${duration} ${attachment.sizeBytes} bytes]`;
}

/** The text and the poll, or a placeholder when the message has neither, then the reactions. */
export function messageBody(message: NormalizedMessage): string {
  const parts = [message.text, message.poll ?? ""].filter((part) => part.length > 0);
  if (parts.length === 0 && message.attachments.some(({ expression }) => expression)) {
    return message.reactions ?? "";
  }
  const body = parts.length > 0 ? parts.join("\n") : "（本文なし）";
  return message.reactions === undefined ? body : `${body}\n${message.reactions}`;
}

export function formatMessageForModel(
  message: NormalizedMessage,
  ref = message.ref ?? "m1",
): string {
  const body = messageBody(message);
  const attachments = message.attachments.map((attachment) => formatAttachment(attachment, ref));
  return [`[${ref}] ${message.author}:${body ? ` ${body}` : ""}`, ...attachments].join("\n");
}

export function formatMessageForTool(message: NormalizedMessage): {
  ref: string;
  author: string;
  kind: NormalizedMessageKind;
  time: string;
  text: string;
  poll?: string;
  reactions?: string;
  attachments: Array<{
    index: number;
    kind: NormalizedAttachmentKind;
    filename: string;
    size_bytes: number;
  }>;
  truncated: boolean;
} {
  return {
    ref: message.ref ?? "",
    author: message.author,
    kind: message.kind,
    time: message.time,
    text: [
      message.text,
      ...message.attachments
        .filter(({ expression }) => expression)
        .map((attachment) => formatExpression(attachment, message.ref)),
    ]
      .filter(Boolean)
      .join("\n"),
    ...(message.poll !== undefined && { poll: message.poll }),
    ...(message.reactions !== undefined && { reactions: message.reactions }),
    attachments: message.attachments.map(({ index, kind, filename, sizeBytes }) => ({
      index,
      kind,
      filename,
      size_bytes: sizeBytes,
    })),
    truncated: message.toolTruncated ?? false,
  };
}

export function estimateNormalizedMessageTokens(
  message: NormalizedMessage,
  ref = message.ref ?? "m1",
): number {
  return estimateTextTokens(formatMessageForModel(message, ref));
}
