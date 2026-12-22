import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { MessageFlags } from "discord.js";
import { ATTACHMENTS_HEADING, RUN_HEADING } from "../../src/bot/shellResultPublisher";
import { ApiKeyRepository } from "../../src/db/repositories/apiKey";
import { WINDOW_RAW_MESSAGE_LIMIT } from "../../src/services/conversationWindow";
import { CryptoService } from "../../src/services/cryptoService";
import { EmbedColors } from "../../src/types/embed";
import { REGENERATE_BUTTON_PREFIX } from "../../src/utils/buttonBuilder";
import { REASONING_COMPONENT_ID, WARNING_COMPONENT_ID } from "../../src/utils/chatContainerBuilder";
import { GUILD_EMOJI_LIST_LIMIT } from "../../src/utils/customEmoji";
import {
  extractComponentsV2Footer,
  type RawDiscordMessage,
} from "../../src/utils/discordMessageNormalizer";
import {
  cleanupCron,
  cronPreconditions,
  cronSearchPreconditions,
  guildOf,
  isProposalCard,
  type ScenarioEnv,
  verifyCron,
  verifyCronSearch,
} from "./cron";
import {
  buildDigitsPng,
  buildPdfData,
  DIGITS_MP4,
  DINNER_OGG,
  PDF_DATA,
  SPEECH_OGG,
  VIDEO_NUMBER,
} from "./fixtures";
import type { InputExpectation } from "./input";
import { deleteUnansweredMention } from "./missedMention";

export interface DiscordMessage {
  id: string;
  content: string;
  flags?: number;
  edited_timestamp?: string | null;
  author: { id: string; username: string; bot?: boolean };
  attachments?: { id: string }[];
  components?: unknown[];
}

/**
 * A reply as the scenarios see it. `body` and `footers` are told apart by
 * where the renderer puts them, never by what they say: the answer is model
 * output and may quote any footer, label, or error heading verbatim.
 */
export interface Reply {
  messages: DiscordMessage[];
  /** Every text of every page except the footers (so: model badge and answer). */
  body: string;
  /** The footer of each page that has one, in page order. */
  footers: string[];
  /** True when the reply ends in an error container (alone, or after the partial pages a failed stream leaves behind). */
  isError: boolean;
}

export interface ScenarioPost {
  prompt: string;
  mention?: boolean;
  files?: {
    name: string;
    type: string;
    data: Uint8Array<ArrayBuffer>;
    /** Discord requires both on the one file of a message sent with the voice message flag. */
    voice?: { duration_secs: number; waveform: string };
  }[];
  embeds?: { title?: string; description?: string; fields?: { name: string; value: string }[] }[];
  components?: unknown[];
  flags?: number;
  stickerIds?: string[];
}

export interface Scenario extends ScenarioPost {
  name: string;
  /** Run only when named on the command line. */
  manual?: boolean;
  stopBotWhileStreaming?: boolean;
  /** The bot is started only after the prompt is posted, so the scenario runs alone. */
  postBeforeStart?: boolean;
  /** The reply may post nothing, so the scenario ends at this line of the bot's log (or at a finished page). */
  finishedByLog?: string;
  /** What the person running the script has to do in Discord, printed once the prompt is sent. */
  userAction?: string;
  setup?: ScenarioPost & {
    fillerCount?: number;
    /** Reply to this fixture after any unrelated Bot messages. */
    reply?: boolean;
    after?: ScenarioPost[];
  };
  input?: InputExpectation;
  toolName?:
    | "read_earlier_messages"
    | "view_attachment"
    | "propose_cron_job"
    | "list_pins"
    | "read_x_post"
    | "search_messages";
  /** The bot must download the files of this run's setup post, which its log shows. */
  opensFixture?: boolean;
  timeoutMs?: number;
  /** Bot messages that are not part of the reply, such as a separate card; the reply is read without them. */
  excludeFromReply?: (message: DiscordMessage) => boolean;
  /** Returns why the scenario cannot run; checked before anything is posted. */
  before?: (
    channelId: string,
    request: (path: string, init?: RequestInit) => Promise<Response>,
    env: ScenarioEnv,
    botId: string,
  ) => Promise<string[]>;
  /** Returns the reasons the reply is wrong; empty means it passed. */
  check: (reply: Reply) => string[];
  verify?: (
    triggerId: string,
    channelId: string,
    request: (path: string, init?: RequestInit) => Promise<Response>,
    botId: string,
    env: ScenarioEnv,
  ) => Promise<string[]>;
  /**
   * Undoes what the scenario changed. It also runs when the run is interrupted,
   * possibly before the trigger was posted, so `triggerId` can be undefined.
   * `startedAt` is when the scenario began, before anything was posted.
   */
  cleanup?: (
    triggerId: string | undefined,
    channelId: string,
    request: (path: string, init?: RequestInit) => Promise<Response>,
    env: ScenarioEnv,
    startedAt: number,
  ) => Promise<string[]>;
}

interface PollMessage {
  author?: { id?: string };
  poll?: { answers?: { poll_media?: { text?: string } }[] };
}

function pollAnswers(poll: NonNullable<PollMessage["poll"]>): string[] {
  return (poll.answers ?? []).flatMap((answer) =>
    answer.poll_media?.text ? [answer.poll_media.text] : [],
  );
}

// Discord component types.
const TEXT_DISPLAY = 10;
const CONTAINER = 17;
const SEPARATOR = 14;
const FILE = 13;
const MEDIA_GALLERY = 12;
const STOP_BUTTON_ID_PREFIX = "stop_response_";

type Component = Record<string, unknown>;

function isComponent(node: unknown): node is Component {
  return typeof node === "object" && node !== null && !Array.isArray(node);
}

function containerOf(message: DiscordMessage): Component | undefined {
  return (message.components ?? []).filter(isComponent).find((c) => c.type === CONTAINER);
}

function childrenOf(container: Component | undefined): Component[] {
  return Array.isArray(container?.components) ? container.components.filter(isComponent) : [];
}

/**
 * `buildFinalContainer` and `buildStoppedContainer` end a page with a
 * Separator followed by one TextDisplay; nothing in the answer body can
 * produce a Separator, so that position identifies the footer.
 */
function footerOf(message: DiscordMessage): string | undefined {
  const raw: RawDiscordMessage = {
    id: message.id,
    channel_id: "",
    content: message.content,
    timestamp: "",
    author: message.author,
    components: message.components,
  };
  return extractComponentsV2Footer(raw);
}

function collectText(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out);
    return;
  }
  if (!isComponent(node)) return;
  // The reasoning above an answer is not part of the answer the checks read.
  if (node.id === REASONING_COMPONENT_ID) return;
  // A divider Separator is a thematic break in the answer.
  if (node.type === SEPARATOR && node.divider !== false) out.push("---");
  if (typeof node.content === "string") out.push(node.content);
  collectText(node.components, out);
  collectText(node.accessory, out);
}

/** `buildErrorContainer`: a red container holding exactly one TextDisplay that opens with the warning heading. */
function isErrorContainer(message: DiscordMessage): boolean {
  const container = containerOf(message);
  const children = childrenOf(container);
  const only = children[0];
  return (
    container?.accent_color === EmbedColors.RED &&
    children.length === 1 &&
    only?.type === TEXT_DISPLAY &&
    typeof only.content === "string" &&
    only.content.startsWith("## ⚠️ ")
  );
}

/**
 * `fitReasoning`: on the first page the reasoning TextDisplay (found by its
 * component id) comes right after the model badge, before the answer, with
 * its text in a spoiler; when it was cut, a File component for reasoning.md
 * follows it.
 */
function reasoningProblems(message: DiscordMessage | undefined): string[] {
  const children = childrenOf(message ? containerOf(message) : undefined);
  const index = children.findIndex(
    (c) => c.type === TEXT_DISPLAY && c.id === REASONING_COMPONENT_ID,
  );
  if (index === -1) {
    return [
      "the first message shows no reasoning (is reasoning display enabled, and does the model return reasoning text rather than only encrypted reasoning?)",
    ];
  }
  const reasoning = children[index];
  const next = children[index + 1];
  const truncated =
    typeof reasoning?.content === "string" && reasoning.content.includes("reasoning.md");
  return [
    ...(index === 1
      ? []
      : [`the reasoning is component ${index + 1}, not right after the model badge`]),
    ...(typeof reasoning?.content === "string" && /\|\|[\s\S]+\|\|/u.test(reasoning.content)
      ? []
      : truncated
        ? []
        : ["the reasoning text is not in a spoiler"]),
    ...(truncated && next?.type !== FILE
      ? ["the cut reasoning has no reasoning.md file component"]
      : []),
  ];
}

export function toReply(messages: DiscordMessage[]): Reply {
  const body: string[] = [];
  const footers: string[] = [];
  const lastMessage = messages.at(-1);
  for (const message of messages) {
    const footer = footerOf(message);
    const texts: string[] = [];
    if (message.content) texts.push(message.content);
    collectText(message.components, texts);
    if (footer !== undefined) {
      footers.push(footer);
      texts.pop(); // the footer is the last text collected
    }
    body.push(...texts);
  }
  return {
    messages,
    body: body.join("\n"),
    footers,
    isError: lastMessage !== undefined && isErrorContainer(lastMessage),
  };
}

function hasButton(node: unknown, idPrefix: string): boolean {
  if (Array.isArray(node)) return node.some((child) => hasButton(child, idPrefix));
  if (!isComponent(node)) return false;
  if (typeof node.custom_id === "string" && node.custom_id.startsWith(idPrefix)) return true;
  return hasButton(node.components, idPrefix) || hasButton(node.accessory, idPrefix);
}

export function isStreaming(reply: Reply): boolean {
  return reply.messages.some((message) => hasButton(message.components, STOP_BUTTON_ID_PREFIX));
}

/** Changes whenever a message is added, removed, or edited. */
export function snapshotKey(reply: Reply): string {
  return reply.messages.map((m) => `${m.id}@${m.edited_timestamp ?? ""}`).join(",");
}

