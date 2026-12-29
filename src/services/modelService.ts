import type { ILLMClient } from "../llm/openrouter";
import type { OpenRouterModel } from "../types";
import { logger } from "../utils/logger";

export interface ModelDetails {
  id: string;
  name: string;
  contextLength: number;
  pricing: {
    prompt: string;
    completion: string;
    input_cache_write?: string;
  };
  isFree: boolean;
  inputModalities: string[];
  outputModalities: string[];
  supportedParameters: string[];
  defaultParameters?: OpenRouterModel["defaultParameters"];
  supportsTools: boolean;
  /** `top_provider.max_completion_tokens`; null when OpenRouter does not state one. */
  maxCompletionTokens?: number | null;
}

export type Modality = "image" | "file" | "video";

export interface IModelService {
  getAutocompleteModels(freeOnly: boolean): readonly OpenRouterModel[];
  getFreshModelDetails(modelId: string): Promise<ModelDetails | null>;
  /** What the cache holds, however old, without a request; null when it lacks the model. */
  getCachedModelDetails(modelId: string): ModelDetails | null;
  /** Starts a refresh without waiting for it when the cache is empty or expired. */
  refreshStaleCache(): void;
  getAllModels(options?: { noCache?: boolean }): Promise<OpenRouterModel[]>;
  getFreeModels(options?: { noCache?: boolean }): Promise<OpenRouterModel[]>;
  isFreeModel(modelId: string): Promise<boolean>;
  isFreeModelWithFreshData(modelId: string): Promise<boolean | null>;
  getModelName(modelId: string): Promise<string | null>;
  getModelDetails(modelId: string): Promise<ModelDetails | null>;
  isMultimodalCapable(modelId: string, kind: Modality): Promise<boolean | null>;
  refreshCache(): Promise<void>;
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
/**
 * The lookups one message makes share a failed fetch for this long instead of each waiting out
 * the request timeout. Not longer, so that a later message asks again.
 */
const RETRY_AFTER_FAILURE_MS = 10 * 1000;

function isFree(model: OpenRouterModel): boolean {
  return model.pricing.prompt === "0" && model.pricing.completion === "0";
}

export class ModelService implements IModelService {
  private modelsCache: CacheEntry<OpenRouterModel[]> | null = null;
  private refresh: Promise<OpenRouterModel[]> | null = null;
  private refreshVersion = 0;
  private cachedVersion = 0;
  /** `error` is what the fetch threw; absent when it answered with no models. */
  private failure: { at: number; error?: unknown } | null = null;

  constructor(
    private readonly llmClient: ILLMClient,
    private readonly now: () => number = Date.now,
  ) {}

  getAutocompleteModels(freeOnly: boolean): readonly OpenRouterModel[] {
    const models = this.modelsCache?.data ?? [];
    this.refreshStaleCache();
    return freeOnly ? models.filter(isFree) : models;
  }

  refreshStaleCache(): void {
    if ((this.modelsCache && this.modelsCache.expiresAt > this.now()) || this.refresh) return;
    void this.getAllModels().catch((error: unknown) => {
      logger.warn("Failed to refresh the model cache", { error });
    });
  }

  getCachedModelDetails(modelId: string): ModelDetails | null {
    return this.findModelDetails(this.modelsCache?.data ?? [], modelId);
  }

  async getFreshModelDetails(modelId: string): Promise<ModelDetails | null> {
    const models = await this.fetchModels(true);
    return this.findModelDetails(models, modelId);
  }

  async getAllModels(options?: { noCache?: boolean }): Promise<OpenRouterModel[]> {
    if (!options?.noCache) {
      if (this.modelsCache && this.modelsCache.expiresAt > this.now()) return this.modelsCache.data;
      if (this.failure && this.now() - this.failure.at < RETRY_AFTER_FAILURE_MS) {
        if (this.failure.error !== undefined) throw this.failure.error;
        return this.modelsCache?.data ?? [];
      }
    }
    this.refresh ??= this.fetchModels(false).finally(() => {
      this.refresh = null;
    });
    return this.refresh;
  }

  private async fetchModels(strict: boolean): Promise<OpenRouterModel[]> {
    const version = ++this.refreshVersion;
    let models: OpenRouterModel[];
    try {
      models = await (strict
        ? this.llmClient.listModelsWithPricing({ throwOnFailure: true })
        : this.llmClient.listModelsWithPricing());
    } catch (error) {
      if (!strict) {
        logger.warn("Failed to fetch the models list", { error });
        this.failure = { at: this.now(), error };
      }
      throw error;
    }
    if (models.length === 0) {
      if (strict) throw new Error("Models API returned an empty list");
      this.failure = { at: this.now() };
      return this.modelsCache?.data ?? [];
    }
    this.failure = null;
    if (version > this.cachedVersion) {
      this.cachedVersion = version;
      this.modelsCache = { data: models, expiresAt: this.now() + CACHE_TTL_MS };
    }
    return models;
  }

  async getFreeModels(options?: { noCache?: boolean }): Promise<OpenRouterModel[]> {
    const models = await this.getAllModels(options);
    return models.filter(isFree);
  }

  async isFreeModel(modelId: string): Promise<boolean> {
    const freeModels = await this.getFreeModels();
    return freeModels.some((m) => m.id === modelId);
  }

  async isFreeModelWithFreshData(modelId: string): Promise<boolean | null> {
    await this.getAllModels();
    if (!this.modelsCache || this.modelsCache.expiresAt <= this.now()) return null;
    const model = this.modelsCache.data.find((entry) => entry.id === modelId);
    return model ? isFree(model) : null;
  }

  /** Null also when the list cannot be fetched, so that a reply goes on under the id. */
  async getModelName(modelId: string): Promise<string | null> {
    const details = await this.getModelDetails(modelId).catch(() => null);
    return details?.name ?? null;
  }

  async getModelDetails(modelId: string): Promise<ModelDetails | null> {
    return this.findModelDetails(await this.getAllModels(), modelId);
  }

  private findModelDetails(models: OpenRouterModel[], modelId: string): ModelDetails | null {
    const model = models.find((m) => m.id === modelId);

    if (!model) {
      return null;
    }

    return {
      id: model.id,
      name: model.name,
      contextLength: model.contextLength,
      pricing: {
        prompt: model.pricing.prompt,
        completion: model.pricing.completion,
        ...(model.pricing.input_cache_write !== undefined && {
          input_cache_write: model.pricing.input_cache_write,
        }),
      },
      isFree: isFree(model),
      inputModalities: model.inputModalities,
      outputModalities: model.outputModalities,
      supportedParameters: model.supportedParameters ?? [],
      ...(model.defaultParameters && { defaultParameters: model.defaultParameters }),
      supportsTools: (model.supportedParameters ?? []).includes("tools"),
      ...(model.maxCompletionTokens != null && { maxCompletionTokens: model.maxCompletionTokens }),
    };
  }

  async isMultimodalCapable(modelId: string, kind: Modality): Promise<boolean | null> {
    const details = await this.getModelDetails(modelId).catch(() => null);
    if (!details) {
      return null;
    }
    if (details.inputModalities.length === 0) {
      return null;
    }
    return details.inputModalities.includes(kind);
  }

  async refreshCache(): Promise<void> {
    await this.getAllModels({ noCache: true });
  }
}
