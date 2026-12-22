import { posix } from "node:path";
import {
  AttachmentBuilder,
  type Channel,
  ContainerBuilder,
  DiscordAPIError,
  type Message,
  type MessageCreateOptions,
  RESTJSONErrorCodes,
  SnowflakeUtil,
} from "discord.js";
import type { IReplyResultRepository } from "../db/repositories/replyResult";
import type { IContainerFileClient } from "../llm/containerFileClient";
import {
  countFailedCommands,
  type ShellFileReference,
  type ShellItem,
} from "../llm/serverTools/shell";
import type { ShellRunRecord } from "../llm/toolLoop";
import { raceWithAbort } from "../services/chatService";
import { imageExtension } from "../services/imageGenerationSession";
import type { ResponseArtifact } from "../types";
import { EmbedColors } from "../types/embed";
import {
  addArtifacts,
  buildWarningText,
  MAX_TOTAL_BYTES_PER_MESSAGE,
  MAX_TOTAL_CHARS_PER_MESSAGE,
  measureTextBudget,
  toComponentsV2Payload,
  WARNING_COMPONENT_ID,
} from "../utils/chatContainerBuilder";
import { logger } from "../utils/logger";
import { ellipsizeUtf16 } from "../utils/message";
import { groupArtifacts, MAX_FILES_PER_MESSAGE } from "../utils/responseLayoutPlanner";
import { isRefusedByDiscord } from "./events/streamingUpdater";

export const MAX_CONTAINER_FILE_BYTES = 9 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_BYTES = 24 * 1024 * 1024;
export const CONTAINER_FILE_DEADLINE_MS = 15_000;
export const PUBLISH_DEADLINE_MS = 60_000;
const LOOKUP_DEADLINE_MS = 5_000;

export const RUN_HEADING = "### コード実行";
export const ATTACHMENTS_HEADING = "### コード実行の添付ファイル";
export const FULL_OUTPUT_FILENAME = "shell-output.txt";
const CUT_SHORT_WARNING = "時間がかかったため、コード実行の結果の表示を打ち切りました";
const REFUSED_WARNING = "ファイルを添付できませんでした";
/** Longest text shown of each command and output, tried in turn until the run fits a message. */
const SHOWN_CHARS = [1_500, 500, 150] as const;
/** An output of short lines fills the channel long before it reaches the character limit. */
const SHOWN_LINES = 20;
const SHORTENED_NOTE = `-# 長いため途中を省いています。省いた部分は ${FULL_OUTPUT_FILENAME} にあります。`;
const MAX_NAMED_FILES = 5;
const MAX_FILENAME_CHARS = 80;
const IMAGE_EXTENSION = /\.(png|jpe?g)$/iu;

