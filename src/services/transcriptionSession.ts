import { AppError } from "../errors";
import type { ITranscriptionClient } from "../llm/openrouter";
import { formatTranscript } from "../utils/discordMessageNormalizer";
import { logger } from "../utils/logger";
import {
  type AttachmentRejectReason,
  audioFormat,
  downloadDiscordAttachment,
  type IAttachmentInput,
  type RejectedAttachment,
} from "./attachmentParser";

export const TRANSCRIPTION_MODEL = "microsoft/mai-transcribe-2.5";
const DOWNLOAD_TIMEOUT_MS = 30_000;
/** OpenRouter's own upstream timeout is 60 seconds; past it no transcript can arrive. */
const REQUEST_TIMEOUT_MS = 65_000;

export type TranscriptionResult = { text: string } | { error: AttachmentRejectReason };

/** A missing field means the total is not known. */
interface TranscriptionUsage {
  seconds?: number;
  cost?: number;
}

/**
 * The transcripts and their cost for one response. Nothing here outlives the
 * response: message content is never stored, and a transcript is content.
 */
export class TranscriptionSession {
  private readonly results = new Map<string, Promise<TranscriptionResult>>();
  // One at a time: OpenRouter answers some of many simultaneous requests with 402 even when the
  // account has credit.
  private queue: Promise<unknown> = Promise.resolve();
  private billed = false;
  private seconds: number | undefined = 0;
  private cost: number | undefined = 0;

  constructor(
    private readonly client: ITranscriptionClient,
    private readonly requestId: string,
  ) {}

  /** Undefined when nothing was, or may have been, billed. */
  get usage(): TranscriptionUsage | undefined {
    if (!this.billed) return undefined;
    return {
      ...(this.seconds !== undefined && { seconds: this.seconds }),
      ...(this.cost !== undefined && { cost: this.cost }),
    };
  }

  /** Transcribes an attachment once; asking again for the same one returns the first result. */
  transcribe(
    messageId: string,
    audio: IAttachmentInput,
    signal?: AbortSignal,
  ): Promise<TranscriptionResult> {
    const key = `${messageId}:${audio.id}`;
    const existing = this.results.get(key);
    if (existing) return existing;
    const result = this.queue.then(() => this.run(audio, signal));
    this.queue = result;
    this.results.set(key, result);
    return result;
  }

  /** Stops at the first failure, because the message is then not answered and the rest would be billed for nothing. */
  async transcribeAll(
    messageId: string,
    attachments: readonly IAttachmentInput[],
    signal?: AbortSignal,
  ): Promise<{ texts: string[]; rejected: RejectedAttachment[] }> {
    const texts: string[] = [];
    for (const audio of attachments) {
      const result = await this.transcribe(messageId, audio, signal);
      if ("error" in result)
        return { texts: [], rejected: [{ filename: audio.name, reason: result.error }] };
      texts.push(formatTranscript(audio, result.text));
    }
    return { texts, rejected: [] };
  }

  private async run(audio: IAttachmentInput, signal?: AbortSignal): Promise<TranscriptionResult> {
    const within = (ms: number): AbortSignal =>
      AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
    const format = audioFormat(audio.contentType);
    if (!format) return { error: "UNSUPPORTED_MIME" };
    const downloaded = await downloadDiscordAttachment(
      { url: audio.url, mimeType: audio.contentType },
      "audio",
      within(DOWNLOAD_TIMEOUT_MS),
    );
    if (downloaded === "too-large") return { error: "AUDIO_TOO_LARGE" };
    if (!downloaded) return { error: "FETCH_FAILED" };
    try {
      const { text, seconds, cost } = await this.client.transcribe(
        {
          model: TRANSCRIPTION_MODEL,
          audio: downloaded.dataUrl.slice(downloaded.dataUrl.indexOf(",") + 1),
          format,
        },
        within(REQUEST_TIMEOUT_MS),
      );
      this.addUsage(seconds ?? audio.duration ?? undefined, cost);
      return { text };
    } catch (error) {
      // An AppError is OpenRouter refusing the request, which counts as not billed. Anything else (a
      // timeout, a lost connection, an unreadable body) leaves open whether it was.
      if (!(error instanceof AppError)) this.addUsage(undefined, undefined);
      logger.warn("Transcription failed", {
        messageId: this.requestId,
        attachmentId: audio.id,
        model: TRANSCRIPTION_MODEL,
        // Never the message: a parse error or a provider's refusal can quote what was said.
        error: error instanceof Error ? error.name : typeof error,
        ...(error instanceof AppError && { status: error.statusCode }),
      });
      return { error: "TRANSCRIPTION_FAILED" };
    }
  }

  private addUsage(seconds: number | undefined, cost: number | undefined): void {
    this.billed = true;
    this.seconds =
      this.seconds === undefined || seconds === undefined ? undefined : this.seconds + seconds;
    this.cost = this.cost === undefined || cost === undefined ? undefined : this.cost + cost;
  }
}
