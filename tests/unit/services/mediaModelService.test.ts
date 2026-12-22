import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { IMediaCatalogClient, ImageModel, ImagePrice } from "../../../src/llm/openrouter";
import {
  DEFAULT_TRANSCRIPTION_MODEL,
  MediaModelService,
} from "../../../src/services/mediaModelService";
import { logger } from "../../../src/utils/logger";

const HOUR = 60 * 60 * 1000;
/** Written out, so that a ratio dropped from what the tool offers fails here. */
const RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"];

function image(id: string, overrides: Partial<ImageModel> = {}): ImageModel {
  return {
    id,
    name: id,
    created: 0,
    inputModalities: ["text", "image"],
    aspectRatios: [...RATIOS, "auto"],
    outputFormats: [],
    minReferences: 0,
    ...overrides,
  };
}

function stt(id: string) {
  return { id, name: id, created: 0 };
}

function clientOf(overrides: Partial<IMediaCatalogClient> = {}) {
  return {
    listImageModels: mock(overrides.listImageModels ?? (async () => [image("demo/image")])),
    listImagePrices: mock(overrides.listImagePrices ?? (async () => [])),
    listTranscriptionModels: mock(
      overrides.listTranscriptionModels ??
        (async () => [
          stt(DEFAULT_TRANSCRIPTION_MODEL),
          stt("demo/zdr"),
          stt("demo/retaining"),
          stt("demo/not-zdr"),
          stt("meta/muse-voice-transcribe-1.0"),
        ]),
    ),
    listZdrEndpoints: mock(
      overrides.listZdrEndpoints ??
        (async () => [
          { modelId: DEFAULT_TRANSCRIPTION_MODEL, safetyRetention: false },
          { modelId: "demo/zdr", safetyRetention: false },
          // One provider that may keep a recording is enough to leave the model out.
          { modelId: "demo/retaining", safetyRetention: true },
          { modelId: "demo/retaining", safetyRetention: false },
          { modelId: "meta/muse-voice-transcribe-1.0", safetyRetention: false },
          { modelId: "demo/chat", safetyRetention: false },
        ]),
    ),
  };
}

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(logger, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

describe("image models", () => {
  test("only models that make a picture of every ratio from text alone are offered", async () => {
    const client = clientOf({
      listImageModels: async () => [
        image("ok/plain"),
        image("ok/svg-too", { outputFormats: ["svg", "png"] }),
        image("no/text", { inputModalities: ["image"] }),
        image("no/reference", { minReferences: 1 }),
        ...RATIOS.map((missing, index) =>
          image(`no/ratio-${index}`, {
            aspectRatios: RATIOS.filter((ratio) => ratio !== missing),
          }),
        ),
        image("no/svg", { outputFormats: ["svg"] }),
        image(`no/${"x".repeat(98)}`),
      ],
    });
    const service = new MediaModelService(client, true);
    await service.getFreshImageModel("ok/plain");
    expect(service.getAutocompleteImageModels().map(({ id }) => id)).toEqual([
      "ok/plain",
      "ok/svg-too",
    ]);
  });

  test("completion answers at once and refreshes behind it, once per hour", async () => {
    let now = 0;
    const pending = Promise.withResolvers<ImageModel[]>();
    const client = clientOf({ listImageModels: () => pending.promise });
    const service = new MediaModelService(client, true, undefined, () => now);
    expect(service.getAutocompleteImageModels()).toEqual([]);
    expect(service.getAutocompleteImageModels()).toEqual([]);
    expect(client.listImageModels).toHaveBeenCalledTimes(1);
    pending.resolve([image("a")]);
    await Bun.sleep(0);
    now = HOUR - 1;
    expect(service.getAutocompleteImageModels()).toHaveLength(1);
    expect(client.listImageModels).toHaveBeenCalledTimes(1);
    now = HOUR;
    client.listImageModels.mockImplementation(async () => {
      throw new Error("offline");
    });
    expect(service.getAutocompleteImageModels()).toHaveLength(1);
    await Bun.sleep(0);
    expect(client.listImageModels).toHaveBeenCalledTimes(2);
    expect(service.getAutocompleteImageModels()).toHaveLength(1);
  });

  test("a change reads the list again and fails when it cannot, or when it is empty", async () => {
    const client = clientOf();
    const service = new MediaModelService(client, true);
    expect(await service.getFreshImageModel("demo/image")).toMatchObject({ id: "demo/image" });
    expect(await service.getFreshImageModel("demo/other")).toBeNull();
    expect(client.listImageModels).toHaveBeenCalledTimes(2);
    client.listImageModels.mockImplementation(async () => []);
    await expect(service.getFreshImageModel("demo/image")).rejects.toThrow("empty");
    expect(service.getAutocompleteImageModels()).toHaveLength(1);
  });

  const price = (costUsd: number, unit = "image", billable = "output_image"): ImagePrice => ({
    billable,
    unit,
    costUsd,
  });
  test.each<[string, ImagePrice[], string | undefined]>([
    [
      "a range",
      [price(0.041), price(0.607), price(9, "image", "input_image")],
      "0.041〜0.607 ドル",
    ],
    ["one price", [price(0.01), price(0.01)], "1 枚 0.01 ドルです"],
    ["a small price", [price(0.0000005)], "1 枚 0.000001 ドルです"],
    ["a token price", [price(0.04), price(0.00003, "token")], "大きさや内容で変わります"],
    ["no output price", [price(1, "token", "input_text")], undefined],
  ])("describes %s", async (_name, prices, expected) => {
    const service = new MediaModelService(clientOf({ listImagePrices: async () => prices }), true);
    const line = await service.describeImagePrice("demo/image");
    if (expected === undefined) expect(line).toBeUndefined();
    else expect(line).toContain(expected);
  });

  test("a price that cannot be read is left out rather than thrown", async () => {
    const client = clientOf({
      listImagePrices: async () => {
        throw new Error("offline");
      },
    });
    const service = new MediaModelService(client, true);
    expect(await service.describeImagePrice("demo/image")).toBeUndefined();
    expect(client.listImagePrices).toHaveBeenCalledWith("demo/image");
  });
});

describe("transcription models", () => {
  test("only models none of whose providers may keep a recording are offered while that is required", async () => {
    const service = new MediaModelService(clientOf(), true);
    expect((await service.getTranscriptionModels())?.map(({ id }) => id)).toEqual([
      DEFAULT_TRANSCRIPTION_MODEL,
      "demo/zdr",
    ]);
  });

  test("all but the WAV-only model are offered while it is not", async () => {
    const client = clientOf();
    const service = new MediaModelService(client, false);
    expect((await service.getTranscriptionModels())?.map(({ id }) => id)).toEqual([
      DEFAULT_TRANSCRIPTION_MODEL,
      "demo/zdr",
      "demo/retaining",
      "demo/not-zdr",
    ]);
    expect(client.listZdrEndpoints).not.toHaveBeenCalled();
  });

  test.each([
    ["demo/zdr", "demo/zdr"],
    ["demo/retaining", DEFAULT_TRANSCRIPTION_MODEL],
    ["demo/gone", DEFAULT_TRANSCRIPTION_MODEL],
    [null, DEFAULT_TRANSCRIPTION_MODEL],
  ])("resolves the choice %s to %s", async (selected, expected) => {
    expect(await new MediaModelService(clientOf(), true).resolveTranscriptionModel(selected)).toBe(
      expected,
    );
  });

  test("the choice is taken as it is, unread, while retention is allowed", async () => {
    const client = clientOf();
    const service = new MediaModelService(client, false);
    expect(await service.resolveTranscriptionModel("demo/gone")).toBe("demo/gone");
    expect(await service.resolveTranscriptionModel(null)).toBe(DEFAULT_TRANSCRIPTION_MODEL);
    expect(client.listTranscriptionModels).not.toHaveBeenCalled();
  });

  test("no model is left once the default's provider may keep recordings", async () => {
    const service = new MediaModelService(
      clientOf({
        listZdrEndpoints: async () => [
          { modelId: DEFAULT_TRANSCRIPTION_MODEL, safetyRetention: true },
        ],
      }),
      true,
    );
    expect(await service.resolveTranscriptionModel(null)).toBeNull();
    expect(await service.resolveTranscriptionModel("demo/zdr")).toBeNull();
  });

  test.each(["listTranscriptionModels", "listZdrEndpoints"] as const)(
    "without %s, the default is used until the lists are read, and then the last ones read",
    async (failing) => {
      let now = 0;
      const client = clientOf();
      const read = client[failing].getMockImplementation() as () => Promise<never[]>;
      const fail = async (): Promise<never[]> => {
        throw new Error("offline");
      };
      client[failing].mockImplementation(fail);
      const service = new MediaModelService(client, true, undefined, () => now);
      expect(await service.getTranscriptionModels()).toBeNull();
      expect(await service.resolveTranscriptionModel("demo/zdr")).toBe(DEFAULT_TRANSCRIPTION_MODEL);
      client[failing].mockImplementation(read);
      expect(await service.resolveTranscriptionModel("demo/zdr")).toBe("demo/zdr");
      now = HOUR;
      client[failing].mockImplementation(fail);
      expect(await service.resolveTranscriptionModel("demo/zdr")).toBe("demo/zdr");
      await expect(service.getFreshTranscriptionModel("demo/zdr")).rejects.toThrow("offline");
    },
  );
});