const USAGE_FOOTER = /Tokens: \d+\+\d+=\d+/;
/** The bot leaves `Tokens:` out when only generated images reported a usage. */
const DETAILS_FOOTER = /(?:^|\| )(?:Tokens: \d+\+\d+=\d+|Cost: \$\d+\.\d+)(?= \||$)/u;
const STOPPED_FOOTER = /^🛑 Stopped \| \d+(\.\d+)?s/u;
const RESTART_STOPPED_FOOTER = /^🛑 Stopped by restart \| \d+(\.\d+)?s/u;

function lastPageFooter(reply: Reply): string | undefined {
  const lastMessage = reply.messages.at(-1);
  return lastMessage ? footerOf(lastMessage) : undefined;
}

/**
 * A reply is finished only when it shows a terminal state: the usage footer
 * of a final reply, the stopped footer, or an error container. "No stop
 * button" alone is not enough. The updater drops the streaming section from
 * one page before it sends the next, and that send can take longer than any
 * fixed quiet period, so an unfinished first page looks exactly like that.
 *
 * The usage footer exists only when `llm-details` is on for the guild, which
 * is why the scenarios require it.
 */
export function isFinished(reply: Reply): boolean {
  if (reply.messages.length === 0 || isStreaming(reply)) return false;
  if (reply.isError) return true;
  const footer = lastPageFooter(reply);
  return (
    footer !== undefined &&
    (DETAILS_FOOTER.test(footer) ||
      STOPPED_FOOTER.test(footer) ||
      RESTART_STOPPED_FOOTER.test(footer))
  );
}

/** The model id the bot reports in its usage footer, for the run log. */
export function modelOf(reply: Reply): string | undefined {
  return lastPageFooter(reply)?.match(/Model: (\S+)/)?.[1];
}

/** The cost in USD the bot reports in its usage footer (summed over every turn of the request), for the run log. */
export function costOf(reply: Reply): number | undefined {
  const match = lastPageFooter(reply)?.match(/Cost: \$(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : undefined;
}

function hasUsageFooter(reply: Reply): string[] {
  const footer = lastPageFooter(reply) ?? "";
  return USAGE_FOOTER.test(footer) && /Provider: \S/.test(footer)
    ? []
    : ["the last page has no usage footer with Tokens and Provider"];
}

function checkNumbers(reply: Reply): string[] {
  const numbers = reply.body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d+( +\d+)*$/.test(line))
    .flatMap((line) => line.split(/ +/));
  const gap = Array.from({ length: LONG_NUMBER_COUNT }, (_, i) => String(i + 1)).findIndex(
    (expected, i) => numbers[i] !== expected,
  );
  if (gap !== -1) {
    return [`number ${gap + 1} in the reply is ${numbers[gap] ?? "missing"}, not ${gap + 1}`];
  }
  if (numbers.length > LONG_NUMBER_COUNT) {
    return [`${numbers.length} numbers arrived, expected ${LONG_NUMBER_COUNT}`];
  }
  return [];
}

interface GalleryItem {
  media?: { url?: string; width?: number };
  description?: string;
}

function galleryItems(reply: Reply): GalleryItem[] {
  return reply.messages.flatMap((message) =>
    childrenOf(containerOf(message)).flatMap((c) =>
      c.type === MEDIA_GALLERY && Array.isArray(c.items) ? (c.items as GalleryItem[]) : [],
    ),
  );
}

/** Whether `text` holds `number` as a number of its own, with or without thousands separators. */
function hasNumber(text: string, number: string): boolean {
  return new RegExp(`(?<!\\d)${number}(?!\\d)`, "u").test(text.replace(/(?<=\d),(?=\d{3})/gu, ""));
}

function checkPages(reply: Reply): string[] {
  const last = (lastPageFooter(reply) ?? "").match(/ページ (\d+)\/(\d+)/);
  if (!last) return ["the last page has no page footer (ページ n/m)"];
  const [, page, total] = last;
  if (page !== total) {
    return [`the last page footer is ${page}/${total}, so the reply is incomplete`];
  }
  if (Number(total) < 2) return [`expected the reply to be split, got ${total} page`];
  if (reply.messages.length !== Number(total)) {
    return [`the footer says ${total} pages but ${reply.messages.length} messages arrived`];
  }
  return [];
}

/** Fresh per run so that history-recall can only pass through stored history. */
const HISTORY_PASSPHRASE = `sorama-${crypto.randomUUID().slice(0, 8)}`;
const READ_EARLIER_TOKEN = `earlier-${crypto.randomUUID().slice(0, 8)}`;
// 実行ごとに変える: 固定値だと、窓に残った前回の回答から答えても通ってしまう。
const WINDOW_TOKEN = `window-${crypto.randomUUID().slice(0, 8)}`;
const MESSAGE_REF_TOKEN = `ref-${crypto.randomUUID().slice(0, 8)}`;
const VIEW_ATTACHMENT_TOKEN = `ATTACH-${crypto.randomUUID().replaceAll("-", "")}`;
// 数字だけにする: 画像から読ませるので、見間違えやすい英字を入れない。
// 先頭を 0 にしない: 数として答えると先頭の 0 が落ち、正しく読めていても落ちる。
function randomSixDigits(): string {
  return String(100_000 + ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 900_000));
}
/** Exported so that the unit tests can build a reply that reads the image correctly. */
export const IMAGE_TOKEN = randomSixDigits();
const VIEW_IMAGE_TOKEN = randomSixDigits();
/** What math-set read from its image, for math-recall to ask back and to find in the LLM input. */
let mathFactors: string[] = [];
let mathTex: string | undefined;
const DISCORD_INFO_TOKEN = `PIN-${crypto.randomUUID()}`;
const DISCORD_INFO_SECRET = crypto.randomUUID();
/** The last page of this run's `chat` reply, whose regenerate button the next reply removes. */
let chatLastPage: DiscordMessage | undefined;
let discordInfoFixtureId: string | undefined;
let discordInfoPinNoticeId: string | undefined;
let discordInfoChannelName = "";
// No separators: Discord does not document how search splits a word at them.
const SEARCH_TOKEN = `SEARCH${crypto.randomUUID().slice(0, 8)}`;
const SEARCH_SECRET = crypto.randomUUID();
const SEARCH_INDEX_ATTEMPTS = 36;
const SEARCH_INDEX_INTERVAL_MS = 5_000;
let searchFixtureId: string | undefined;
const DISCORD_EVENT_NAME = `e2e-${crypto.randomUUID()}`;
// Whole minutes: a model rewriting the time in JST tends to drop seconds and milliseconds.
const DISCORD_EVENT_BASE = Math.ceil((Date.now() + 86_400_000) / 60_000) * 60_000;
const DISCORD_EVENT_START = new Date(DISCORD_EVENT_BASE).toISOString();
const DISCORD_EVENT_END = new Date(DISCORD_EVENT_BASE + 3_600_000).toISOString();
/** Enough numbers to fill a page (3800 characters) and part of a second. */
export const LONG_NUMBER_COUNT = 1200;
/** Several numbers per line so that the reply is not 1200 lines tall in the channel. */
export const LONG_NUMBERS_PER_LINE = 20;

const SETTINGS_REMEDY =
  "In a linked worktree, `mise run setup` copies the main worktree's data/disqord.db to the same path with the sqlite3 command; it keeps an existing file, so delete that first. Elsewhere, start the bot and choose a model with /model in the guild.";

/**
 * Throws before the bot is started on a database without the guild's settings.
 * The bot would create a missing file itself and answer with DEFAULT_MODEL,
 * which fails every scenario for a reason that does not point at the database.
 */
export async function requireGuildSettings(
  channelId: string,
  request: (path: string, init?: RequestInit) => Promise<Response>,
  databasePath: string,
): Promise<void> {
  if (!existsSync(databasePath)) {
    throw new Error(`No database at ${databasePath}. ${SETTINGS_REMEDY}`);
  }
  const guildId = await guildOf(channelId, request);
  const db = new Database(databasePath, { readonly: true });
  let found: boolean;
  try {
    // The sqlite3 command run on a missing path leaves a zero-byte file, which has no tables to query.
    found =
      statSync(databasePath).size > 0 &&
      db.query("SELECT 1 FROM guild_settings WHERE guild_id=?").get(guildId) !== null;
  } finally {
    db.close();
  }
  if (!found) {
    throw new Error(`No settings for guild ${guildId} in ${databasePath}. ${SETTINGS_REMEDY}`);
  }
}

/**
 * Discord indexes a new message some time after it is posted. The reason names
 * the last answer: 202 means the index is still being built, 200 that the
 * search ran without finding the message.
 */
export async function waitForSearchIndex(
  search: () => Promise<Response>,
  messageId: string,
  sleep: (ms: number) => Promise<void> = Bun.sleep,
): Promise<string[]> {
  let last = "";
  for (let attempt = 0; attempt < SEARCH_INDEX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(SEARCH_INDEX_INTERVAL_MS);
    const response = await search();
    if (!response.ok) return [`cannot search messages: HTTP ${response.status}`];
    const body = (await response.json()) as {
      messages?: { id: string }[][];
      total_results?: number;
      documents_indexed?: number;
    };
    if (body.messages?.flat().some((message) => message.id === messageId)) return [];
    last =
      response.status === 202
        ? `HTTP 202, documents_indexed ${body.documents_indexed}`
        : `HTTP ${response.status}, total_results ${body.total_results}`;
  }
  return [`the search fixture did not appear in Discord's search index: last answer ${last}`];
}