/** A zero-width space between the backticks: a run of three would close the fence around it. */
function codeBlock(text: string, language = ""): string {
  const safe = text.replace(/`{3,}/gu, (ticks) => ticks.split("").join("\u200B"));
  return `\`\`\`${language}\n${safe || " "}\n\`\`\``;
}

/** Keeps the start and the end, where a command says what it does and how it went. */
function shorten(text: string, maxChars: number): string {
  const lines = text.split("\n");
  if (text.length <= maxChars && lines.length <= SHOWN_LINES) return text;
  const start = lines.slice(0, SHOWN_LINES / 2).join("\n");
  const end = lines.slice(-SHOWN_LINES / 2).join("\n");
  if (lines.length > SHOWN_LINES && start.length + end.length <= maxChars)
    return `${start}\n…（${lines.length - SHOWN_LINES} 行省略）…\n${end}`;
  const edge = Math.floor(maxChars / 2);
  const head = start.slice(0, edge).toWellFormed();
  const tail = end.slice(-edge).toWellFormed();
  return `${head}\n…（${text.length - head.length - tail.length} 文字省略）…\n${tail}`;
}

function describeOutcome(item: ShellItem, index: number): string | undefined {
  if (!("output" in item)) return "実行されませんでした";
  const outcome = item.output[index]?.outcome;
  if (!outcome) return "結果がありません";
  if (outcome.type === "timeout") return "タイムアウトしました";
  return outcome.exit_code === 0 ? undefined : `終了コード ${outcome.exit_code}`;
}

function commandsOf(item: ShellItem): string[] {
  return item.action?.commands ?? [];
}

function describeRun(item: ShellItem): { status: string; color: number } {
  if (!("output" in item))
    return { status: "サンドボックスで失敗しました", color: EmbedColors.RED };
  const total = commandsOf(item).length;
  const timeouts = item.output.filter(({ outcome }) => outcome.type === "timeout").length;
  if (timeouts > 0)
    return {
      status: `タイムアウト（${total} コマンド中 ${timeouts} 件）`,
      color: EmbedColors.ORANGE,
    };
  const failed = countFailedCommands(item) + Math.max(0, total - item.output.length);
  if (failed > 0)
    return { status: `失敗あり（${total} コマンド中 ${failed} 件）`, color: EmbedColors.RED };
  return item.status === "completed"
    ? { status: "成功", color: EmbedColors.GREEN }
    : { status: "途中で終わりました", color: EmbedColors.RED };
}

function commandBlock(item: ShellItem, index: number, maxChars: number): string {
  const commands = commandsOf(item);
  const output = "output" in item ? item.output[index] : undefined;
  const outcome = describeOutcome(item, index);
  const shown = (text: string): string => codeBlock(shorten(text.trimEnd(), maxChars));
  return [
    ...(commands.length > 1 ? [`**コマンド ${index + 1}**`] : []),
    codeBlock(shorten(commands[index].trimEnd(), maxChars), "sh"),
    ...(output?.stdout.trim() ? ["出力", shown(output.stdout)] : []),
    ...(output?.stderr.trim() ? ["エラー出力", shown(output.stderr)] : []),
    ...(output && !output.stdout.trim() && !output.stderr.trim() ? ["-# 出力はありません"] : []),
    ...(outcome ? [`-# ${outcome}`] : []),
  ].join("\n");
}

function isWithinMessage(text: string): boolean {
  const { chars, bytes } = measureTextBudget(text);
  return chars <= MAX_TOTAL_CHARS_PER_MESSAGE && bytes <= MAX_TOTAL_BYTES_PER_MESSAGE;
}

/** One message's worth of a run, and whether any of its text had to be left out. */
export function buildShellRunContainer(
  item: ShellItem,
  number: number,
): { container: ContainerBuilder; shortened: boolean } {
  const { status, color } = describeRun(item);
  const heading = `${RUN_HEADING} ${number}: ${status}`;
  const commands = commandsOf(item);
  const errors = "error" in item && item.error.trim() ? [item.error.trimEnd()] : [];
  const error = errors.map((text) => codeBlock(shorten(text, SHOWN_CHARS[0])));
  const texts = [
    ...commands,
    ...("output" in item ? item.output.flatMap(({ stdout, stderr }) => [stdout, stderr]) : []),
  ].map((text) => text.trimEnd());
  const cuts = (maxChars: number): boolean =>
    texts.some((text) => shorten(text, maxChars) !== text) ||
    errors.some((text) => shorten(text, SHOWN_CHARS[0]) !== text);
  const compose = (blocks: readonly string[], shortened: boolean): string => {
    const left = commands.length - blocks.length;
    return [
      heading,
      ...blocks,
      ...error,
      ...(left > 0 ? [`-# ほか ${left} コマンド`] : []),
      ...(shortened ? [SHORTENED_NOTE] : []),
    ].join("\n");
  };
  let text = compose([], commands.length > 0);
  let shortened = commands.length > 0;
  for (const maxChars of SHOWN_CHARS) {
    const blocks = commands.map((_, index) => commandBlock(item, index, maxChars));
    const candidate = compose(blocks, cuts(maxChars));
    if (isWithinMessage(candidate)) {
      text = candidate;
      shortened = cuts(maxChars);
      break;
    }
    if (maxChars !== SHOWN_CHARS.at(-1)) continue;
    // A command takes at least the 10 characters of its fence, so no more of them can fit. Taking
    // away the rest one by one would hold up the bot when a call lists tens of thousands.
    blocks.splice(MAX_TOTAL_CHARS_PER_MESSAGE / 10);
    while (blocks.length > 0 && !isWithinMessage(compose(blocks, true))) blocks.pop();
    text = compose(blocks, true);
  }
  return {
    container: new ContainerBuilder()
      .setAccentColor(color)
      .addTextDisplayComponents((display) => display.setContent(text)),
    shortened,
  };
}

function fullOutput(item: ShellItem, number: number): string {
  const sections = commandsOf(item).flatMap((command, index) => {
    const output = "output" in item ? item.output[index] : undefined;
    return [
      `--- コマンド ${index + 1} ---\n${command}`,
      ...(output ? [`--- 出力 ---\n${output.stdout}`, `--- エラー出力 ---\n${output.stderr}`] : []),
      `--- 結果: ${describeOutcome(item, index) ?? "終了コード 0"} ---`,
    ];
  });
  return [
    `=== コード実行 ${number} ===`,
    ...sections,
    ...("error" in item ? [`--- サンドボックスのエラー ---\n${item.error}`] : []),
  ].join("\n");
}

/** The messages after the runs: attachments, with the warnings on the last. */
export function buildAttachmentMessages(
  artifacts: readonly ResponseArtifact[],
  warnings: readonly string[],
): { container: ContainerBuilder; files: AttachmentBuilder[] }[] {
  const groups = groupArtifacts(artifacts).filter(({ length }) => length > 0);
  if (groups.length === 0 && warnings.length > 0) groups.push([]);
  return groups.map((group, index) => {
    const container = new ContainerBuilder().setAccentColor(EmbedColors.BLURPLE);
    if (group.length > 0)
      container.addTextDisplayComponents((display) => display.setContent(ATTACHMENTS_HEADING));
    addArtifacts(container, group);
    const warning = index === groups.length - 1 ? buildWarningText(warnings) : undefined;
    if (warning)
      container.addTextDisplayComponents((display) =>
        display.setId(WARNING_COMPONENT_ID).setContent(warning),
      );
    return {
      container,
      files: group.map(
        ({ bytes, filename }) =>
          new AttachmentBuilder(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
            name: filename,
          }),
      ),
    };
  });
}

