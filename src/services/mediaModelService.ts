import type { IMediaCatalogClient, ImageModel, MediaModel } from "../llm/openrouter";
import { IMAGE_ASPECT_RATIOS } from "../llm/tools/registry";
import { logger } from "../utils/logger";

export const DEFAULT_TRANSCRIPTION_MODEL = "microsoft/mai-transcribe-2.5";

/** Takes only WAV, while Discord's voice messages are Ogg; the list does not state formats. */
const WAV_ONLY_TRANSCRIPTION_MODEL = "meta/muse-voice-transcribe-1.0";

const CACHE_TTL_MS = 60 * 60 * 1000;
/** Discord's limit on the value of an autocomplete choice and of a select option. */
const MAX_CHOICE_VALUE_CHARS = 100;

export interface ITranscriptionModels {
  /** Whether a recording may go only to providers that do not retain it. */
  readonly transcriptionZdr: boolean;
  /**
   * The model to transcribe with: `selected`, the default when `selected` is null or no longer
   * eligible, or null when the default is not eligible either.
   */
  resolveTranscriptionModel(selected: string | null): Promise<string | null>;
}

export interface IMediaModelService extends ITranscriptionModels {
  /** The deployment's image model; undefined while the deployment has image generation off. */
  readonly defaultImageModel?: string;
  /** What is held now, however old; starts a refresh without waiting for it when that is due. */
  getAutocompleteImageModels(): readonly MediaModel[];
  /** Always reads the list again; throws when that fails. Null when the model is not in it. */
  getFreshImageModel(modelId: string): Promise<MediaModel | null>;
  /** One line on what an image costs; undefined when the prices could not be read. */
  describeImagePrice(modelId: string): Promise<string | undefined>;
  /** The models to choose from; null when the list has never been read. */
  getTranscriptionModels(): Promise<readonly MediaModel[] | null>;
  /** Always reads the list again; throws when that fails. Null when the model is not in it. */
  getFreshTranscriptionModel(modelId: string): Promise<MediaModel | null>;
}

class CachedModels {
  private cache: { models: readonly MediaModel[]; expiresAt: number } | null = null;
  private refresh: Promise<readonly MediaModel[]> | null = null;

  constructor(
    private readonly load: () => Promise<MediaModel[]>,
    private readonly now: () => number,
  ) {}

  peek(): readonly MediaModel[] {
    void this.get();
    return this.cache?.models ?? [];
  }

  /** Falls back to what was read before, and to null when nothing was. */
  async get(): Promise<readonly MediaModel[] | null> {
    if (!this.cache || this.cache.expiresAt <= this.now()) {
      try {
        await this.fetch();
      } catch (error) {
        logger.warn("Failed to refresh the list of image or transcription models", { error });
      }
    }
    return this.cache?.models ?? null;
  }

  async findFresh(modelId: string): Promise<MediaModel | null> {
    return (await this.fetch()).find((model) => model.id === modelId) ?? null;
  }

  private fetch(): Promise<readonly MediaModel[]> {
    this.refresh ??= this.load()
      .then((loaded) => {
        const models = loaded.filter((model) => model.id.length <= MAX_CHOICE_VALUE_CHARS);
        this.cache = { models, expiresAt: this.now() + CACHE_TTL_MS };
        return models;
      })
      .finally(() => {
        this.refresh = null;
      });
    return this.refresh;
  }
}

/** An empty list is a broken answer: taken at its word, it would withdraw every model for an hour. */
function assertListed<T>(entries: T[], name: string): T[] {
  if (entries.length === 0) throw new Error(`The list of ${name} is empty`);
  return entries;
}

function canGenerateFromText(model: ImageModel): boolean {
  return (
    model.inputModalities.includes("text") &&
    model.minReferences < 1 &&
    // An unsupported ratio is replaced with another one, which gives a picture of the wrong shape.
    IMAGE_ASPECT_RATIOS.every((ratio) => model.aspectRatios.includes(ratio)) &&
    (model.outputFormats.length === 0 || model.outputFormats.some((format) => format !== "svg"))
  );
}

function formatDollars(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 6 });
}

export class MediaModelService implements IMediaModelService {
  private readonly imageModels: CachedModels;
  private readonly transcriptionModels: CachedModels;

  constructor(
    private readonly client: IMediaCatalogClient,
    readonly transcriptionZdr: boolean,
    readonly defaultImageModel?: string,
    now: () => number = Date.now,
  ) {
    this.imageModels = new CachedModels(
      async () =>
        assertListed(await client.listImageModels(), "image models").filter(canGenerateFromText),
      now,
    );
    this.transcriptionModels = new CachedModels(() => this.loadTranscriptionModels(), now);
  }

  getAutocompleteImageModels(): readonly MediaModel[] {
    return this.imageModels.peek();
  }

  getFreshImageModel(modelId: string): Promise<MediaModel | null> {
    return this.imageModels.findFresh(modelId);
  }

  async describeImagePrice(modelId: string): Promise<string | undefined> {
    try {
      const prices = (await this.client.listImagePrices(modelId)).filter(
        ({ billable }) => billable === "output_image",
      );
      if (prices.length === 0) return undefined;
      if (prices.some(({ unit }) => unit !== "image"))
        return "1 枚の費用は、画像の大きさや内容で変わります。";
      const costs = prices.map(({ costUsd }) => costUsd);
      const [low, high] = [Math.min(...costs), Math.max(...costs)].map(formatDollars);
      return low === high
        ? `OpenRouter の料金表では 1 枚 ${low} ドルです。`
        : `OpenRouter の料金表では 1 枚 ${low}〜${high} ドルです（大きさや使い方で変わります）。`;
    } catch (error) {
      logger.warn("Failed to read the price of an image model", { error, model: modelId });
      return undefined;
    }
  }

  getTranscriptionModels(): Promise<readonly MediaModel[] | null> {
    return this.transcriptionModels.get();
  }

  getFreshTranscriptionModel(modelId: string): Promise<MediaModel | null> {
    return this.transcriptionModels.findFresh(modelId);
  }

  async resolveTranscriptionModel(selected: string | null): Promise<string | null> {
    if (!this.transcriptionZdr) return selected ?? DEFAULT_TRANSCRIPTION_MODEL;
    const models = await this.transcriptionModels.get();
    // Unconfirmed, but the request still asks for `zdr`: requiring the list would fail the audio of
    // every guild whenever it cannot be read.
    if (!models) return DEFAULT_TRANSCRIPTION_MODEL;
    const eligible = (id: string): boolean => models.some((model) => model.id === id);
    if (selected !== null && eligible(selected)) return selected;
    return eligible(DEFAULT_TRANSCRIPTION_MODEL) ? DEFAULT_TRANSCRIPTION_MODEL : null;
  }

  private async loadTranscriptionModels(): Promise<MediaModel[]> {
    const [listed, endpoints] = await Promise.all([
      this.client.listTranscriptionModels(),
      this.transcriptionZdr ? this.client.listZdrEndpoints() : undefined,
    ]);
    const models = assertListed(listed, "transcription models").filter(
      ({ id }) => id !== WAV_ONLY_TRANSCRIPTION_MODEL,
    );
    if (!endpoints) return models;
    assertListed(endpoints, "zero data retention endpoints");
    const retained = new Map<string, boolean>();
    for (const { modelId, safetyRetention } of endpoints)
      retained.set(modelId, safetyRetention || retained.get(modelId) === true);
    return models.filter(({ id }) => retained.get(id) === false);
  }
}
