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
  isModelAvailable(modelId: string): Promise<boolean>;
  isFreeModel(modelId: string): Promise<boolean>;
  isFreeModelWithFreshData(modelId: string): Promise<boolean | null>;
  getModelName(modelId: string): Promise<string | null>;
  getModelDetails(modelId: string): Promise<ModelDetails | null>;
  supportsTools(modelId: string): Promise<boolean>;
  isMultimodalCapable(modelId: string, kind: Modality): Promise<boolean | null>;
  refreshCache(): Promise<void>;
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function isFree(model: OpenRouterModel): boolean {
  return model.pricing.prompt === "0" && model.pricing.completion === "0";
}

export class ModelService implements IModelService {
  private modelsCache: CacheEntry<OpenRouterModel[]> | null = null;
  private refresh: Promise<OpenRouterModel[]> | null = null;
  private refreshVersion = 0;
  private cachedVersion = 0;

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
    if (!options?.noCache && this.modelsCache && this.modelsCache.expiresAt > this.now()) {
      return this.modelsCache.data;
    }
    this.refresh ??= this.fetchModels(false).finally(() => {
      this.refresh = null;
    });
    return this.refresh;
  }

  private async fetchModels(strict: boolean): Promise<OpenRouterModel[]> {
    const version = ++this.refreshVersion;
    const models = await (strict
      ? this.llmClient.listModelsWithPricing({ throwOnFailure: true })
      : this.llmClient.listModelsWithPricing());
    if (models.length === 0) {
      if (strict) throw new Error("Models API returned an empty list");
      return this.modelsCache?.data ?? [];
    }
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

  async isModelAvailable(modelId: string): Promise<boolean> {
    const models = await this.getAllModels();
    return models.some((m) => m.id === modelId);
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

  async getModelName(modelId: string): Promise<string | null> {
    const models = await this.getAllModels();
    const model = models.find((m) => m.id === modelId);
    return model?.name ?? null;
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

  async supportsTools(modelId: string): Promise<boolean> {
    const details = await this.getModelDetails(modelId);
    return details?.supportsTools ?? false;
  }

  async isMultimodalCapable(modelId: string, kind: Modality): Promise<boolean | null> {
    const details = await this.getModelDetails(modelId);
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