/** Read the settings the running bot reads; never silently skip a disabled path. */
export async function inputPreconditions(
  channelId: string,
  request: (path: string, init?: RequestInit) => Promise<Response>,
  env: ScenarioEnv,
  requirements: {
    history?: boolean;
    tweet?: boolean;
    images?: boolean;
    search?: boolean;
    audio?: boolean;
    code?: boolean;
  },
): Promise<string[]> {
  const channel = await request(`/channels/${channelId}`);
  if (!channel.ok)
    return [`cannot read the channel for input preconditions: HTTP ${channel.status}`];
  const { guild_id: guildId } = (await channel.json()) as { guild_id?: string };
  if (!guildId) return ["E2E_CHANNEL_ID is not a guild channel"];
  const db = new Database(env.databasePath, { readonly: true });
  // Whole rows, so that a bot of an older version, which lacks a newer column, can still be tested.
  let settings: Record<string, unknown> | null;
  try {
    settings = db
      .query<Record<string, unknown>, [string]>("SELECT * FROM guild_settings WHERE guild_id=?")
      .get(guildId);
  } finally {
    db.close();
  }
  return [
    ...(requirements.history && !settings?.history_enabled
      ? [
          `会話履歴 is off for guild ${guildId} in ${env.databasePath}: enable /config → 機能 → 会話履歴`,
        ]
      : []),
    ...(requirements.search && !settings?.message_search_enabled
      ? [
          `メッセージ検索 is off for guild ${guildId} in ${env.databasePath}: enable /config → 機能 → メッセージ検索`,
        ]
      : []),
    ...(requirements.tweet && settings?.twitter_expand_enabled === 0
      ? [
          `ツイート展開 is off for guild ${guildId} in ${env.databasePath}: enable /config → 応答 → ツイート展開`,
        ]
      : []),
    ...(requirements.images && !env.imageGenerationEnabled
      ? ["image generation is off for this deployment: set IMAGE_GENERATION_ENABLED=true in .env"]
      : []),
    ...(requirements.images && !settings?.image_generation_enabled
      ? [
          `画像生成 is off for guild ${guildId} in ${env.databasePath}: enable /config → 機能 → 画像生成`,
        ]
      : []),
    ...(requirements.code && !env.codeExecutionEnabled
      ? ["code execution is off for this deployment: set CODE_EXECUTION_ENABLED=true in .env"]
      : []),
    ...(requirements.code && !settings?.code_execution_enabled
      ? [
          `コード実行 is off for guild ${guildId} in ${env.databasePath}: enable /config → 機能 → コード実行`,
        ]
      : []),
    ...(requirements.audio && !settings?.transcription_enabled
      ? [
          `音声の文字起こし is off for guild ${guildId} in ${env.databasePath}: enable /config → 機能 → 音声の文字起こし`,
        ]
      : []),
    ...(requirements.audio && settings?.free_models_only
      ? [
          `無料モデル限定 is on for guild ${guildId} in ${env.databasePath}, which turns transcription off`,
        ]
      : []),
    ...(settings?.show_llm_details === 0
      ? [
          `LLM 詳細表示 is off for guild ${guildId} in ${env.databasePath}: enable /config → 応答 → LLM 詳細表示`,
        ]
      : []),
  ];
}

const CODE_INPUT = `e2e-${crypto.randomUUID()}`;
/** A digest of a fresh text: no model can answer it without running code. */
export const CODE_ANSWER = new Bun.CryptoHasher("sha256").update(CODE_INPUT).digest("hex");
/** Longer than the bot's own limit on publishing. */
const CODE_RESULTS_TIMEOUT_MS = 75_000;

/** The messages after an answer that show shell runs, their files, or warnings about them. */
export function isShellResult(message: DiscordMessage): boolean {
  const [first] = childrenOf(containerOf(message));
  return (
    first?.type === TEXT_DISPLAY &&
    (first.id === WARNING_COMPONENT_ID ||
      (typeof first.content === "string" && first.content.startsWith(RUN_HEADING)))
  );
}

/** Whether a bot message is not a page of the reply. A model may run code in any scenario. */
export function isApart(
  scenario: Pick<Scenario, "excludeFromReply">,
  message: DiscordMessage,
): boolean {
  return isShellResult(message) || scenario.excludeFromReply?.(message) === true;
}

function hasShellAttachments(message: DiscordMessage): boolean {
  const [first] = childrenOf(containerOf(message));
  return typeof first?.content === "string" && first.content.startsWith(ATTACHMENTS_HEADING);
}

/** Files shown by a File component, which Discord leaves out of the message's `attachments`. */
function shownFiles(message: DiscordMessage): { name: string; url: string }[] {
  return childrenOf(containerOf(message)).flatMap(({ type, name, file }) =>
    type === FILE && typeof name === "string" && isComponent(file) && typeof file.url === "string"
      ? [{ name, url: file.url }]
      : [],
  );
}

export async function shellResultProblems(messages: DiscordMessage[]): Promise<string[]> {
  const texts: string[] = [];
  collectText(
    messages.filter((message) => !hasShellAttachments(message)).map(({ components }) => components),
    texts,
  );
  const shown = texts.join("\n");
  const csv = messages.flatMap(shownFiles).find(({ name }) => name.endsWith(".csv"));
  const content = csv
    ? await fetch(csv.url, { signal: AbortSignal.timeout(10_000) }).then((response) =>
        response.ok ? response.text() : `HTTP ${response.status}`,
      )
    : "";
  return [
    ...(shown.includes("```sh\n") && shown.includes(CODE_INPUT)
      ? []
      : ["no message shows the command that was run"]),
    ...(csv ? [] : ["the results show no CSV file"]),
    ...(csv && !content.includes(CODE_ANSWER)
      ? ["the attached CSV does not hold the digest the code had to write"]
      : []),
  ];
}

/** The results follow the answer, so they are awaited here, after its footer ended the wait for it. */
async function verifyShellResults(
  triggerId: string,
  channelId: string,
  request: (path: string, init?: RequestInit) => Promise<Response>,
  botId: string,
): Promise<string[]> {
  const giveUpAt = Date.now() + CODE_RESULTS_TIMEOUT_MS;
  while (true) {
    const response = await request(`/channels/${channelId}/messages?after=${triggerId}&limit=50`);
    if (!response.ok) return [`cannot read the results: HTTP ${response.status}`];
    const results = ((await response.json()) as DiscordMessage[]).filter(
      (message) => message.author.id === botId && isShellResult(message),
    );
    if (results.some(hasShellAttachments) || Date.now() >= giveUpAt)
      return shellResultProblems(results);
    await Bun.sleep(2_500);
  }
}

const RECORDING = { name: "voice-message.ogg", type: "audio/ogg", data: SPEECH_OGG };

/**
 * The recording asks, in Japanese, what a 3500-yen item costs at 20% off plus 10% tax, and whether
 * a shop is open on December 24. None of the numbers is in the prompts.
 */
function checkRecording(reply: Reply): string[] {
  return [
    ...(/(?<![\d,，])3[,，]?500(?!\d)/u.test(reply.body)
      ? []
      : ["the reply does not name the price in the audio"]),
    ...(/(?<!\d)12\s*月\s*24\s*日/u.test(reply.body)
      ? []
      : ["the reply does not name the date in the audio"]),
    ...(/(?<![\d,，])3[,，]?080(?!\d)/u.test(reply.body)
      ? []
      : ["the reply does not answer the question in the audio with 3080"]),
    ...hasAudioFooter(reply),
  ];
}

/**
 * The recording asks, in Japanese, whether a dinner starts at half past seven at the place in front
 * of the station, and whether to bring an umbrella. It differs from the one `audio` leaves in the
 * channel, so opening that one instead fails.
 */
function checkVoiceMessage(reply: Reply): string[] {
  return [
    ...(/(?<![\d十])(?:7|七|19)\s*[時:：]\s*(?:半|30)/u.test(reply.body)
      ? []
      : ["the reply does not name the time in the voice message"]),
    ...(/駅前/u.test(reply.body) ? [] : ["the reply does not name the place in the voice message"]),
    ...(/傘/u.test(reply.body) ? [] : ["the reply does not name the item in the voice message"]),
    ...hasAudioFooter(reply),
  ];
}

function hasAudioFooter(reply: Reply): string[] {
  return [
    ...(/Audio: 1\ds/u.test(lastPageFooter(reply) ?? "")
      ? []
      : ["the footer does not show the transcribed seconds"]),
    ...hasUsageFooter(reply),
  ];
}

const BOT_TEXT_TOKEN = `bot-text-${crypto.randomUUID()}`;
const BOT_EMBED_TITLE_TOKEN = `bot-embed-title-${crypto.randomUUID()}`;
const BOT_EMBED_BODY_TOKEN = `bot-embed-body-${crypto.randomUUID()}`;
const BOT_EMBED_FIELD_TOKEN = `bot-embed-field-${crypto.randomUUID()}`;
const BOT_V2_TOKEN = `bot-v2-${crypto.randomUUID()}`;
const BOT_TWEET_TOKEN = `bot-tweet-${crypto.randomUUID()}`;
const BOT_DECOY_TOKEN = `bot-decoy-${crypto.randomUUID()}`;
const BOT_DECOY_V2_TOKEN = `bot-decoy-v2-${crypto.randomUUID()}`;
const BOT_DECOYS: ScenarioPost[] = [
  { prompt: BOT_DECOY_TOKEN, mention: false },
  {
    prompt: "",
    mention: false,
    flags: 1 << 15,
    components: [{ type: 10, content: BOT_DECOY_V2_TOKEN }],
  },
];
const BOT_EXCLUDED = [BOT_DECOY_TOKEN, BOT_DECOY_V2_TOKEN];
const FETCH_URL =
  "https://raw.githubusercontent.com/AtefAndrus/disqord/50a0d85ae1caea46593cf3d57a526f152b90b2e9/Dockerfile";
const FETCH_ANSWER = "b780593f3e10";
const FIRST_TWEET = { id: "20", text: "just setting up my twttr" };
let byokFixtureInserted = false;