/**
 * The files worth offering, one per path, images first. Within each kind the
 * later runs come first, so that what an early run left behind is what the
 * limits drop. Dot directories are where tools keep their caches (matplotlib
 * writes its font list there), not where a result is put.
 */
export function selectCandidates(items: readonly ShellItem[]): ShellFileReference[] {
  const byPath = new Map<string, ShellFileReference>();
  for (const item of items.toReversed()) {
    if (!("files" in item)) continue;
    for (const file of item.files ?? []) {
      const path = posix.normalize(file.filename);
      const hidden = path
        .split("/")
        .some((part) => part === "__pycache__" || part === "node_modules" || /^\.[^.]/u.test(part));
      if (!hidden && !byPath.has(path)) byPath.set(path, file);
    }
  }
  const files = [...byPath.values()];
  const isImage = ({ filename }: ShellFileReference): boolean => IMAGE_EXTENSION.test(filename);
  return [...files.filter(isImage), ...files.filter((file) => !isImage(file))];
}

/** `attachment://` takes only a name Discord leaves unchanged, and each one once per message. */
function attachmentName(path: string, used: Set<string>): string {
  const clean = (text: string, maxChars: number): string =>
    text
      .replace(/[^A-Za-z0-9.-]+/gu, "_")
      .replace(/\.{2,}/gu, ".")
      .slice(0, maxChars)
      .replace(/^[._]+|[._]+$/gu, "");
  // Without its leading dots, or `..csv` would be a name of nothing but an extension.
  const { name, ext } = posix.parse(posix.basename(path).replace(/^\.+/u, ""));
  const stem = clean(name, MAX_FILENAME_CHARS) || "file";
  const extension = clean(ext, 16);
  const suffix = extension && `.${extension}`;
  let candidate = `${stem}${suffix}`;
  for (let copy = 2; used.has(candidate.toLowerCase()); copy += 1)
    candidate = `${stem}_${copy}${suffix}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

function toArtifact(path: string, bytes: Uint8Array, used: Set<string>): ResponseArtifact {
  const filename = attachmentName(path, used);
  const extension = IMAGE_EXTENSION.exec(filename)?.[1].toLowerCase().replace("jpeg", "jpg");
  return {
    // Discord shows an image whose name does not match its content as broken.
    kind: extension && imageExtension(bytes) === extension ? "image" : "file",
    bytes,
    filename,
  };
}

/** A path from the sandbox, made safe to show in a line of the bot's own. */
function pathLabel(path: string): string {
  return `\`${ellipsizeUtf16(path.replace(/[`\p{Cc}]+/gu, " "), MAX_FILENAME_CHARS)}\``;
}

