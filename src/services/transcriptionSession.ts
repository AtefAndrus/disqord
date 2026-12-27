import { AppError } from "../errors";
import type { ITranscriptionClient, TranscriptionRequest } from "../llm/openrouter";
import { formatTranscript } from "../utils/discordMessageNormalizer";
import { errorName } from "../utils/errorName";
import { logger } from "../utils/logger";
import {
  type AttachmentRejectReason,
  audioFormat,
  downloadDiscordAttachment,
  type IAttachmentInput,
  type RejectedAttachment,
} from "./attachmentParser";
import type { ITranscriptionModels } from "./mediaModelService";

const DOWNLOAD_TIMEOUT_MS = 30_000;
/** OpenRouter's own upstream timeout is 60 seconds; past it no transcript can arrive. */
const REQUEST_TIMEOUT_MS = 65_000;

/**
 * How OpenRouter refuses a model that is gone, does not take the format, or has no provider the
 * paying key allows. 403 and 503 have other causes too, but telling them apart would save only one
 * refused request, and none of the four is billed.
 */
const MODEL_REFUSED_STATUSES: readonly (number | undefined)[] = [400, 403, 404, 503];

/** The paying key is invalid or out of credit, which its owner can fix once told. */
const KEY_REFUSED_STATUSES: readonly (number | undefined)[] = [401, 402];

export type TranscriptionResult =
  | { text: string }
  | { error: AttachmentRejectReason; detail?: string };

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
  /** Set once the chosen model is refused, so that the response's other recordings are not too. */
  private chosenRefused = false;

  constructor(
    private readonly client: ITranscriptionClient,
    private readonly requestId: string,
    /** The guild's choice; null for the default. */
    private readonly selected: string | null,
    private readonly models: ITranscriptionModels,
    private readonly shouldSkip: (messageId: string) => boolean = () => false,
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
    const result = this.queue.then(async (): Promise<TranscriptionResult> => {
      const sent = await this.run(messageId, audio, signal);
      if (sent) return sent;
      // A surviving recording may still be needed when the batch is rebuilt.
      this.results.delete(key);
      return { error: "TRANSCRIPTION_FAILED" };
    });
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
        return {
          texts: [],
          rejected: [
            {
              filename: audio.name,
              reason: result.error,
              ...(result.detail && { detail: result.detail }),
            },
          ],
        };
      texts.push(formatTranscript(audio, result.text));
    }
    return { texts, rejected: [] };
  }

  private async run(
    messageId: string,
    audio: IAttachmentInput,
    signal?: AbortSignal,
  ): Promise<TranscriptionResult | undefined> {
    if (this.shouldSkip(messageId)) return;
    const within = (ms: number): AbortSignal =>
      AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
    const format = audioFormat(audio.contentType);
    if (!format) return { error: "UNSUPPORTED_MIME" };
    // For each recording, because the lists can withdraw a model before the response ends.
    const model = await this.models.resolveTranscriptionModel(
      this.chosenRefused ? null : this.selected,
    );
    if (model === null) {
      logger.warn("No transcription model meets the retention requirement", {
        messageId: this.requestId,
      });
      return { error: "TRANSCRIPTION_FAILED" };
    }
    if (this.shouldSkip(messageId)) return;
    const downloaded = await downloadDiscordAttachment(
      { url: audio.url, mimeType: audio.contentType },
      "audio",
      within(DOWNLOAD_TIMEOUT_MS),
    );
    if (downloaded === "too-large") return { error: "AUDIO_TOO_LARGE" };
    if (!downloaded) return { error: "FETCH_FAILED" };
    const request = {
      audio: downloaded.dataUrl.slice(downloaded.dataUrl.indexOf(",") + 1),
      format,
      zdr: this.models.transcriptionZdr,
    };
    if (this.shouldSkip(messageId)) return;
    const result = await this.send({ ...request, model }, audio, within(REQUEST_TIMEOUT_MS));
    if (result !== "model-refused") return result;
    this.chosenRefused = true;
    const fallback = await this.models.resolveTranscriptionModel(null);
    if (fallback === null || fallback === model || signal?.aborted)
      return { error: "TRANSCRIPTION_FAILED" };
    if (this.shouldSkip(messageId)) return;
    const retried = await this.send(
      { ...request, model: fallback },
      audio,
      within(REQUEST_TIMEOUT_MS),
    );
    return retried === "model-refused" ? { error: "TRANSCRIPTION_FAILED" } : retried;
  }

  private async send(
    request: TranscriptionRequest,
    audio: IAttachmentInput,
    signal: AbortSignal,
  ): Promise<TranscriptionResult | "model-refused"> {
    try {
      const { text, seconds, cost } = await this.client.transcribe(request, signal);
      this.addUsage(seconds ?? audio.duration ?? undefined, cost);
      return { text };
    } catch (error) {
      // An AppError is OpenRouter refusing the request, which counts as not billed. Anything else (a
      // timeout, a lost connection, an unreadable body) leaves open whether it was.
      if (!(error instanceof AppError)) this.addUsage(undefined, undefined);
      logger.warn("Transcription failed", {
        messageId: this.requestId,
        attachmentId: audio.id,
        model: request.model,
        // Never the message: a parse error or a provider's refusal can quote what was said.
        error: errorName(error),
        ...(error instanceof AppError && { status: error.statusCode }),
      });
      if (!(error instanceof AppError)) return { error: "TRANSCRIPTION_FAILED" };
      if (MODEL_REFUSED_STATUSES.includes(error.statusCode)) return "model-refused";
      return {
        error: "TRANSCRIPTION_FAILED",
        ...(KEY_REFUSED_STATUSES.includes(error.statusCode) && { detail: error.userMessage }),
      };
    }
  }

  private addUsage(seconds: number | undefined, cost: number | undefined): void {
    this.billed = true;
    this.seconds =
      this.seconds === undefined || seconds === undefined ? undefined : this.seconds + seconds;
    this.cost = this.cost === undefined || cost === undefined ? undefined : this.cost + cost;
  }
}
