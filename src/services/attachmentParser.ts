import type { ChatMessageContent, ChatPlugin } from "../types";
import { isDiscordMediaUrl, type NormalizedAttachment } from "../utils/discordMessageNormalizer";
import { logger } from "../utils/logger";

export type AttachmentRejectReason =
  | "UNSUPPORTED_MIME"
  | "MISSING_MIME"
  | "FETCH_FAILED"
  | "FILE_TOO_LARGE";

export interface AttachmentParseResult {
  parts: ChatMessageContent[];
  hasImage: boolean;
  hasPdf: boolean;
  rejected: Array<{ filename: string; reason: AttachmentRejectReason }>;
}

export interface IAttachmentInput {
  name: string;
  url: string;
  contentType: string | null;
  size?: number;
}

export const SUPPORTED_IMAGE_MIME: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export const SUPPORTED_FILE_MIME: ReadonlySet<string> = new Set(["application/pdf"]);

export const PDF_PARSER_PLUGIN: ChatPlugin = {
  id: "file-parser",
  pdf: { engine: "cloudflare-ai" },
};

// PDF 1 ファイルあたりの上限。Discord の通常添付は最大 25MB だが、
// 安全側に 20MB で頭打ちにし、メモリ/payload を抑える。
export const MAX_PDF_BYTES = 20 * 1024 * 1024;

// 1 メッセージあたりの PDF 合計サイズ上限。Discord は 1 メッセージに最大 10 attachments を
// 許可するため、最悪 10 × MAX_PDF_BYTES = 200MB を base64 化 (約 267MB) で抱える DoS リスクがある。
// PDF 用途は通常 1〜2 個で十分なので 40MB に制限する。超過した PDF は FILE_TOO_LARGE で reject。
export const MAX_TOTAL_PDF_BYTES = 40 * 1024 * 1024;

// fetch のタイムアウト。Discord CDN がハングしてもユーザを長く待たせない。
const PDF_FETCH_TIMEOUT_MS = 30_000;
const EXPRESSION_FETCH_TIMEOUT_MS = 5_000;
export const MAX_DISCORD_IMAGE_BYTES = 8 * 1024 * 1024;

export async function downloadDiscordAttachment(
  attachment: { url: string; mimeType?: string | null },
  kind: "image" | "pdf",
  signal: AbortSignal,
  allowMediaProxy = false,
): Promise<{ dataUrl: string } | "too-large" | null> {
  let url = URL.parse(attachment.url);
  const maxBytes = kind === "image" ? MAX_DISCORD_IMAGE_BYTES : MAX_PDF_BYTES;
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
      const expected = attachment.mimeType?.toLowerCase() ?? mime;
      const accepted = kind === "image" ? SUPPORTED_IMAGE_MIME : SUPPORTED_FILE_MIME;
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
      return { dataUrl: `data:${expected};base64,${Buffer.from(bytes).toString("base64")}` };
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
    signal: AbortSignal.timeout(PDF_FETCH_TIMEOUT_MS),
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

export async function parseAttachments(attachments: {
  values(): Iterable<IAttachmentInput>;
}): Promise<AttachmentParseResult> {
  const parts: ChatMessageContent[] = [];
  const rejected: AttachmentParseResult["rejected"] = [];
  let hasImage = false;
  let hasPdf = false;
  let totalPdfBytes = 0;

  for (const attachment of attachments.values()) {
    const contentType = attachment.contentType;

    if (contentType === null) {
      rejected.push({ filename: attachment.name, reason: "MISSING_MIME" });
      continue;
    }

    if (SUPPORTED_IMAGE_MIME.has(contentType)) {
      parts.push({ type: "image_url", image_url: { url: attachment.url } });
      hasImage = true;
      continue;
    }

    if (SUPPORTED_FILE_MIME.has(contentType)) {
      const limit = Math.min(MAX_PDF_BYTES, MAX_TOTAL_PDF_BYTES - totalPdfBytes);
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
        totalPdfBytes += Math.max(attachment.size ?? 0, buffer.byteLength);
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

    rejected.push({ filename: attachment.name, reason: "UNSUPPORTED_MIME" });
  }

  return { parts, hasImage, hasPdf, rejected };
}
