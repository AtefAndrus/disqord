import { posix } from "node:path";
import {
  AttachmentBuilder,
  ContainerBuilder,
  DiscordAPIError,
  type Message,
  type MessageCreateOptions,
  type PartialMessage,
  RESTJSONErrorCodes,
} from "discord.js";
import type { IReplyResultRepository } from "../db/repositories/replyResult";
import type { IContainerFileClient } from "../llm/containerFileClient";
import {
  countFailedCommands,
  type ShellFileReference,
  type ShellItem,
} from "../llm/serverTools/shell";
import type { ShellRunRecord } from "../llm/toolLoop";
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

export const RUN_HEADING = "### コード実行";
export const ATTACHMENTS_HEADING = "### コード実行の添付ファイル";
export const FULL_OUTPUT_FILENAME = "shell-output.txt";
const CUT_SHORT_WARNING = "時間がかかったため、コード実行の結果の表示を打ち切りました";
const REFUSED_WARNING = "ファイルを添付できませんでした";
/** Longest text shown of each command and output, tried in turn until the run fits a message. */
const SHOWN_CHARS = [1_500, 500, 150] as const;
/** An output of short lines fills the channel long before it reaches the character limit. */
const SHOWN_LINES = 20;
const SHORTENED_NOTE = `-# 長いため途中を省いています。全文は ${FULL_OUTPUT_FILENAME} にあります。`;
const MAX_NAMED_FAILURES = 5;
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
  const edgeLines = SHOWN_LINES / 2;
  const fewer =
    lines.length > SHOWN_LINES
      ? [
          ...lines.slice(0, edgeLines),
          `…（${lines.length - SHOWN_LINES} 行省略）…`,
          ...lines.slice(-edgeLines),
        ].join("\n")
      : text;
  if (fewer.length <= maxChars) return fewer;
  const edge = Math.floor(maxChars / 2);
  const head = text.slice(0, edge).toWellFormed();
  const tail = text.slice(-edge).toWellFormed();
  return `${head}\n…（${text.length - edge * 2} 文字省略）…\n${tail}`;
}

function describeOutcome(item: ShellItem, index: number): string | undefined {
  if (!("output" in item)) return undefined;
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
  const error = "error" in item && item.error.trim() ? [codeBlock(item.error.trimEnd())] : [];
  const texts = [
    ...commands,
    ...("output" in item ? item.output.flatMap(({ stdout, stderr }) => [stdout, stderr]) : []),
  ].map((text) => text.trimEnd());
  const cuts = (maxChars: number): boolean =>
    texts.some((text) => shorten(text, maxChars) !== text);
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
  return [`=== コード実行 ${number} ===`, ...sections].join("\n");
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
  const { name, ext } = posix.parse(path);
  const clean = (text: string): string => text.replace(/[^A-Za-z0-9.-]+/gu, "_");
  const extension = clean(ext).slice(0, 16);
  const stem =
    clean(name)
      .replace(/^[._]+/u, "")
      .slice(0, MAX_FILENAME_CHARS) || "file";
  let candidate = `${stem}${extension}`;
  for (let copy = 2; used.has(candidate.toLowerCase()); copy += 1)
    candidate = `${stem}_${copy}${extension}`;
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
}