interface CollectedFiles {
  artifacts: ResponseArtifact[];
  warnings: string[];
  /** `signal` ended the collection before every candidate was looked at. */
  cutShort: boolean;
}

/** One line for each of the first few names, and one for the rest. */
function listNames(
  names: readonly string[],
  named: (label: string) => string,
  rest: (count: number) => string,
): string[] {
  const unnamed = names.length - MAX_NAMED_FILES;
  return [
    ...names.slice(0, MAX_NAMED_FILES).map((path) => named(pathLabel(path))),
    ...(unnamed > 0 ? [rest(unnamed)] : []),
  ];
}

/** Downloads one file at a time until the message's attachment limits are reached or `signal` aborts. */
async function collectFiles(
  candidates: readonly ShellFileReference[],
  output: ResponseArtifact | undefined,
  client: IContainerFileClient,
  signal: AbortSignal,
  fileDeadlineMs: number,
): Promise<CollectedFiles> {
  const artifacts = output ? [output] : [];
  const used = new Set(artifacts.map(({ filename }) => filename));
  let room = MAX_ATTACHMENT_TOTAL_BYTES - (output?.bytes.byteLength ?? 0);
  let leftOut = 0;
  let cutShort = false;
  const failed: string[] = [];
  const empty: string[] = [];
  for (const [index, file] of candidates.entries()) {
    if (signal.aborted) {
      cutShort = true;
      break;
    }
    if (artifacts.length >= MAX_FILES_PER_MESSAGE) {
      leftOut += candidates.length - index;
      break;
    }
    const limit = Math.min(room, MAX_CONTAINER_FILE_BYTES);
    const fileSignal = AbortSignal.any([signal, AbortSignal.timeout(fileDeadlineMs)]);
    try {
      const size = await client.size(file, fileSignal);
      if (size > limit) {
        leftOut += 1;
        continue;
      }
      const bytes = size === 0 ? undefined : await client.download(file, limit, fileSignal);
      // The file can have been emptied since its size was read.
      if (!bytes?.byteLength) {
        empty.push(file.filename);
        continue;
      }
      room -= bytes.byteLength;
      artifacts.push(toArtifact(file.filename, bytes, used));
    } catch (error) {
      if (signal.aborted) {
        cutShort = true;
        break;
      }
      failed.push(file.filename);
      logger.warn("Failed to read a container file", {
        containerId: file.container_id,
        error: error instanceof Error ? error.message : typeof error,
      });
    }
  }
  return {
    artifacts,
    cutShort,
    warnings: [
      ...listNames(
        failed,
        (label) => `${label} の取得に失敗しました`,
        (count) => `ほか ${count} 件のファイルの取得に失敗しました`,
      ),
      ...listNames(
        empty,
        (label) => `${label} は空のファイルです`,
        (count) => `ほか ${count} 件も空のファイルです`,
      ),
      ...(leftOut > 0
        ? [`件数や大きさの上限を超えるファイル ${leftOut} 件は表示していません`]
        : []),
    ],
  };
}

