import type { ChatMessageContent, ChatPlugin, GuildSettings } from "../types";
import { isDiscordMediaUrl, type NormalizedAttachment } from "../utils/discordMessageNormalizer";
import { logger } from "../utils/logger";

export type AttachmentRejectReason =
  | "UNSUPPORTED_MIME"
  | "MISSING_MIME"
  | "FETCH_FAILED"
  | "FILE_TOO_LARGE"
  | "TRANSCRIPTION_DISABLED"
  | "TRANSCRIPTION_FREE_ONLY"
  | "AUDIO_TOO_LONG"
  | "AUDIO_TOO_LARGE"
  | "TRANSCRIPTION_FAILED";

export interface RejectedAttachment {
  filename: string;
  reason: AttachmentRejectReason;
  /** What the reader can do about it, in full sentences. */
  detail?: string;
}

export interface AttachmentParseResult {
  parts: ChatMessageContent[];
  hasImage: boolean;
  hasPdf: boolean;
  hasVideo: boolean;
  /** Attachments to transcribe. Nothing has been downloaded or billed for them yet. */
  audio: IAttachmentInput[];
  rejected: RejectedAttachment[];
}

export interface IAttachmentInput {
  id: string;
  name: string;
  url: string;
  contentType: string | null;
  size?: number;
  /** Seconds. Absent on most files that are not voice messages. */
  duration?: number | null;
  /** Only a voice message's recording carries one. */
  waveform?: string | null;
}

/** Whether this guild's audio is transcribed; free-only guilds are left out because transcription is billed. */
export type AudioAvailability = "on" | "disabled" | "free-only";

export function audioAvailability(
  settings: Pick<GuildSettings, "transcriptionEnabled" | "freeModelsOnly">,
): AudioAvailability {
  // First, because turning transcription on would not help such a guild.
  if (settings.freeModelsOnly) return "free-only";
  return settings.transcriptionEnabled ? "on" : "disabled";
}

export const SUPPORTED_IMAGE_MIME: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export const SUPPORTED_FILE_MIME: ReadonlySet<string> = new Set(["application/pdf"]);

