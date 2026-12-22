import { AppError, TimeoutError } from "../errors";
import type { IImageClient } from "../llm/openrouter";
import type { ImageAspectRatio, ImageToolContext } from "../llm/tools/registry";
import type { ResponseArtifact } from "../types";
import { GENERATED_IMAGE_PREFIX, MAX_MEDIA_DESCRIPTION_CHARS } from "../utils/generatedImage";
import { logger } from "../utils/logger";
import { ellipsizeUtf16 } from "../utils/message";

export const MAX_IMAGES_PER_RESPONSE = 4;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;

type FailureReason = "limit_reached" | "generation_failed" | "invalid_image";

function failure(reason: FailureReason): string {
  return JSON.stringify({ ok: false, reason });
}

/**
 * The extension comes from the leading bytes and not from the response's
 * `media_type`, which may be absent: Discord shows a file whose name does not
 * match its content as a broken image. SVG has no such bytes and is refused.
 */
export function imageExtension(bytes: Uint8Array): "png" | "jpg" | "webp" | "gif" | undefined {
  const ascii = (start: number, end: number): string =>
    String.fromCharCode(...bytes.subarray(start, end));
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (ascii(0, 3) === "\xff\xd8\xff") return "jpg";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "gif";
  return undefined;
}

function decodeImage(
  base64: string | undefined,
): { bytes: Uint8Array; extension: string } | undefined {
  if (!base64 || base64.length > MAX_IMAGE_BASE64_CHARS) return undefined;
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > MAX_IMAGE_BYTES) return undefined;
  const extension = imageExtension(bytes);
  return extension && { bytes, extension };
}

/** The images, failures, and cost of one response, held here because the tool loop's result carries none of them. */
export class ImageGenerationSession implements ImageToolContext {
  readonly artifacts: ResponseArtifact[] = [];
  private reserved = 0;
  /** Images whose request has not settled. A timed-out one stays here while the reply finishes. */
  private pending = 0;
  private failures = 0;
  private totalCost: number | undefined;
  private unknownCost = false;

  constructor(
    private readonly client: IImageClient,
    private readonly model: string,
    private readonly requestId: string,
  ) {}

  /** What the images are known to have cost; undefined when no response reported a cost. */
  get cost(): number | undefined {
    return this.totalCost;
  }

  /** False when an image may have been billed without its cost being reported. */
  get costComplete(): boolean {
    return !this.unknownCost && this.pending === 0;
  }

  get warnings(): string[] {
    const missing = this.failures + this.pending;
    return missing > 0 ? [`画像を ${missing} 枚生成できませんでした`] : [];
  }

  hasImages(): boolean {
    return this.artifacts.length > 0;
  }

  async generate(
    prompt: string,
    aspectRatio: ImageAspectRatio | undefined,
    signal: AbortSignal,
  ): Promise<string> {
    if (this.reserved >= MAX_IMAGES_PER_RESPONSE) return failure("limit_reached");
    // Taken before the request and never given back, so that retries after a failure stay within
    // the same number of billed images.
    this.reserved += 1;
    const index = this.reserved;

    let base64: string | undefined;
    this.pending += 1;
    try {
      const result = await this.client.generateImage(
        { model: this.model, prompt, ...(aspectRatio && { aspect_ratio: aspectRatio }) },
        signal,
      );
      if (result.cost === undefined) this.unknownCost = true;
      else this.totalCost = (this.totalCost ?? 0) + result.cost;
      base64 = result.base64;
    } catch (error) {
      // A 4xx is OpenRouter refusing the request, which is not billed. Anything else (a timeout,
      // a gateway error, a lost connection, an unreadable body) leaves open whether the image
      // was made.
      const refused =
        error instanceof AppError &&
        (error.statusCode ?? 500) < 500 &&
        !(error instanceof TimeoutError);
      if (!refused) this.unknownCost = true;
      this.failures += 1;
      logger.warn("Image generation failed", {
        messageId: this.requestId,
        model: this.model,
        // Without the message for an AppError: a provider's refusal can quote the prompt.
        error: error instanceof AppError ? { name: error.name, status: error.statusCode } : error,
      });
      return failure("generation_failed");
    } finally {
      this.pending -= 1;
    }

    const image = decodeImage(base64);
    // After a timeout the model has been told that the outcome is unknown.
    if (!image || signal.aborted) {
      this.failures += 1;
      logger.warn("Generated image was not usable", {
        messageId: this.requestId,
        model: this.model,
        base64Chars: base64?.length ?? 0,
        aborted: signal.aborted,
      });
      return failure("invalid_image");
    }
    this.artifacts.push({
      kind: "image",
      bytes: image.bytes,
      filename: `${GENERATED_IMAGE_PREFIX}${this.requestId}_${index}.${image.extension}`,
      description: ellipsizeUtf16(prompt.trim(), MAX_MEDIA_DESCRIPTION_CHARS),
      model: this.model,
    });
    return JSON.stringify({
      ok: true,
      note: "The image is attached to your reply. Do not write its URL or file name.",
    });
  }
}