/** Downloads one file at a time until the message's attachment limits or `deadline` are reached. */
async function collectFiles(
  candidates: readonly ShellFileReference[],
  output: ResponseArtifact | undefined,
  client: IContainerFileClient,
  deadline: AbortSignal,
  fileDeadlineMs: number,
): Promise<CollectedFiles> {
  const artifacts = output ? [output] : [];
  const used = new Set(artifacts.map(({ filename }) => filename));
  let room = MAX_ATTACHMENT_TOTAL_BYTES - (output?.bytes.byteLength ?? 0);
  let leftOut = 0;
  const failed: string[] = [];
  for (const [index, file] of candidates.entries()) {
    if (deadline.aborted) break;
    if (artifacts.length >= MAX_FILES_PER_MESSAGE) {
      leftOut += candidates.length - index;
      break;
    }
    const limit = Math.min(room, MAX_CONTAINER_FILE_BYTES);
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(fileDeadlineMs)]);
    try {
      const size = await client.size(file, signal);
      if (size === 0 || size > limit) {
        leftOut += 1;
        continue;
      }
      const bytes = await client.download(file, limit, signal);
      room -= bytes.byteLength;
      artifacts.push(toArtifact(file.filename, bytes, used));
    } catch (error) {
      if (deadline.aborted) break;
      failed.push(pathLabel(file.filename));
      logger.warn("Failed to read a container file", {
        containerId: file.container_id,
        error: error instanceof Error ? error.message : typeof error,
      });
    }
  }
  const unnamed = failed.length - MAX_NAMED_FAILURES;
  return {
    artifacts,
    warnings: [
      ...failed.slice(0, MAX_NAMED_FAILURES).map((label) => `${label} の取得に失敗しました`),
      ...(unnamed > 0 ? [`ほか ${unnamed} 件のファイルの取得に失敗しました`] : []),
      ...(leftOut > 0
        ? [`空か、件数や大きさの上限を超えるファイル ${leftOut} 件は表示していません`]
        : []),
    ],
  };
}

async function isDeleted(message: Message): Promise<boolean> {
  try {
    await message.channel.messages.fetch({ message: message.id, force: true, cache: false });
    return false;
  } catch (error) {
    return error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage;
  }
}

async function deleteResult(
  messages: Pick<Message["channel"]["messages"], "delete">,
  id: string,
): Promise<void> {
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

/** Deletes the shell results of a message that was itself deleted. */
export async function deleteShellResults(
  trigger: Message | PartialMessage,
  results: IReplyResultRepository,
): Promise<void> {
  try {
    for (const id of results.list(trigger.id)) await deleteResult(trigger.channel.messages, id);
  } catch (error) {
    logger.warn("Failed to look up the shell results of a deleted message", {
      messageId: trigger.id,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

export interface ShellPublication {
  /** The message the reply answered. */
  trigger: Message;
  runs: ShellRunRecord;
  /** The generation ended with a complete answer, so nothing can still be writing in the container. */
  completed: boolean;
  files: IContainerFileClient;
  results?: IReplyResultRepository;
  isClosing: () => boolean;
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
  isClosing,
  deadlineMs = PUBLISH_DEADLINE_MS,
  fileDeadlineMs = CONTAINER_FILE_DEADLINE_MS,
}: ShellPublication): Promise<void> {
  const { channel } = trigger;
  if (!("send" in channel)) return;
  const deadline = AbortSignal.timeout(deadlineMs);
  const sent: string[] = [];
  const send = async (payload: MessageCreateOptions): Promise<void> => {
    const { id } = await channel.send(payload);
    sent.push(id);
    try {
      results?.append(trigger.id, id);
    } catch (error) {
      logger.warn("Failed to record a shell result message", {
        messageId: id,
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  };
  /** True when nothing more may be sent. */
  const isOver = async (): Promise<boolean> => {
    if (isClosing()) return true;
    if (!(await isDeleted(trigger))) return false;
    for (const id of sent.splice(0)) await deleteResult(channel.messages, id);
    return true;
  };

  try {
    const shown = runs.items.map((item, index) => ({
      item,
      number: index + 1,
      ...buildShellRunContainer(item, index + 1),
    }));
    for (const { container } of shown) {
      if (await isOver()) return;
      if (deadline.aborted) break;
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
      deadline,
      fileDeadlineMs,
    );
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
    if (deadline.aborted) {
      if (!(await isOver()))
        await send(
          toComponentsV2Payload(
            buildAttachmentMessages([], [...warnings, CUT_SHORT_WARNING])[0].container,
          ),
        );
    } else {
      for (const message of buildAttachmentMessages(collected.artifacts, warnings)) {
        if (await isOver()) return;
        try {
          await send(
            toComponentsV2Payload(
              message.container,
              message.files.length > 0 ? message.files : undefined,
            ),
          );
        } catch (error) {
          if (message.files.length === 0 || !isRefusedByDiscord(error)) throw error;
          await send(
            toComponentsV2Payload(
              buildAttachmentMessages([], [...warnings, REFUSED_WARNING])[0].container,
            ),
          );
          break;
        }
      }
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
  }
}
