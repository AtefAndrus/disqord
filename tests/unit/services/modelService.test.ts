import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { ILLMClient } from "../../../src/llm/openrouter";
import { ModelService } from "../../../src/services/modelService";
import type { OpenRouterModel } from "../../../src/types";

describe("ModelService", () => {
  const mockModels: OpenRouterModel[] = [
    {
      id: "free-model-1",
      name: "Free Model 1",
      created: 1640000000,
      contextLength: 4096,
      pricing: { prompt: "0", completion: "0" },
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
    },
    {
      id: "free-model-2",
      name: "Free Model 2",
      created: 1650000000,
      contextLength: 8192,
      pricing: { prompt: "0", completion: "0" },
      inputModalities: ["text"],
      outputModalities: ["text"],
    },
    {
      id: "paid-model-1",
      name: "Paid Model 1",
      created: 1660000000,
      contextLength: 16384,
      pricing: { prompt: "0.001", completion: "0.002" },
      inputModalities: ["text", "image", "file"],
      outputModalities: ["text"],
      supportedParameters: ["tools", "temperature"],
      defaultParameters: { temperature: 0.5, top_p: null },
    },
    {
      id: "paid-model-2",
      name: "Paid Model 2",
      created: 1670000000,
      contextLength: 32768,
      pricing: { prompt: "0.01", completion: "0.02", input_cache_write: "0.0125" },
      inputModalities: ["text"],
      outputModalities: ["text"],
    },
  ];

  let mockLLMClient: ILLMClient;
  let modelService: ModelService;
  let now: number;

  beforeEach(() => {
    mockLLMClient = {
      chat: mock(() =>
        Promise.resolve({ choices: [{ message: { role: "assistant" as const, content: "" } }] }),
      ),
      chatStream: mock(async function* () {
        yield { content: "Mock ", done: false as const };
        yield { content: "response", done: false as const };
        yield {
          done: true as const,
          fullText: "Mock response",
          usage: undefined,
          model: undefined,
          provider: undefined,
        };
      }),
      listModelsWithPricing: mock(() => Promise.resolve(mockModels)),
    };
    now = 1_000_000;
    modelService = new ModelService(mockLLMClient, () => now);
  });

  test("autocomplete responds immediately with empty or stale results while refreshing once", async () => {
    const initial = Promise.withResolvers<OpenRouterModel[]>();
    mockLLMClient.listModelsWithPricing = mock(() => initial.promise);
    expect(modelService.getAutocompleteModels(false)).toEqual([]);
    expect(modelService.getAutocompleteModels(false)).toEqual([]);
    expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(1);
    initial.resolve(mockModels);
    await modelService.getAllModels();
    now += 3_600_000;
    const refresh = Promise.withResolvers<OpenRouterModel[]>();
    mockLLMClient.listModelsWithPricing = mock(() => refresh.promise);
    expect(modelService.getAutocompleteModels(true)).toEqual(mockModels.slice(0, 2));
    expect(modelService.getAutocompleteModels(false)).toEqual(mockModels);
    expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(1);
    refresh.resolve([mockModels[1]]);
    await modelService.getAllModels();
    expect(modelService.getAutocompleteModels(false)).toEqual([mockModels[1]]);
  });

  test("cached details never start a request, and stay readable after they expire", async () => {
    expect(modelService.getCachedModelDetails("free-model-1")).toBeNull();
    expect(mockLLMClient.listModelsWithPricing).not.toHaveBeenCalled();
    await modelService.getAllModels();
    now += 3_600_000;
    expect(modelService.getCachedModelDetails("free-model-1")?.id).toBe("free-model-1");
    expect(modelService.getCachedModelDetails("unknown")).toBeNull();
    expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(1);
  });

  describe("getAllModels", () => {
    test("an empty strict model list rejects and preserves cached suggestions", async () => {
      await modelService.getAllModels();
      mockLLMClient.listModelsWithPricing = mock(async () => []);
      await expect(modelService.getFreshModelDetails("free-model-1")).rejects.toThrow();
      expect(modelService.getAutocompleteModels(false)).toEqual(mockModels);
      expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledWith({ throwOnFailure: true });
      expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(1);
    });
    test("returns all models from LLM client", async () => {
      const models = await modelService.getAllModels();
      expect(models).toHaveLength(4);
      expect(models).toEqual(mockModels);
    });

    test("caches models and does not refetch within TTL", async () => {
      await modelService.getAllModels();
      await modelService.getAllModels();
      await modelService.getAllModels();

      expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(1);
    });

    test("bypasses cache when noCache is true", async () => {
      await modelService.getAllModels();
      await modelService.getAllModels({ noCache: true });

      expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(2);
    });

    test("空の更新結果で正常取得済みcacheを上書きせずstale dataを返す", async () => {
      await modelService.getAllModels();
      mockLLMClient.listModelsWithPricing = mock(() => Promise.resolve([]));

      const models = await modelService.getAllModels({ noCache: true });

      expect(models).toEqual(mockModels);
      expect(await modelService.getAllModels()).toEqual(mockModels);
    });

    test("初回取得が空の場合はcacheせず、10秒後に再取得する", async () => {
      mockLLMClient.listModelsWithPricing = mock(() => Promise.resolve([]));

      expect(await modelService.getAllModels()).toEqual([]);
      await modelService.getModelName("test");
      await modelService.isMultimodalCapable("test", "video");
      await modelService.isMultimodalCapable("test", "image");
      await modelService.getModelDetails("test");
      now += 9_999;
      expect(await modelService.getAllModels()).toEqual([]);
      expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(1);

      now += 1;
      expect(await modelService.getAllModels()).toEqual([]);
      expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(2);
    });
  });

  describe("a models list that cannot be fetched", () => {
    const timeout = new DOMException("The operation timed out.", "TimeoutError");

    test("leaves the name and the inputs unknown, without fetching again for the next lookup", async () => {
      mockLLMClient.listModelsWithPricing = mock(() => Promise.reject(timeout));

      await expect(modelService.isFreeModelWithFreshData("free-model-1")).rejects.toBe(timeout);
      await expect(modelService.isFreeModelWithFreshData("free-model-2")).rejects.toBe(timeout);
      expect(await modelService.getModelName("free-model-1")).toBeNull();
      expect(await modelService.isMultimodalCapable("free-model-1", "image")).toBeNull();
      expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(1);
    });

    test("is fetched again after 10 seconds", async () => {
      mockLLMClient.listModelsWithPricing = mock(() => Promise.reject(timeout));
      expect(await modelService.getModelName("free-model-1")).toBeNull();

      mockLLMClient.listModelsWithPricing = mock(() => Promise.resolve(mockModels));
      now += 10_000;

      expect(await modelService.getModelName("free-model-1")).toBe("Free Model 1");
    });

    test("does not delay a forced refresh", async () => {
      mockLLMClient.listModelsWithPricing = mock(() => Promise.reject(timeout));
      await expect(modelService.getAllModels()).rejects.toBe(timeout);

      mockLLMClient.listModelsWithPricing = mock(() => Promise.resolve(mockModels));

      expect(await modelService.getAllModels({ noCache: true })).toEqual(mockModels);
    });
  });

  describe("getFreeModels", () => {
    test("fresh data distinguishes free, paid and unknown models", async () => {
      expect(await modelService.isFreeModelWithFreshData("free-model-1")).toBe(true);
      expect(await modelService.isFreeModelWithFreshData("paid-model-1")).toBe(false);
      expect(await modelService.isFreeModelWithFreshData("missing")).toBeNull();
    });
    test("expired fallback data cannot authorize scheduled paid requests", async () => {
      await modelService.getAllModels();
      mockLLMClient.listModelsWithPricing = mock(() => Promise.resolve([]));
      now += 3_600_001;
      expect(await modelService.isFreeModelWithFreshData("free-model-1")).toBeNull();
    });
    test("returns only free models (pricing.prompt === '0' and pricing.completion === '0')", async () => {
      const freeModels = await modelService.getFreeModels();
      expect(freeModels).toHaveLength(2);
      expect(
        freeModels.every((m) => m.pricing.prompt === "0" && m.pricing.completion === "0"),
      ).toBe(true);
    });
  });

  describe("isFreeModel", () => {
    test("returns true for free model", async () => {
      expect(await modelService.isFreeModel("free-model-1")).toBe(true);
      expect(await modelService.isFreeModel("free-model-2")).toBe(true);
    });

    test("returns false for paid model", async () => {
      expect(await modelService.isFreeModel("paid-model-1")).toBe(false);
      expect(await modelService.isFreeModel("paid-model-2")).toBe(false);
    });

    test("returns false for non-existing model", async () => {
      expect(await modelService.isFreeModel("non-existing-model")).toBe(false);
    });
  });

  describe("refreshCache", () => {
    test("forces cache refresh", async () => {
      await modelService.getAllModels();
      expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(1);

      await modelService.refreshCache();
      expect(mockLLMClient.listModelsWithPricing).toHaveBeenCalledTimes(2);
    });
  });

  describe("getModelDetails", () => {
    test("returns model details for existing model", async () => {
      const details = await modelService.getModelDetails("paid-model-1");

      expect(details).toEqual({
        id: "paid-model-1",
        name: "Paid Model 1",
        contextLength: 16384,
        pricing: { prompt: "0.001", completion: "0.002" },
        isFree: false,
        inputModalities: ["text", "image", "file"],
        outputModalities: ["text"],
        supportedParameters: ["tools", "temperature"],
        defaultParameters: { temperature: 0.5, top_p: null },
        supportsTools: true,
      });
    });

    test("keeps the cache write price only when the model has one", async () => {
      const priced = await modelService.getModelDetails("paid-model-2");
      expect(priced?.supportsTools).toBe(false);
      const unpriced = await modelService.getModelDetails("paid-model-1");

      expect(priced?.pricing.input_cache_write).toBe("0.0125");
      expect(unpriced?.pricing).not.toHaveProperty("input_cache_write");
    });

    test("returns isFree=true for free model", async () => {
      const details = await modelService.getModelDetails("free-model-1");

      expect(details?.isFree).toBe(true);
    });

    test("returns null for non-existing model", async () => {
      const details = await modelService.getModelDetails("non-existing-model");

      expect(details).toBeNull();
    });
  });

  describe("isMultimodalCapable", () => {
    test("returns true when model supports the requested modality", async () => {
      expect(await modelService.isMultimodalCapable("free-model-1", "image")).toBe(true);
      expect(await modelService.isMultimodalCapable("paid-model-1", "image")).toBe(true);
      expect(await modelService.isMultimodalCapable("paid-model-1", "file")).toBe(true);
    });

    test("returns false when model does not support the requested modality", async () => {
      expect(await modelService.isMultimodalCapable("free-model-2", "image")).toBe(false);
      expect(await modelService.isMultimodalCapable("free-model-1", "file")).toBe(false);
      expect(await modelService.isMultimodalCapable("paid-model-2", "image")).toBe(false);
    });

    test("returns null when model is unknown (tri-state: cannot determine)", async () => {
      expect(await modelService.isMultimodalCapable("non-existing-model", "image")).toBeNull();
    });

    test("returns null when model metadata is incomplete (empty inputModalities)", async () => {
      const incompleteModels: OpenRouterModel[] = [
        {
          id: "metadata-missing",
          name: "Metadata Missing",
          created: 1680000000,
          contextLength: 4096,
          pricing: { prompt: "0", completion: "0" },
          inputModalities: [],
          outputModalities: [],
        },
      ];
      const incompleteClient: ILLMClient = {
        ...mockLLMClient,
        listModelsWithPricing: mock(() => Promise.resolve(incompleteModels)),
      };
      const service = new ModelService(incompleteClient);

      expect(await service.isMultimodalCapable("metadata-missing", "image")).toBeNull();
      expect(await service.isMultimodalCapable("metadata-missing", "file")).toBeNull();
    });
  });
});