/** `unknown` covers a channel the bot can no longer read, where the message may be gone too. */
async function lookUp(
  message: Message,
  signal: AbortSignal,
): Promise<"exists" | "deleted" | "unknown"> {
  try {
    const found = await raceWithAbort(
      message.channel.messages.fetch({ message: message.id, force: true, cache: false }),
      signal,
    );
    return found.ok ? "exists" : "unknown";
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage)
      return "deleted";
    logger.warn("Could not check the message whose shell results are being published", {
      messageId: message.id,
      error: error instanceof Error ? error.name : typeof error,
      ...(error instanceof DiscordAPIError && { status: error.status, code: error.code }),
    });
    return "unknown";
  }
}

type ResultMessages = Pick<Message["channel"]["messages"], "delete">;

async function deleteResult(messages: ResultMessages, id: string): Promise<void> {
  try {
    await messages.delete(id);
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage)
      return;
    logger.warn("Failed to delete a shell result message", {
      messageId: id,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

/** The publications under way, by trigger ID, so that its deletion or a regeneration ends them. */
const publishing = new Map<string, AbortController>();

/** Deletes the shell results of a message that was deleted or is answered again, and ends their publication. */
export async function deleteShellResults(
  triggerId: string,
  results: IReplyResultRepository,
  findMessages: () => ResultMessages | Promise<ResultMessages>,
): Promise<void> {
  publishing.get(triggerId)?.abort();
  try {
    const ids = results.list(triggerId);
    if (ids.length === 0) return;
    const messages = await findMessages();
    for (const id of ids) await deleteResult(messages, id);
  } catch (error) {
    logger.warn("Failed to look up the shell results to delete", {
      messageId: triggerId,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * Takes the deletion from the raw packet, because discord.js emits `messageDelete` only for a
 * channel in its cache, which lacks threads archived before the bot started.
 */
export async function deleteShellResultsOnPacket(
  packet: { t?: string | null; d?: unknown },
  results: IReplyResultRepository,
  findChannel: (id: string) => Promise<Channel | null>,
): Promise<void> {
  if (packet.t !== "MESSAGE_DELETE" && packet.t !== "MESSAGE_DELETE_BULK") return;
  const { id, ids, channel_id } = packet.d as { id?: string; ids?: string[]; channel_id: string };
  // All at once: each call first stops its publication, which must not wait for other deletions.
  await Promise.all(
    (ids ?? (id ? [id] : [])).map((triggerId) =>
      deleteShellResults(triggerId, results, async () => {
        const channel = await findChannel(channel_id);
        if (!channel?.isTextBased()) throw new Error("no channel to delete from");
        return channel.messages;
      }),
    ),
  );
}

export interface ShellPublication {
  /** The message the reply answered. */
  trigger: Message;
  runs: ShellRunRecord;
  /** The generation ended with a complete answer, so nothing can still be writing in the container. */
  completed: boolean;
  files: IContainerFileClient;
  results?: IReplyResultRepository;
  /** Aborts when the bot starts to shut down. */
  closing: AbortSignal;
  deadlineMs?: number;
  fileDeadlineMs?: number;
}

/**
 * Posts what the shell did, after the answer. It never rejects: the answer is
 * already in its final form and must not be reported as failed.
 */
export async function publishShellResults({
  trigger,
  runs,
  completed,
  files,
  results,
  closing,
  deadlineMs = PUBLISH_DEADLINE_MS,
  fileDeadlineMs = CONTAINER_FILE_DEADLINE_MS,
}: ShellPublication): Promise<void> {
  const { channel } = trigger;
  // discord.js looks the channel up in its cache, and typed as always there it can be gone by now.
  if (!channel || !("send" in channel)) return;
  const deadline = AbortSignal.timeout(deadlineMs);
  const deletion = new AbortController();
  publishing.set(trigger.id, deletion);
  const ended = AbortSignal.any([closing, deletion.signal]);
  const sent: string[] = [];
  const send = async (payload: MessageCreateOptions): Promise<void> => {
    // discord.js sends a request again after a 5xx, which can follow a message that was created.
    const { id } = await channel.send({
      ...payload,
      nonce: SnowflakeUtil.generate().toString(),
      enforceNonce: true,
    });
    try {
      if (results && !results.append(trigger.id, id)) throw new Error("no reply record");
    } catch (error) {
      logger.warn("Failed to record a shell result message", {
        messageId: id,
        error: error instanceof Error ? error.name : typeof error,
      });
      // Without the record, nothing would delete it together with the trigger.
      await deleteResult(channel.messages, id);
      throw error;
    }
    sent.push(id);
  };
  /** True when nothing more may be sent. */
  const isOver = async (): Promise<boolean> => {
    const state = ended.aborted
      ? "unknown"
      : await lookUp(trigger, AbortSignal.any([ended, AbortSignal.timeout(LOOKUP_DEADLINE_MS)]));
    if (state === "deleted" || deletion.signal.aborted) {
      for (const id of sent.splice(0)) await deleteResult(channel.messages, id);
      return true;
    }
    return closing.aborted || state === "unknown";
  };

  try {
    const shown = runs.items.map((item, index) => ({
      item,
      number: index + 1,
      ...buildShellRunContainer(item, index + 1),
    }));
    let cutShort = false;
    for (const { container } of shown) {
      if (await isOver()) return;
      if (deadline.aborted) {
        cutShort = true;
        break;
      }
      await send(toComponentsV2Payload(container));
    }

    const cut = shown.filter(({ shortened }) => shortened);
    const output: ResponseArtifact | undefined =
      cut.length > 0
        ? {
            kind: "file",
            bytes: Buffer.from(
              cut.map(({ item, number }) => fullOutput(item, number)).join("\n\n"),
              "utf8",
            ),
            filename: FULL_OUTPUT_FILENAME,
          }
        : undefined;
    const showFiles = completed && !runs.aborted && runs.unreadableCount === 0;
    const collected = await collectFiles(
      showFiles ? selectCandidates(runs.items) : [],
      output,
      files,
      AbortSignal.any([deadline, ended]),
      fileDeadlineMs,
    );
    cutShort ||= collected.cutShort;
    const warnings = [
      ...(runs.unreadableCount > 0
        ? [
            completed && !runs.aborted
              ? `${runs.unreadableCount} 件の実行結果を確認できなかったため、生成されたファイルは表示しません`
              : `${runs.unreadableCount} 件の実行結果を表示できませんでした`,
          ]
        : []),
      ...(runs.omittedCount > 0
        ? [`${runs.omittedCount} 件の実行結果は大きすぎるため表示できません`]
        : []),
      ...collected.warnings,
    ];
    let refused = false;
    for (const { container, files: attached } of buildAttachmentMessages(
      collected.artifacts,
      warnings,
    )) {
      if (await isOver()) return;
      if (cutShort || deadline.aborted) {
        cutShort = true;
        break;
      }
      try {
        await send(toComponentsV2Payload(container, attached.length > 0 ? attached : undefined));
      } catch (error) {
        if (attached.length === 0 || !isRefusedByDiscord(error)) throw error;
        refused = true;
        break;
      }
    }
    const endings = [
      ...(refused ? [REFUSED_WARNING] : []),
      ...(cutShort ? [CUT_SHORT_WARNING] : []),
    ];
    if (endings.length > 0) {
      if (await isOver()) return;
      const [notice] = buildAttachmentMessages([], [...warnings, ...endings]);
      await send(toComponentsV2Payload(notice.container));
    }
    // The message can be deleted while the last send is on its way.
    await isOver();
  } catch (error) {
    logger.warn("Failed to publish shell results", {
      messageId: trigger.id,
      containerId: runs.containerId,
      sent: sent.length,
      // Not the error itself: it holds the request body, which quotes the commands.
      error: error instanceof Error ? error.name : typeof error,
      ...(error instanceof DiscordAPIError && { status: error.status, code: error.code }),
    });
  } finally {
    // A regeneration ends this publication and can start its own before this one is through.
    if (publishing.get(trigger.id) === deletion) publishing.delete(trigger.id);
  }
}