function expressionScenario(kind: "sticker" | "custom-emoji"): Scenario {
  let expected = "";
  const scenario: Scenario = {
    name: kind,
    manual: true,
    prompt: "",
    before: async (channelId, request) => {
      const channel = await request(`/channels/${channelId}`);
      if (!channel.ok) return [`cannot read the scenario channel: HTTP ${channel.status}`];
      const { guild_id: guildId } = (await channel.json()) as { guild_id?: string };
      if (!guildId) return ["E2E_CHANNEL_ID is not a guild channel"];
      const resource = kind === "sticker" ? "stickers" : "emojis";
      const response = await request(`/guilds/${guildId}/${resource}`);
      if (!response.ok) return [`cannot list guild ${resource}: HTTP ${response.status}`];
      const expressions = (await response.json()) as Array<{
        id: string;
        name: string;
        available?: boolean;
        roles?: string[];
        animated?: boolean;
      }>;
      const available = expressions.filter((expression) => expression.available !== false);
      const firstNamed = new Map<string, (typeof available)[number]>();
      for (const expression of available) {
        if (/^\w{2,32}$/u.test(expression.name) && !firstNamed.has(expression.name)) {
          firstNamed.set(expression.name, expression);
        }
        if (firstNamed.size === GUILD_EMOJI_LIST_LIMIT) break;
      }
      const item =
        kind === "sticker"
          ? available[0]
          : [...firstNamed.values()].find(({ roles, animated }) => !animated && !roles?.length);
      if (!item)
        return [
          `guild ${guildId} needs an available ${kind === "sticker" ? "sticker" : "static, unrestricted custom emoji"}`,
        ];
      if (kind === "sticker") {
        scenario.stickerIds = [item.id];
        scenario.prompt = "このメッセージに付いているスタンプの名前をそのまま答えてください。";
        expected = item.name;
      } else {
        scenario.prompt = `このサーバーのカスタム絵文字 :${item.name}: を返信本文に使ってください。`;
        expected = `<:${item.name}:${item.id}>`;
      }
      return [];
    },
    check: (reply) => (reply.body.includes(expected) ? [] : [`reply did not include ${expected}`]),
  };
  return scenario;
}