/** The transcription API's `format` for each MIME type, common aliases included. */
const AUDIO_FORMATS: ReadonlyMap<string, string> = new Map([
  ["audio/ogg", "ogg"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/flac", "flac"],
  ["audio/x-flac", "flac"],
  ["audio/mp4", "m4a"],
  ["audio/m4a", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/webm", "webm"],
  ["audio/aac", "aac"],
]);

function baseMime(contentType: string): string {
  return contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function audioFormat(contentType: string | null | undefined): string | undefined {
  return contentType ? AUDIO_FORMATS.get(baseMime(contentType)) : undefined;
}

/**
 * The type each video is sent as. OpenRouter's guide names a .mov file `video/mov`, while its
 * registered type is `video/quicktime`.
 */
const VIDEO_MIME: ReadonlyMap<string, string> = new Map([
  ["video/mp4", "video/mp4"],
  ["video/mpeg", "video/mpeg"],
  ["video/mov", "video/mov"],
  ["video/quicktime", "video/mov"],
  ["video/webm", "video/webm"],
]);

export function isSupportedVideo(contentType: string | null | undefined): boolean {
  return !!contentType && VIDEO_MIME.has(baseMime(contentType));
}

export const PDF_PARSER_PLUGIN: ChatPlugin = {
  id: "file-parser",
  pdf: { engine: "cloudflare-ai" },
};

// PDF 1 ファイルあたりの上限。Discord の通常添付は最大 25MB だが、
// 安全側に 20MB で頭打ちにし、メモリ/payload を抑える。
export const MAX_PDF_BYTES = 20 * 1024 * 1024;

/** In base64 it still fits in `MAX_TOOL_RESULT_PART_BYTES`, for a video `view_attachment` opens. */
export const MAX_VIDEO_BYTES = 20 * 1024 * 1024;

// 1 メッセージあたりの PDF と動画の合計サイズ上限。Discord は 1 メッセージに最大 10 attachments を
// 許可するため、最悪 10 × 20MB = 200MB を base64 化 (約 267MB) で抱える DoS リスクがある。
// 通常は 1〜2 個で十分なので 40MB に制限する。超過した添付は FILE_TOO_LARGE で reject。
export const MAX_TOTAL_FILE_BYTES = 40 * 1024 * 1024;

// fetch のタイムアウト。Discord CDN がハングしてもユーザを長く待たせない。
const FILE_FETCH_TIMEOUT_MS = 30_000;
const EXPRESSION_FETCH_TIMEOUT_MS = 5_000;
export const MAX_DISCORD_IMAGE_BYTES = 8 * 1024 * 1024;

/** Keeps a recording within the upstream provider's 60-second limit and the wait for a reply; not a measured value. */
export const MAX_AUDIO_SECONDS = 300;
/**
 * Five minutes at 192 kbit/s fit. It is also the only bound on a file whose duration Discord does
 * not report, which is why it is well below what the API accepts.
 */
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

const DOWNLOADS = {
  image: { maxBytes: MAX_DISCORD_IMAGE_BYTES, accepted: SUPPORTED_IMAGE_MIME },
  pdf: { maxBytes: MAX_PDF_BYTES, accepted: SUPPORTED_FILE_MIME },
  audio: { maxBytes: MAX_AUDIO_BYTES, accepted: AUDIO_FORMATS },
  video: { maxBytes: MAX_VIDEO_BYTES, accepted: VIDEO_MIME },
} as const;

export async function downloadDiscordAttachment(
  attachment: { url: string; mimeType?: string | null },
  kind: keyof typeof DOWNLOADS,
  signal: AbortSignal,
  allowMediaProxy = false,
  maxBytes: number = DOWNLOADS[kind].maxBytes,
): Promise<{ dataUrl: string; byteLength: number } | "too-large" | null> {
  let url = URL.parse(attachment.url);
  const { accepted } = DOWNLOADS[kind];
  try {
    for (let redirects = 0; url && redirects <= 5; redirects++) {
      if (signal.aborted || !isDiscordMediaUrl(url, allowMediaProxy)) return null;
      const response = await fetch(url, { redirect: "manual", signal });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        url = location ? URL.parse(location, url) : null;
        continue;
      }
      const finalUrl = URL.parse(response.url || url.href);
      const mimeHeader = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
      const mime = allowMediaProxy && mimeHeader === "image/apng" ? "image/png" : mimeHeader;
      const expected = attachment.mimeType ? baseMime(attachment.mimeType) : mime;
      if (
        !response.ok ||
        !finalUrl ||
        !isDiscordMediaUrl(finalUrl, allowMediaProxy) ||
        !mime ||
        !expected ||
        !accepted.has(mime) ||
        !accepted.has(expected)
      ) {
        await response.body?.cancel();
        return null;
      }
      const bytes = await readDiscordAttachmentBody(response, maxBytes, signal);
      if (!bytes || bytes === "too-large") return bytes;
      return {
        dataUrl: `data:${VIDEO_MIME.get(expected) ?? expected};base64,${Buffer.from(bytes).toString("base64")}`,
        byteLength: bytes.byteLength,
      };
    }
  } catch {
    return null;
  }
  return null;
}

async function readDiscordAttachmentBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array | "too-large" | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (!signal.aborted) {
      const next = await reader.read();
      if (next.done) {
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return "too-large";
      }
      chunks.push(next.value);
    }
    await reader.cancel();
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function parseExpressionImages(
  attachments: readonly NormalizedAttachment[],
): Promise<ChatMessageContent[]> {
  let emojiCount = 0;
  const images = attachments.flatMap((attachment) => {
    const { expression, kind, filename } = attachment;
    if (!expression || kind !== "image" || (expression.label === "絵文字" && ++emojiCount > 5)) {
      return [];
    }
    const name = expression.label === "絵文字" ? `:${filename}:` : `"${filename}"`;
    return [{ attachment, text: `[${expression.label} ${name} の画像]` }];
  });
  if (images.length === 0) return [];
  const signal = AbortSignal.timeout(EXPRESSION_FETCH_TIMEOUT_MS);
  const downloaded = await Promise.all(
    images.map(async ({ attachment, text }): Promise<ChatMessageContent[]> => {
      const image = await downloadDiscordAttachment(attachment, "image", signal, true);
      if (!image || image === "too-large") return [];
      return [
        { type: "text", text },
        { type: "image_url", image_url: { url: image.dataUrl } },
      ];
    }),
  );
  return downloaded.flat();
}

async function readPdf(attachment: IAttachmentInput, limit: number): Promise<Buffer | undefined> {
  const response = await fetch(attachment.url, {
    signal: AbortSignal.timeout(FILE_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  if (attachment.size !== undefined) {
    const buffer = await response.arrayBuffer();
    return buffer.byteLength <= limit ? Buffer.from(buffer) : undefined;
  }

  // MediaGallery and Thumbnail responses can omit the size of an uploaded attachment.
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks, bytes);
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
}

/** What the attachment's own metadata rules out, before anything is downloaded or billed. */
export function metadataRejection(
  { contentType, size, duration }: Pick<IAttachmentInput, "contentType" | "size" | "duration">,
  availability: AudioAvailability,
): AttachmentRejectReason | undefined {
  if (contentType === null) return "MISSING_MIME";
  if (SUPPORTED_IMAGE_MIME.has(contentType)) return undefined;
  if (SUPPORTED_FILE_MIME.has(contentType))
    return (size ?? 0) > MAX_PDF_BYTES ? "FILE_TOO_LARGE" : undefined;
  if (isSupportedVideo(contentType))
    return (size ?? 0) > MAX_VIDEO_BYTES ? "FILE_TOO_LARGE" : undefined;
  if (!audioFormat(contentType)) return "UNSUPPORTED_MIME";
  if (availability === "disabled") return "TRANSCRIPTION_DISABLED";
  if (availability === "free-only") return "TRANSCRIPTION_FREE_ONLY";
  if ((duration ?? 0) > MAX_AUDIO_SECONDS) return "AUDIO_TOO_LONG";
  return (size ?? 0) > MAX_AUDIO_BYTES ? "AUDIO_TOO_LARGE" : undefined;
}

/**
 * The attachments worth transcribing before anything else is checked: none when another one
 * already keeps the message from being answered, since the transcripts would be billed for nothing.
 */
export function transcribableAudio(
  attachments: { values(): Iterable<IAttachmentInput> },
  availability: AudioAvailability,
): IAttachmentInput[] {
  const all = [...attachments.values()];
  const fileBytes = all
    .filter(
      ({ contentType }) =>
        contentType !== null &&
        (SUPPORTED_FILE_MIME.has(contentType) || isSupportedVideo(contentType)),
    )
    .reduce((total, { size }) => total + (size ?? 0), 0);
  return fileBytes > MAX_TOTAL_FILE_BYTES ||
    all.some((attachment) => metadataRejection(attachment, availability))
    ? []
    : all.filter(({ contentType }) => audioFormat(contentType));
}

const REJECTION_TEXT: Record<AttachmentRejectReason, string> = {
  MISSING_MIME: "MIME を判定できませんでした",
  FETCH_FAILED: "ファイルの取得に失敗しました",
  FILE_TOO_LARGE: "PDF と動画のサイズ上限 (1ファイル 20MB / 合計 40MB) を超えています",
  UNSUPPORTED_MIME: "サポート外の形式です",
  TRANSCRIPTION_DISABLED:
    "サポート外の形式です。管理者が `/config` の「機能」で「音声の文字起こし」を有効にすると、音声にも答えられます",
  TRANSCRIPTION_FREE_ONLY: "無料モデル限定のサーバーでは、音声を文字起こしできません",
  AUDIO_TOO_LONG: `音声の長さの上限 (${MAX_AUDIO_SECONDS / 60}分) を超えています`,
  AUDIO_TOO_LARGE: `音声のサイズ上限 (${MAX_AUDIO_BYTES / 1024 / 1024}MB) を超えています`,
  TRANSCRIPTION_FAILED: "音声の文字起こしに失敗しました",
};

export function describeRejectedAttachments(
  rejected: readonly RejectedAttachment[],
  availability: AudioAvailability,
): string {
  const formats = [
    "画像 (PNG / JPEG / GIF / WebP)",
    "PDF (application/pdf)",
    "動画 (MP4 / MPEG / MOV / WebM、対応するモデルのみ)",
    ...(availability === "on" ? ["音声 (OGG / MP3 / WAV / FLAC / M4A / WebM / AAC)"] : []),
  ].join("、");
  const lines = rejected.map(
    ({ filename, reason, detail }) =>
      `- ${filename}: ${REJECTION_TEXT[reason]}${detail ? `。${detail}` : ""}`,
  );
  return `添付ファイルを処理できませんでした。\n対応形式: ${formats}\n\n${lines.join("\n")}`;
}

export function describeUnsupportedInput(model: string, input: "画像" | "動画"): string {
  return `現在のモデル \`${model}\` は${input}入力に対応していません。\n管理者は \`/model\` で${input}対応モデルに変更できます。変更できない場合は管理者に頼んでください。`;
}

export async function parseAttachments(
  attachments: { values(): Iterable<IAttachmentInput> },
  availability: AudioAvailability = "disabled",
): Promise<AttachmentParseResult> {
  const parts: ChatMessageContent[] = [];
  const audio: IAttachmentInput[] = [];
  const rejected: RejectedAttachment[] = [];
  let hasImage = false;
  let hasPdf = false;
  let hasVideo = false;
  let totalFileBytes = 0;

  for (const attachment of attachments.values()) {
    const contentType = attachment.contentType;
    const reason = metadataRejection(attachment, availability);
    if (reason || contentType === null) {
      rejected.push({ filename: attachment.name, reason: reason ?? "MISSING_MIME" });
      continue;
    }

    if (SUPPORTED_IMAGE_MIME.has(contentType)) {
      parts.push({ type: "image_url", image_url: { url: attachment.url } });
      hasImage = true;
      continue;
    }

    if (SUPPORTED_FILE_MIME.has(contentType)) {
      const limit = Math.min(MAX_PDF_BYTES, MAX_TOTAL_FILE_BYTES - totalFileBytes);
      if (attachment.size !== undefined && attachment.size > limit) {
        rejected.push({ filename: attachment.name, reason: "FILE_TOO_LARGE" });
        continue;
      }
      try {
        const buffer = await readPdf(attachment, limit);
        if (!buffer) {
          rejected.push({ filename: attachment.name, reason: "FILE_TOO_LARGE" });
          continue;
        }
        parts.push({
          type: "file",
          file: {
            filename: attachment.name,
            file_data: `data:application/pdf;base64,${buffer.toString("base64")}`,
          },
        });
        hasPdf = true;
        totalFileBytes += Math.max(attachment.size ?? 0, buffer.byteLength);
      } catch (err) {
        logger.error("Failed to fetch PDF attachment for base64 encoding", {
          filename: attachment.name,
          size: attachment.size,
          error: err instanceof Error ? err.message : String(err),
        });
        rejected.push({ filename: attachment.name, reason: "FETCH_FAILED" });
      }
      continue;
    }

    if (isSupportedVideo(contentType)) {
      const limit = Math.min(MAX_VIDEO_BYTES, MAX_TOTAL_FILE_BYTES - totalFileBytes);
      const video =
        (attachment.size ?? 0) > limit
          ? "too-large"
          : await downloadDiscordAttachment(
              { url: attachment.url, mimeType: contentType },
              "video",
              AbortSignal.timeout(FILE_FETCH_TIMEOUT_MS),
              false,
              limit,
            );
      if (video === "too-large") {
        rejected.push({ filename: attachment.name, reason: "FILE_TOO_LARGE" });
        continue;
      }
      if (!video) {
        logger.error("Failed to fetch video attachment", {
          filename: attachment.name,
          size: attachment.size,
        });
        rejected.push({ filename: attachment.name, reason: "FETCH_FAILED" });
        continue;
      }
      parts.push({ type: "video_url", video_url: { url: video.dataUrl } });
      hasVideo = true;
      totalFileBytes += Math.max(attachment.size ?? 0, video.byteLength);
      continue;
    }

    audio.push(attachment);
  }

  return { parts, hasImage, hasPdf, hasVideo, audio, rejected };
}