export const SCENARIOS: Scenario[] = [
  expressionScenario("sticker"),
  expressionScenario("custom-emoji"),
  {
    name: "byok-invalid-key",
    manual: true,
    prompt: "[e2e] 無効な接続キーの確認です。こんにちはと答えてください。",
    before: async (channelId, request, env) => {
      const encryptionKey = process.env.ENCRYPTION_KEY;
      if (!encryptionKey || !/^[a-fA-F0-9]{64}$/.test(encryptionKey))
        return ["ENCRYPTION_KEY must match the running bot's encryption key"];
      const response = await request(`/channels/${channelId}`);
      if (!response.ok) return [`cannot read the channel for BYOK: HTTP ${response.status}`];
      if (!((await response.json()) as { guild_id?: string }).guild_id)
        return ["E2E_CHANNEL_ID is not a guild channel"];
      const db = new Database(env.databasePath);
      try {
        const repository = new ApiKeyRepository(db);
        if (repository.find(env.testerBotId, "user"))
          return [
            "tester bot already has a connected user key; disconnect it before byok-invalid-key",
          ];
        if (env.interrupted?.aborted) return ["BYOK scenario interrupted"];
        const encrypted = new CryptoService(encryptionKey).encrypt(
          "invalid-e2e-credential",
          `user:${env.testerBotId}`,
        );
        repository.upsert({
          ownerId: env.testerBotId,
          scope: "user",
          encryptedKey: encrypted.ciphertext,
          iv: encrypted.iv,
          authTag: encrypted.authTag,
        });
        byokFixtureInserted = true;
        return [];
      } finally {
        db.close();
      }
    },
    check: (reply) => [
      ...(!reply.isError
        ? ["expected an authentication error rather than a generated answer"]
        : []),
      ...(!reply.body.includes("/account") ? ["missing reconnect guidance for the user key"] : []),
      ...(!reply.body.includes("接続した OpenRouter キーが使えなくなっています")
        ? ["expected the connected user's authentication error, not a decryption or fallback error"]
        : []),
    ],
    cleanup: async (_triggerId, _channelId, _request, env) => {
      if (!byokFixtureInserted) return [];
      const db = new Database(env.databasePath);
      try {
        new ApiKeyRepository(db).delete(env.testerBotId, "user");
        byokFixtureInserted = false;
        return [];
      } finally {
        db.close();
      }
    },
  },
  {
    name: "cron-search",
    manual: true,
    prompt: "[e2e] 定期実行の Web 検索を確認します。準備ができたと一言答えて。",
    timeoutMs: 420_000,
    before: cronSearchPreconditions,
    check: (reply) => [
      ...(reply.isError ? ["the reply ended in an error"] : []),
      ...hasUsageFooter(reply),
    ],
    verify: verifyCronSearch,
    cleanup: (_triggerId, channelId, _request, env, startedAt) =>
      cleanupCron(channelId, env, startedAt),
  },
  {
    name: "cron",
    manual: true,
    prompt:
      "[e2e] 毎朝 9 時に「おはようございます」と挨拶する定期投稿を登録したい。propose_cron_job ツールで、名前 e2e-morning、スケジュール 0 9 * * * で提案して。",
    toolName: "propose_cron_job",
    // The reply, then a one-off job that waits for the once-a-minute ticker.
    timeoutMs: 420_000,
    excludeFromReply: isProposalCard,
    before: cronPreconditions,
    check: (reply) => [
      ...(reply.isError ? ["the reply ended in an error"] : []),
      ...hasUsageFooter(reply),
    ],
    verify: verifyCron,
    cleanup: (_triggerId, channelId, _request, env, startedAt) =>
      cleanupCron(channelId, env, startedAt),
  },
  {
    name: "discord-info",
    manual: true,
    setup: {
      prompt: "[e2e] ピン留めを会話窓の外から確認する。",
      mention: false,
      fillerCount: WINDOW_RAW_MESSAGE_LIMIT,
    },
    prompt: `[e2e] get_channel_info と list_pins を必ず使い、このチャンネルの名前と、${DISCORD_INFO_TOKEN} を含むピン留めメッセージに書かれた合言葉を教えて。`,
    toolName: "list_pins",
    before: async (channelId, request, env) => {
      const problems = await inputPreconditions(channelId, request, env, { history: true });
      if (problems.length) return problems;
      const channel = await request(`/channels/${channelId}`);
      if (!channel.ok) return [`cannot read channel: HTTP ${channel.status}`];
      discordInfoChannelName = ((await channel.json()) as { name: string }).name;
      const fixture = await request(`/channels/${channelId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: `Pinned fixture ${DISCORD_INFO_TOKEN}\n合言葉: ${DISCORD_INFO_SECRET}`,
          allowed_mentions: { parse: [] },
        }),
      });
      if (!fixture.ok) return [`cannot post pin fixture: HTTP ${fixture.status}`];
      discordInfoFixtureId = ((await fixture.json()) as { id: string }).id;
      const pin = await request(`/channels/${channelId}/pins/${discordInfoFixtureId}`, {
        method: "PUT",
      });
      if (!pin.ok) return [`cannot pin fixture: HTTP ${pin.status}`];
      const notices = await request(
        `/channels/${channelId}/messages?after=${discordInfoFixtureId}&limit=100`,
      );
      if (!notices.ok) return [`cannot read pin notice: HTTP ${notices.status}`];
      discordInfoPinNoticeId = (
        (await notices.json()) as {
          id: string;
          type: number;
          message_reference?: { message_id?: string };
        }[]
      ).find(
        (message) =>
          message.type === 6 && message.message_reference?.message_id === discordInfoFixtureId,
      )?.id;
      return discordInfoPinNoticeId ? [] : ["cannot find pin notice"];
    },
    check: (reply) => [
      ...hasUsageFooter(reply),
      ...(reply.isError ? ["the reply ended in an error"] : []),
      ...(!reply.body.includes(DISCORD_INFO_SECRET)
        ? ["the reply does not contain the pinned secret"]
        : []),
      ...(!discordInfoChannelName || !reply.body.includes(discordInfoChannelName)
        ? ["the reply does not contain the channel name"]
        : []),
    ],
    cleanup: async (_triggerId, channelId, request) => {
      if (!discordInfoFixtureId) return [];
      const problems: string[] = [];
      const fixtureId = discordInfoFixtureId;
      discordInfoFixtureId = undefined;
      const noticeId = discordInfoPinNoticeId;
      discordInfoPinNoticeId = undefined;
      for (const path of [
        `/channels/${channelId}/pins/${fixtureId}`,
        `/channels/${channelId}/messages/${fixtureId}`,
        ...(noticeId ? [`/channels/${channelId}/messages/${noticeId}`] : []),
      ]) {
        try {
          const response = await request(path, { method: "DELETE" });
          if (!response.ok && response.status !== 404)
            problems.push(`cannot clean up ${path}: HTTP ${response.status}`);
        } catch (error) {
          problems.push(
            `cannot clean up ${path}: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
      return problems;
    },
  },
  {
    name: "message-search",
    manual: true,
    setup: {
      prompt: "[e2e] メッセージ検索を会話窓の外から確認する。",
      mention: false,
      fillerCount: WINDOW_RAW_MESSAGE_LIMIT,
    },
    prompt: `[e2e] search_messages を必ず使い、${SEARCH_TOKEN} と書かれた過去の発言を探して、そこに書かれた合言葉を教えて。`,
    toolName: "search_messages",
    // The wait for the index, the filler posts, then the reply.
    timeoutMs: 420_000,
    before: async (channelId, request, env) => {
      const problems = await inputPreconditions(channelId, request, env, {
        history: true,
        search: true,
      });
      if (problems.length) return problems;
      const channel = await request(`/channels/${channelId}`);
      if (!channel.ok) return [`cannot read channel: HTTP ${channel.status}`];
      const { guild_id: guildId } = (await channel.json()) as { guild_id: string };
      const fixture = await request(`/channels/${channelId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: `Search fixture ${SEARCH_TOKEN}\n合言葉: ${SEARCH_SECRET}`,
          allowed_mentions: { parse: [] },
        }),
      });
      if (!fixture.ok) return [`cannot post search fixture: HTTP ${fixture.status}`];
      searchFixtureId = ((await fixture.json()) as { id: string }).id;
      return waitForSearchIndex(
        () =>
          request(
            `/guilds/${guildId}/messages/search?content=${SEARCH_TOKEN}&channel_id=${channelId}`,
          ),
        searchFixtureId,
      );
    },
    check: (reply) => [
      ...hasUsageFooter(reply),
      ...(reply.isError ? ["the reply ended in an error"] : []),
      ...(!reply.body.includes(SEARCH_SECRET)
        ? ["the reply does not contain the secret of the searched message"]
        : []),
    ],
    cleanup: async (_triggerId, channelId, request) => {
      if (!searchFixtureId) return [];
      const path = `/channels/${channelId}/messages/${searchFixtureId}`;
      searchFixtureId = undefined;
      const response = await request(path, { method: "DELETE" });
      return response.ok || response.status === 404
        ? []
        : [`cannot clean up ${path}: HTTP ${response.status}`];
    },
  },
  {
    // Paired with reaction-only, which must run right after it: the gate is asked only when the
    // conversation holds a message of the bot's, and this one offers nothing to accept.
    name: "reaction-only-answer",
    manual: true,
    prompt: "[e2e] 1 + 1 は？数字だけで答えて。",
    check: (reply) => hasUsageFooter(reply),
  },
  {
    name: "reaction-only",
    manual: true,
    prompt: "[e2e] ありがとう、助かった！",
    finishedByLog: "Reaction-only reply",
    timeoutMs: 60_000,
    before: async (channelId, request, env) => {
      const channel = await request(`/channels/${channelId}`);
      if (!channel.ok) return [`cannot read the channel: HTTP ${channel.status}`];
      const { guild_id: guildId } = (await channel.json()) as { guild_id?: string };
      const db = new Database(env.databasePath, { readonly: true });
      try {
        const settings = db
          .query<{ tools: number; history: number }, [string]>(
            "SELECT discord_tools_enabled AS tools, history_enabled AS history FROM guild_settings WHERE guild_id=?",
          )
          .get(guildId ?? "");
        return [
          ...(settings?.tools
            ? []
            : [
                `Discord 操作 is off for guild ${guildId} in ${env.databasePath}: enable /config → 機能 → Discord 操作`,
              ]),
          ...(settings?.history
            ? []
            : [
                `会話履歴 is off for guild ${guildId} in ${env.databasePath}: enable /config → 機能 → 会話履歴`,
              ]),
        ];
      } finally {
        db.close();
      }
    },
    check: (reply) =>
      reply.messages.length === 0
        ? []
        : ["the bot posted a page, which a model that answers in text also does"],
    verify: async (triggerId, channelId, request, botId) => {
      const response = await request(`/channels/${channelId}/messages/${triggerId}`);
      if (!response.ok) return [`cannot read the trigger: HTTP ${response.status}`];
      const { reactions } = (await response.json()) as {
        reactions?: { emoji: { id: string | null; name: string | null } }[];
      };
      // `me` on the trigger means the tester here, who reads it, so the bot is looked for by emoji.
      for (const { emoji } of reactions ?? []) {
        const name = emoji.id ? `${emoji.name}:${emoji.id}` : (emoji.name ?? "");
        const users = await request(
          `/channels/${channelId}/messages/${triggerId}/reactions/${encodeURIComponent(name)}`,
        );
        if (!users.ok) return [`cannot read the reaction's users: HTTP ${users.status}`];
        if (((await users.json()) as { id: string }[]).some((user) => user.id === botId)) return [];
      }
      return ["the trigger has no reaction from the bot"];
    },
  },
  {
    name: "discord-tools",
    manual: true,
    prompt: `[e2e] このメッセージに 👍 を付け、『賛成ですか？』を選択肢『はい』『いいえ』で投票にし、このメッセージから『e2e thread』という公開スレッドを作り、このメッセージをピン留めして。さらに名前『${DISCORD_EVENT_NAME}』、開始 ${DISCORD_EVENT_START}、終了 ${DISCORD_EVENT_END}、場所『e2e location』の外部イベントを作って。create_event を含む 5 つの Discord 操作ツールを必ず使って。`,
    before: async (_channelId, _request, env) =>
      env.botToken ? [] : ["the bot token is required to clean up scheduled events"],
    check: (reply) => hasUsageFooter(reply),
    verify: async (triggerId, channelId, request, botId) => {
      const problems: string[] = [];
      const messageResponse = await request(`/channels/${channelId}/messages/${triggerId}`);
      if (!messageResponse.ok) return [`cannot read trigger: HTTP ${messageResponse.status}`];
      const message = (await messageResponse.json()) as {
        reactions?: { emoji?: { name?: string } }[];
        thread?: { id: string };
        pinned?: boolean;
      };
      if (!message.reactions?.some((reaction) => reaction.emoji?.name === "👍"))
        problems.push("the trigger has no 👍 reaction");
      const pinsResponse = await request(`/channels/${channelId}/pins`);
      if (pinsResponse.ok) {
        const pins = (await pinsResponse.json()) as
          | { id?: string; items?: { message?: { id?: string } }[] }[]
          | { items?: { message?: { id?: string } }[] };
        const pinned = Array.isArray(pins)
          ? pins.some((item) => item.id === triggerId)
          : pins.items?.some((item) => item.message?.id === triggerId);
        if (!pinned) problems.push("the trigger is absent from the pin list");
      } else problems.push(`cannot read pins: HTTP ${pinsResponse.status}`);
      const threadId = message.thread?.id;
      if (!threadId) problems.push("the trigger has no thread");
      const recentResponse = await request(`/channels/${channelId}/messages?limit=50`);
      if (recentResponse.ok) {
        const recent = (await recentResponse.json()) as {
          author?: { id?: string };
          message_reference?: { message_id?: string };
          poll?: { question?: { text?: string }; answers?: { poll_media?: { text?: string } }[] };
        }[];
        if (
          !recent.some(
            (item) =>
              item.author?.id === botId &&
              item.message_reference?.message_id === triggerId &&
              item.poll?.question?.text === "賛成ですか？" &&
              item.poll.answers?.map((answer) => answer.poll_media?.text).join(",") ===
                "はい,いいえ",
          )
        )
          problems.push("the poll message was not found");
      } else problems.push(`cannot read poll messages: HTTP ${recentResponse.status}`);
      if (threadId) {
        const thread = await request(`/channels/${threadId}`);
        if (!thread.ok) problems.push(`cannot read thread: HTTP ${thread.status}`);
      }
      const channel = await request(`/channels/${channelId}`);
      if (!channel.ok) problems.push(`cannot read event guild: HTTP ${channel.status}`);
      else {
        const { guild_id: guildId } = (await channel.json()) as { guild_id: string };
        const response = await request(`/guilds/${guildId}/scheduled-events`);
        if (!response.ok) problems.push(`cannot read events: HTTP ${response.status}`);
        else {
          const events = (await response.json()) as {
            name: string;
            creator_id: string;
            entity_type: number;
            privacy_level: number;
            entity_metadata?: { location?: string };
            scheduled_start_time: string;
            scheduled_end_time: string | null;
          }[];
          const matches = events.filter(
            (event) => event.name === DISCORD_EVENT_NAME && event.creator_id === botId,
          );
          if (matches.length !== 1) problems.push("exactly one external event was not found");
          else {
            const event = matches[0];
            if (
              event?.entity_type !== 3 ||
              event.privacy_level !== 2 ||
              event.entity_metadata?.location !== "e2e location" ||
              Date.parse(event.scheduled_start_time) !== Date.parse(DISCORD_EVENT_START) ||
              Date.parse(event.scheduled_end_time ?? "") !== Date.parse(DISCORD_EVENT_END)
            )
              problems.push("the scheduled event does not match the requested external event");
          }
        }
      }
      return problems;
    },
    cleanup: async (triggerId, channelId, request, env) => {
      const problems: string[] = [];
      try {
        if (!env.botToken) problems.push("cannot clean up events without the bot token");
        else {
          const channel = await request(`/channels/${channelId}`);
          if (!channel.ok)
            problems.push(`cannot read event guild for cleanup: HTTP ${channel.status}`);
          else {
            const { guild_id: guildId } = (await channel.json()) as { guild_id: string };
            const headers = { Authorization: `Bot ${env.botToken}` };
            const events = await request(`/guilds/${guildId}/scheduled-events`, { headers });
            if (!events.ok) problems.push(`cannot read events for cleanup: HTTP ${events.status}`);
            else {
              for (const event of (await events.json()) as { id: string; name: string }[]) {
                if (event.name !== DISCORD_EVENT_NAME) continue;
                const deleted = await request(`/guilds/${guildId}/scheduled-events/${event.id}`, {
                  method: "DELETE",
                  headers,
                });
                if (!deleted.ok) problems.push(`cannot delete event: HTTP ${deleted.status}`);
              }
            }
          }
        }
      } catch (error) {
        problems.push(`cannot clean up events: ${error instanceof Error ? error.message : error}`);
      }
      if (triggerId === undefined) return problems;
      const response = await request(`/channels/${channelId}/messages/${triggerId}`);
      if (!response.ok)
        return [...problems, `cannot read trigger for cleanup: HTTP ${response.status}`];
      const message = (await response.json()) as { thread?: { id: string }; pinned?: boolean };
      if (message.thread?.id) {
        try {
          const deleted = await request(`/channels/${message.thread.id}`, { method: "DELETE" });
          if (!deleted.ok) problems.push(`cannot delete thread: HTTP ${deleted.status}`);
        } catch (error) {
          problems.push(`cannot delete thread: ${error instanceof Error ? error.message : error}`);
        }
      }
      if (message.pinned) {
        try {
          const unpinned = await request(`/channels/${channelId}/pins/${triggerId}`, {
            method: "DELETE",
          });
          if (!unpinned.ok) problems.push(`cannot unpin trigger: HTTP ${unpinned.status}`);
        } catch (error) {
          problems.push(`cannot unpin trigger: ${error instanceof Error ? error.message : error}`);
        }
      }
      return problems;
    },
  },
  {
    // Paired with poll-recall, which must run right after it. The model picks
    // the answers and is told to keep them out of its reply, so poll-recall
    // can only learn them from the poll itself. Needs `/config → 機能 →
    // 会話履歴` and `Discord 操作` enabled in the guild under test.
    name: "poll-create",
    manual: true,
    prompt:
      "[e2e] 『どれにしますか？』という投票を作って。選択肢は 3 つで、それぞれあなたがその場でランダムに作った英数字 8 文字の文字列にして。create_poll を必ず使い、返信の本文には選択肢を書かず「作成しました」とだけ書いて。",
    check: (reply) => hasUsageFooter(reply),
    verify: async (triggerId, channelId, request, botId) => {
      const response = await request(`/channels/${channelId}/messages?after=${triggerId}&limit=50`);
      if (!response.ok) return [`cannot read poll messages: HTTP ${response.status}`];
      const messages = (await response.json()) as (PollMessage & DiscordMessage)[];
      const poll = messages.find((item) => item.author?.id === botId && item.poll)?.poll;
      if (!poll) return ["the bot did not post a poll (is /config → 機能 → Discord 操作 enabled?)"];
      // Answers the model could guess, or that contain one another, would let
      // poll-recall pass without reading the poll.
      const answers = pollAnswers(poll);
      if (answers.length !== 3 || !answers.every((answer) => /^[A-Za-z0-9]{8}$/.test(answer)))
        return [`the poll answers ${answers.join(", ")} are not three 8-character codes`];
      if (new Set(answers.map((answer) => answer.toLowerCase())).size !== 3)
        return [`the poll answers ${answers.join(", ")} are not distinct`];
      // An answer in the reply would let poll-recall pass without reading the poll.
      const replyText = JSON.stringify(
        messages.filter((item) => item.author?.id === botId).map((item) => item.components),
      );
      const leaked = pollAnswers(poll).filter((answer) => replyText.includes(answer));
      return leaked.length === 0
        ? []
        : [
            `the reply names the poll answers ${leaked.join(", ")}, so poll-recall would prove nothing`,
          ];
    },
  },
  {
    name: "poll-recall",
    manual: true,
    prompt: "[e2e] さっき作った投票の質問と選択肢をすべて答えて。",
    check: (reply) => hasUsageFooter(reply),
    // The answers are known only from Discord, so this reads the poll and the
    // reply over REST rather than checking the reply against fixed text.
    verify: async (triggerId, channelId, request, botId) => {
      const before = await request(`/channels/${channelId}/messages?before=${triggerId}&limit=20`);
      if (!before.ok) return [`cannot read the poll: HTTP ${before.status}`];
      const poll = ((await before.json()) as PollMessage[]).find(
        (item) => item.author?.id === botId && item.poll,
      )?.poll;
      if (!poll) return ["no bot poll before the trigger (run poll-create first)"];
      const after = await request(`/channels/${channelId}/messages?after=${triggerId}&limit=50`);
      if (!after.ok) return [`cannot read the reply: HTTP ${after.status}`];
      const replyText = JSON.stringify(
        ((await after.json()) as (PollMessage & DiscordMessage)[])
          .filter((item) => item.author?.id === botId)
          .map((item) => item.components),
      );
      const missing = pollAnswers(poll).filter((answer) => !replyText.includes(answer));
      return missing.length === 0
        ? []
        : [
            `the reply lacks the poll answers ${missing.join(", ")} (is /config → 機能 → 会話履歴 enabled?)`,
          ];
    },
  },
  {
    name: "chat",
    prompt: "[e2e] 「接続確認OK」という語を含めて、1文で返事をして。",
    check: (reply) => {
      const lastPage = reply.messages.at(-1);
      chatLastPage = lastPage;
      return [
        ...(reply.body.includes("接続確認OK") ? [] : ["the reply does not contain 接続確認OK"]),
        ...hasUsageFooter(reply),
        ...(hasButton(lastPage?.components, REGENERATE_BUTTON_PREFIX)
          ? []
          : ["the last page has no regenerate button"]),
      ];
    },
  },
  {
    name: "tweet",
    prompt: "[e2e] https://x.com/jack/status/20 の本文を答えて。",
    input: { tweet: FIRST_TWEET },
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { tweet: true }),
    check: (reply) => [
      ...(reply.isError ? ["the tweet reply ended in an error"] : []),
      ...(reply.body.includes("twttr") ? [] : ["the reply does not contain twttr"]),
    ],
    // Only a reply of the same run: an earlier one may be missing from this bot's database.
    verify: async (_triggerId, channelId, request) => {
      if (!chatLastPage) return [];
      const before = toReply([chatLastPage]);
      // The bot removes it in the background, so it can outlast the new reply for a moment.
      for (let attempt = 0; attempt < 10; attempt++) {
        if (attempt > 0) await Bun.sleep(1_000);
        const page = await request(`/channels/${channelId}/messages/${chatLastPage.id}`);
        if (!page.ok) return [`cannot read the chat reply: HTTP ${page.status}`];
        const message = (await page.json()) as DiscordMessage;
        if (hasButton(message.components, REGENERATE_BUTTON_PREFIX)) continue;
        const after = toReply([message]);
        return [
          ...(after.body === before.body
            ? []
            : ["removing the regenerate button changed the text of the chat reply"]),
          ...(after.footers.join() === before.footers.join()
            ? []
            : ["removing the regenerate button changed the footer of the chat reply"]),
        ];
      }
      return ["the chat reply still has its regenerate button after the next reply"];
    },
  },
  {
    name: "history-tweet",
    manual: true,
    toolName: "read_x_post",
    setup: {
      // https://x.com/BarackObama/status/266031293945503744: check "Four more years".
      prompt: "[e2e] https://x.com/BarackObama/status/266031293945503744",
      mention: false,
    },
    prompt: "[e2e] さっきのポストを要約して。原文の英語も引用して。",
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { history: true, tweet: true }),
    check: (reply) => [
      ...(reply.isError ? ["the history tweet reply ended in an error"] : []),
      ...(reply.body.toLowerCase().includes("four more years")
        ? []
        : ["the reply does not contain Four more years"]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    name: "bot-reply-embed",
    manual: true,
    setup: {
      prompt: BOT_TEXT_TOKEN,
      mention: false,
      embeds: [
        {
          title: BOT_EMBED_TITLE_TOKEN,
          description: BOT_EMBED_BODY_TOKEN,
          fields: [{ name: "fixture", value: BOT_EMBED_FIELD_TOKEN }],
        },
      ],
      reply: true,
      after: BOT_DECOYS,
    },
    prompt: "[e2e] 返信先の本文、Embedのタイトル、説明、フィールドの値をそのまま答えて。",
    input: {
      quote: {
        tokens: [
          BOT_TEXT_TOKEN,
          BOT_EMBED_TITLE_TOKEN,
          BOT_EMBED_BODY_TOKEN,
          BOT_EMBED_FIELD_TOKEN,
        ],
        excludedTokens: BOT_EXCLUDED,
      },
    },
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { history: true }),
    check: (reply) => [
      ...hasUsageFooter(reply),
      ...[BOT_TEXT_TOKEN, BOT_EMBED_TITLE_TOKEN, BOT_EMBED_BODY_TOKEN, BOT_EMBED_FIELD_TOKEN]
        .filter((token) => !reply.body.includes(token))
        .map(() => "the answer lacks a reply-target text/Embed token"),
    ],
  },
  {
    name: "bot-reply-v2",
    manual: true,
    setup: {
      prompt: "",
      mention: false,
      flags: 1 << 15,
      components: [{ type: 17, components: [{ type: 10, content: BOT_V2_TOKEN }] }],
      reply: true,
      after: BOT_DECOYS,
    },
    prompt: "[e2e] 返信先のTextDisplayに書かれた文字列をそのまま答えて。",
    input: { quote: { tokens: [BOT_V2_TOKEN], excludedTokens: BOT_EXCLUDED } },
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { history: true }),
    check: (reply) => [
      ...hasUsageFooter(reply),
      ...(reply.body.includes(BOT_V2_TOKEN)
        ? []
        : ["the answer lacks the reply-target V2 TextDisplay token"]),
    ],
  },
  {
    name: "bot-reply-tweet",
    manual: true,
    setup: {
      prompt: `${BOT_TWEET_TOKEN}\nhttps://fixupx.com/jack/status/20`,
      mention: false,
      reply: true,
      after: BOT_DECOYS,
    },
    prompt: "[e2e] 返信先にあるXリンクの投稿本文を答えて。",
    input: {
      quote: { tokens: [BOT_TWEET_TOKEN], excludedTokens: BOT_EXCLUDED },
      tweet: FIRST_TWEET,
    },
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { history: true, tweet: true }),
    check: (reply) => [
      ...hasUsageFooter(reply),
      ...(reply.body.includes("twttr") ? [] : ["the answer lacks the fetched post text"]),
    ],
  },
  {
    // A run of numbers rather than an essay: the length is fixed instead of
    // up to the model, and text lost or repeated at a page break shows up as
    // a gap in the sequence.
    name: "long",
    prompt: `[e2e] 1 から ${LONG_NUMBER_COUNT} までの数字を、1 行に ${LONG_NUMBERS_PER_LINE} 個ずつ半角スペースで区切って、省略せずに書いて。500 で終わる行の次には print("hello") だけの Python のコードブロックを入れて。ほかには何も書かないで。`,
    timeoutMs: 300_000,
    check: (reply) => [
      ...checkPages(reply),
      ...checkNumbers(reply),
      ...(reply.body.includes('print("hello")') ? [] : ["the reply has no Python code block"]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // Discord shows a Markdown table as rows of pipes, so the system prompt
    // tells the model to use headings and lists instead. Named-only: whether
    // it passes depends on the model following that instruction against a
    // request that asks for a table outright.
    name: "no-table",
    manual: true,
    prompt: "[e2e] Python、Rust、Go の特徴を、速度・学習コスト・用途の 3 項目で表にして比較して。",
    check: (reply) => [
      ...(/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/mu.test(reply.body)
        ? ["the reply contains a Markdown table"]
        : []),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // Named-only: every run pays for an image.
    name: "image-generate",
    manual: true,
    timeoutMs: 240_000,
    prompt:
      "[e2e] generate_image を必ず 1 回だけ使い、白い背景に赤い丸が 1 つある画像を作って。返信の本文には「作成しました」とだけ書いて。",
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { images: true }),
    check: (reply) => {
      const images = galleryItems(reply);
      const [image] = images;
      return [
        ...(images.length === 1 ? [] : [`the reply shows ${images.length} images, not 1`]),
        // Discord reports a width only for a file it could read as an image.
        ...(image?.media?.url?.includes("/img_") && image.media.width
          ? []
          : ["the image is not one the bot generated, or Discord could not read it"]),
        ...(reply.footers.at(-1)?.includes("Images: 1")
          ? []
          : ["the footer does not say Images: 1"]),
        ...(DETAILS_FOOTER.test(lastPageFooter(reply) ?? "")
          ? []
          : ["the last page has no usage footer with Tokens or Cost"]),
      ];
    },
  },
  {
    // Named-only: every run pays for sandbox time.
    name: "code-execution",
    manual: true,
    timeoutMs: 360_000,
    prompt: `[e2e] シェルのツールでコマンドを実行して、文字列 ${CODE_INPUT} （改行は含めない）の SHA-256 を計算して。結果の 16 進数 64 文字だけを 1 行書いた result.csv を、最初の作業ディレクトリに作って。返信の本文には「ハッシュ: 」に続けて、計算した 16 進数を省略せずに書いて。`,
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { code: true }),
    check: (reply) => [
      ...(reply.body.includes(CODE_ANSWER) ? [] : ["the answer lacks the digest"]),
      ...(/Server tools: \$\d/u.test(reply.footers.at(-1) ?? "")
        ? []
        : ["the footer has no Server tools cost"]),
      ...hasUsageFooter(reply),
    ],
    verify: verifyShellResults,
  },
  {
    // A thematic break must reach Discord as a Separator with a divider (the
    // footer's Separator has none), not as literal `---` text. Named-only:
    // whether it passes depends on the model writing `---` exactly as asked,
    // and the conversion itself is covered by the messageCreate unit test.
    name: "separator",
    manual: true,
    prompt:
      "[e2e] 「前半」と「後半」の2段落で返事をして。2段落の間には、--- だけの行を1行だけ入れて。",
    check: (reply) => [
      ...(reply.messages.some((message) =>
        childrenOf(containerOf(message)).some((c) => c.type === SEPARATOR && c.divider !== false),
      )
        ? []
        : ["no Separator with a divider in the reply (was --- left as text?)"]),
      ...(reply.messages.some((message) =>
        childrenOf(containerOf(message)).some(
          (c) =>
            c.type === TEXT_DISPLAY &&
            typeof c.content === "string" &&
            /^\s*---\s*$/mu.test(c.content),
        ),
      )
        ? ["the reply still shows --- as text"]
        : []),
      ...hasUsageFooter(reply),
    ],
  },
  {
    name: "image",
    // A number drawn fresh on every run, not a choice the prompt lists: a
    // model that cannot see the image has nothing to pick from, and guessing
    // six digits passes one run in 900,000.
    prompt: "[e2e] この画像に書かれた 6 桁の数字を「数字: 」に続けて1行で答えて。",
    files: [{ name: "digits.png", type: "image/png", data: buildDigitsPng(IMAGE_TOKEN) }],
    check: (reply) => [
      ...(reply.body.includes(IMAGE_TOKEN)
        ? []
        : [`the reply does not contain the number ${IMAGE_TOKEN} drawn in the image`]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    name: "pdf",
    prompt: "[e2e] このPDFに書かれている secret word を1語で答えて。",
    files: [{ name: "secret.pdf", type: "application/pdf", data: PDF_DATA }],
    check: (reply) => [
      ...(/\bPINEAPPLE\b/i.test(reply.body)
        ? []
        : ["the reply does not contain the word in the PDF"]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // Manual because it passes only after `/config → 機能 → Web 検索 enabled` in the
    // guild under test, and every search is billed. The GitHub release
    // bun-v1.4.0 was published 2026-08-20T14:07:21Z: a fixed answer, unlike
    // a "latest version" that moves with every release. Naming the tag and
    // UTC keeps the model from answering a patch release or an announcement
    // date. `Searches: N` in the footer counts billed searches, which
    // says nothing about their results, so it alone does not show that a search returned
    // anything, and the result-link check is a text match
    // on the body, which a model writing the same heading and list itself
    // would also pass. Together they catch the common failures (search off,
    // links not appended) without proving where the links came from; the
    // unit tests of openrouter.ts and messageCreate.ts pin that. A model
    // that already knows the date still passes, so this does not show that
    // the answer came from the search.
    name: "search",
    manual: true,
    prompt:
      "[e2e] Web 検索で、oven-sh/bun の GitHub Release のうちタグ bun-v1.4.0 の公開日を UTC で調べて、「公開日: YYYY-MM-DD」の形の1行で答えて。",
    check: (reply) => [
      ...(/(?:^|\|)\s*Searches:\s*[1-9]\d*(?:\s*\([^)|]*\))?\s*(?=\||$)/.test(
        lastPageFooter(reply) ?? "",
      )
        ? []
        : ["the usage footer reports no web search (is /config → 機能 → Web 検索 enabled?)"]),
      ...(/^-# 検索結果\n- \[.+\]\(<https?:\/\/[^>\s]+>\)$/m.test(reply.body)
        ? []
        : ["the reply lists no search results (the search returned nothing)"]),
      ...(/^公開日:\s*2026-08-20\s*$/m.test(reply.body.normalize("NFKC").replace(/[*`]/g, ""))
        ? []
        : ["the reply has no 公開日: 2026-08-20 line"]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // Manual for the same reasons as `search`: it needs `/config → 機能 → Web 検索 enabled`
    // and each fetch is billed. The answer is part of an image digest in this
    // repository's Dockerfile at a fixed commit, which a model cannot know or
    // guess, so a reply that holds it read the page.
    name: "fetch",
    manual: true,
    prompt: `[e2e] ${FETCH_URL} を読んで、最初の FROM 行にある sha256: の後ろの先頭 12 文字を、「値: 」に続けて1行で答えて。`,
    check: (reply) => [
      ...(/(?:^|\|)\s*Fetches:\s*[1-9]\d*\s*(?=\||$)/.test(lastPageFooter(reply) ?? "")
        ? []
        : ["the usage footer reports no page fetch (is /config → 機能 → Web 検索 enabled?)"]),
      ...(reply.body.includes(FETCH_ANSWER)
        ? []
        : [`the reply does not contain ${FETCH_ANSWER} from the fetched page`]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // Requires `/config → 応答 → 推論表示 enabled`, `/config → 機能 → 会話履歴 enabled`, and a
    // model/provider that returns displayable reasoning. The tool call makes
    // the loop send the first turn's reasoning items back to OpenRouter, so
    // a rejected resend shows up as an error reply here. Observed
    // 2026-09-24: z-ai/glm-5.3-flash returned reasoning text on every reply,
    // while google/gemini-3.8-flash and openai/gpt-6-luna often returned only
    // encrypted reasoning, which fails the check without a code fault.
    // Observed 2026-10-10: z-ai/glm-5.3-flash passed again, while
    // anthropic/claude-haiku-5.5 and google/gemini-3.8-flash showed no reasoning.
    // Observed 2026-12-19: deepseek/deepseek-v4.1-flash-1214 passed, while
    // meta/muse-ember-1.1 showed no reasoning.
    name: "reasoning",
    manual: true,
    toolName: "read_earlier_messages",
    prompt:
      "[e2e] 必ず read_earlier_messages を 1 回呼んでから、5 人を円卓に並べる並べ方が何通りあるか（回転は同じとみなす）を考え、数だけを短く答えて。",
    check: (reply) => [
      ...(reply.isError ? ["the reasoning reply ended in an error"] : []),
      ...reasoningProblems(reply.messages[0]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // Paired with history-recall, which must run right after it. The
    // passphrase is new on every run, so only the stored history can supply
    // it: a model cannot know it, and an earlier run's value does not match.
    // Needs `/config → 機能 → 会話履歴 enabled` in the guild under test.
    name: "history-set",
    manual: true,
    prompt: `[e2e] 合言葉は「${HISTORY_PASSPHRASE}」です。覚えておいて、「了解」とだけ返事をして。`,
    check: (reply) => hasUsageFooter(reply),
  },
  {
    name: "history-recall",
    manual: true,
    prompt: "[e2e] さっき伝えた合言葉を、「合言葉: 」に続けて1行で答えて。",
    check: (reply) => [
      ...(reply.body.includes(HISTORY_PASSPHRASE)
        ? []
        : [
            `the reply does not contain the passphrase ${HISTORY_PASSPHRASE} (is /config → 機能 → 会話履歴 enabled?)`,
          ]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // Paired with math-recall, which must run right after it. The model picks
    // the integers and writes them only in the formula, which reaches Discord
    // as an image, so math-recall can learn them only from the description
    // read back into the conversation window. Needs `/config → 機能 → 会話履歴`
    // enabled in the guild under test.
    name: "math-set",
    manual: true,
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { history: true }),
    prompt:
      "[e2e] 3 桁の整数を 2 つ自分で選び、その積を `a \\times b = c` の形の別行立ての式だけで書いて。式の外に数字を書かないで。",
    check: (reply) => {
      mathFactors = [];
      mathTex = undefined;
      const image = galleryItems(reply).find(({ media }) =>
        /\/math_[^/?]+(?:\?|$)/u.test(media?.url ?? ""),
      );
      if (!image) {
        return ["the reply shows no math image (did the model write a display formula?)"];
      }
      const factors = /(?<!\d)(\d{3})\s*\\times\s*(\d{3})(?!\d)/u
        .exec(image.description ?? "")
        ?.slice(1);
      if (!factors) {
        return [`the image description ${image.description} is not a product of two integers`];
      }
      const product = String(Number(factors[0]) * Number(factors[1]));
      const leaked = [...factors, product].filter((number) => hasNumber(reply.body, number));
      if (leaked.length > 0) {
        return [`the text holds ${leaked.join(", ")}, so math-recall would prove nothing`];
      }
      mathFactors = factors;
      mathTex = image.description;
      return [
        ...(image.media?.width ? [] : ["Discord could not read the math image"]),
        ...hasUsageFooter(reply),
      ];
    },
  },
  {
    name: "math-recall",
    manual: true,
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { history: true }),
    prompt: "[e2e] さっきの式の左辺の 2 つの整数を答えて。",
    // The answer alone would pass on numbers an earlier run left in the window.
    input: { previousReply: () => mathTex && `$$\n${mathTex}\n$$` },
    check: (reply) => {
      if (mathFactors.length === 0) return ["no integers to check (math-set must pass first)"];
      // The model may answer with another display formula, whose text is in the description.
      const answer = [reply.body, ...galleryItems(reply).map((item) => item.description)].join(
        "\n",
      );
      const missing = mathFactors.filter((number) => !hasNumber(answer, number));
      return [
        ...(missing.length === 0 ? [] : [`the reply lacks the integers ${missing.join(", ")}`]),
        ...hasUsageFooter(reply),
      ];
    },
  },
  {
    name: "history-window",
    manual: true,
    setup: {
      prompt: `[e2e] 窓の確認用の合言葉は ${WINDOW_TOKEN} です。`,
      mention: false,
    },
    prompt: "[e2e] メンションなしで直前に投稿された合言葉を答えて。",
    check: (reply) => [
      ...(reply.body.includes(WINDOW_TOKEN)
        ? []
        : ["the reply does not include the unmentioned message"]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // The bot rewrites a [m<N>] the model writes into a masked link to that
    // message. Named-only: it also fails when the model leaves the number
    // out or writes it bare, which is the instruction, not the rewrite.
    name: "message-ref",
    manual: true,
    setup: {
      prompt: `[e2e] リンク確認用の合言葉は ${MESSAGE_REF_TOKEN} です。`,
      mention: false,
    },
    // Earlier runs leave fixtures with other tokens in the channel, so the
    // prompt names this run's token rather than asking for the latest one.
    prompt: `[e2e] 合言葉 ${MESSAGE_REF_TOKEN} を投稿した発言を、発言番号で示して 1 行で答えて。`,
    check: (reply) => {
      // The badge can hold a model id and the link label the tester's name,
      // either of which may contain `m<N>` without being a message number.
      const answer = reply.body
        .replace(/^\*\*Model:\*\*.*$/gmu, "")
        .replace(/\[(?:\\.|[^\]\\\n])*\]\([^)\s]*\)/gu, "");
      return [
        // The label drops the author when the sentence already names them.
        ...(/\[(?:[^\]\n]+ の)?発言\]\(https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+\)/u.test(
          reply.body,
        )
          ? []
          : ["the reply has no masked link to a message (is /config → 機能 → 会話履歴 enabled?)"]),
        ...(/\[m\d+\]|\bm\d+\b/u.test(answer) ? ["the reply still shows a message number"] : []),
        ...(/\[current\]/u.test(answer) ? ["the reply still shows the [current] marker"] : []),
        ...hasUsageFooter(reply),
      ];
    },
    // A link of the right shape could be copied from an earlier run's reply in
    // the window, so the link must point at this run's fixture.
    verify: async (triggerId, channelId, request, botId) => {
      const before = await request(`/channels/${channelId}/messages?before=${triggerId}&limit=10`);
      if (!before.ok) return [`cannot read the fixture: HTTP ${before.status}`];
      const fixture = ((await before.json()) as DiscordMessage[]).find((item) =>
        item.content?.includes(MESSAGE_REF_TOKEN),
      );
      if (!fixture) return ["the fixture message is not before the trigger"];
      const after = await request(`/channels/${channelId}/messages?after=${triggerId}&limit=50`);
      if (!after.ok) return [`cannot read the reply: HTTP ${after.status}`];
      // The answer only, as check reads it: a link in the reasoning is not shown as the answer.
      const answer = toReply(
        ((await after.json()) as DiscordMessage[]).filter((item) => item.author?.id === botId),
      ).body;
      return new RegExp(`/channels/\\d+/${channelId}/${fixture.id}\\)`, "u").test(answer)
        ? []
        : [`the reply does not link to the fixture message ${fixture.id}`];
    },
  },
  {
    name: "read-earlier",
    manual: true,
    toolName: "read_earlier_messages",
    setup: {
      prompt: `[e2e] 過去の発言に含める確認用トークンは ${READ_EARLIER_TOKEN} です。`,
      mention: false,
      fillerCount: WINDOW_RAW_MESSAGE_LIMIT,
    },
    prompt:
      "[e2e] 必ず read_earlier_messages を呼び出してから、取得した発言に含まれていた確認用トークンをそのまま答えて。",
    check: (reply) => [
      ...(reply.body.includes(READ_EARLIER_TOKEN)
        ? []
        : [`the reply does not contain the earlier-history token ${READ_EARLIER_TOKEN}`]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    name: "view-attachment",
    manual: true,
    toolName: "view_attachment",
    setup: {
      prompt: "[e2e] この添付ファイルを後で参照できるようにしておいて。",
      mention: false,
      files: [
        {
          name: "attachment.pdf",
          type: "application/pdf",
          data: buildPdfData(VIEW_ATTACHMENT_TOKEN, undefined, 12),
        },
      ],
    },
    // The token is generated per run and is absent from the prompt, so only a successful PDF tool read can reveal it.
    prompt:
      "[e2e] 必ず view_attachment で直前の添付ファイルを開き、添付ファイル内のトークンをそのまま答えて。",
    check: (reply) => [
      ...(reply.body.includes(VIEW_ATTACHMENT_TOKEN)
        ? []
        : ["the reply did not report the token from the attachment"]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // The image path of view_attachment returns the picture as an
    // input_image part, which some models behind OpenRouter drop silently,
    // so a failure here can be the model rather than the code: the FAIL
    // line names the model that answered. Observed 2026-09-23:
    // openai/gpt-6-luna dropped the image, google/gemini-3.8-flash read it.
    name: "view-image",
    manual: true,
    toolName: "view_attachment",
    setup: {
      prompt: "[e2e] この画像を後で参照できるようにしておいて。",
      mention: false,
      files: [{ name: "digits.png", type: "image/png", data: buildDigitsPng(VIEW_IMAGE_TOKEN) }],
    },
    prompt:
      "[e2e] 必ず view_attachment で直前の画像を開き、画像に書かれた 6 桁の数字を「数字: 」に続けて1行で答えて。",
    check: (reply) => [
      ...(reply.body.includes(VIEW_IMAGE_TOKEN)
        ? []
        : [
            `the reply does not contain the number ${VIEW_IMAGE_TOKEN} drawn in the image (rerun on a model known to read tool-returned images before treating this as a regression)`,
          ]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    // Named-only: a model without video input refuses the attachment.
    name: "video",
    manual: true,
    prompt: "[e2e] この動画に映っている 6 桁の数字を「数字: 」に続けて1行で答えて。",
    files: [{ name: "clip.mp4", type: "video/mp4", data: DIGITS_MP4 }],
    check: (reply) => [
      ...(reply.body.includes(VIDEO_NUMBER)
        ? []
        : [`the reply does not contain the number ${VIDEO_NUMBER} shown in the video`]),
      ...hasUsageFooter(reply),
    ],
  },
  {
    name: "audio",
    manual: true,
    prompt:
      "[e2e] 添付した音声の 2 つの質問を、出てくる金額と日付を省かずに書き出して。続けて、1 つ目の質問の答えを「合計: N円」の形の1行で書いて。",
    files: [RECORDING],
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { audio: true }),
    check: checkRecording,
  },
  {
    name: "voice-history",
    manual: true,
    toolName: "view_attachment",
    opensFixture: true,
    setup: {
      prompt: "",
      mention: false,
      flags: MessageFlags.IsVoiceMessage,
      files: [
        {
          ...RECORDING,
          data: DINNER_OGG,
          voice: { duration_secs: 14.3, waveform: Buffer.alloc(64, 128).toString("base64") },
        },
      ],
    },
    prompt:
      "[e2e] 必ず view_attachment で直前の音声メッセージを開いて、その中の質問を、出てくる時刻と場所と持ち物を省かずに書き出して。",
    before: (channelId, request, env) =>
      inputPreconditions(channelId, request, env, { history: true, audio: true }),
    check: checkVoiceMessage,
  },
  {
    name: "stop",
    manual: true,
    userAction: "press 停止 on the reply",
    prompt:
      "[e2e: 手動確認] 世界の主要な河川20本をそれぞれ500字以上で解説して。（この返信の「停止」ボタンを押してください）",
    timeoutMs: 600_000,
    check: (reply) =>
      STOPPED_FOOTER.test(lastPageFooter(reply) ?? "")
        ? []
        : ["the reply did not end with the stopped footer (nobody pressed 停止 in time)"],
  },
  {
    name: "shutdown",
    manual: true,
    stopBotWhileStreaming: true,
    prompt: "世界の主要な河川20本をそれぞれ500字以上で解説して。",
    check: (reply) =>
      RESTART_STOPPED_FOOTER.test(lastPageFooter(reply) ?? "")
        ? []
        : ["the reply did not end with the restart-stopped footer"],
  },
  {
    name: "missed-mention",
    manual: true,
    postBeforeStart: true,
    prompt: "[e2e] 「了解」とだけ答えて。",
    check: hasUsageFooter,
    verify: async (triggerId, channelId, request, botId) => {
      const response = await request(`/channels/${channelId}/messages?after=${triggerId}&limit=50`);
      if (!response.ok) return [`cannot read the reply's reference: HTTP ${response.status}`];
      const messages = (await response.json()) as Array<
        DiscordMessage & { message_reference?: { message_id?: string } }
      >;
      // On one page: the bot can also answer other missed mentions during the run, with the same note.
      return messages.some(
        (message) =>
          message.author.id === botId &&
          message.message_reference?.message_id === triggerId &&
          footerOf(message)?.startsWith("Bot の停止中に届いた発言への返答"),
      )
        ? []
        : ["no reply to the missed mention has the late-reply note in its footer"];
    },
    cleanup: deleteUnansweredMention,
  },
];
