import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  ModelUnavailableError,
  RateLimitError,
  TimeoutError,
  UnknownApiError,
} from "../../../../src/errors";
import type { IImageClient, ImageResult } from "../../../../src/llm/openrouter";
import {
  createGenerateImageTool,
  MAX_IMAGE_PROMPT_CHARS,
} from "../../../../src/llm/tools/generateImage";
import { type IToolContext, ToolRegistry } from "../../../../src/llm/tools/registry";
import { ToolDispatcher } from "../../../../src/llm/tools/toolHandler";
import {
  ImageGenerationSession,
  imageExtension,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_RESPONSE,
} from "../../../../src/services/imageGenerationSession";
import { logger } from "../../../../src/utils/logger";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const signal = new AbortController().signal;

function sessionOf(generateImage: IImageClient["generateImage"]): {
  session: ImageGenerationSession;
  generateImage: ReturnType<typeof mock>;
} {
  const mocked = mock(generateImage);
  return {
    session: new ImageGenerationSession({ generateImage: mocked }, "demo/image", "42"),
    generateImage: mocked,
  };
}

const ok = async (): Promise<ImageResult> => ({ base64: PNG.toString("base64"), cost: 0.02 });

beforeEach(() => {
  spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  mock.restore();
});

describe("generate_image tool", () => {
  const tool = createGenerateImageTool();
  const context = (overrides: Partial<IToolContext> = {}): IToolContext => ({
    guildId: "guild",
    channelId: "channel",
    userId: "user",
    images: { generate: async () => "{}", hasImages: () => false },
    ...overrides,
  });

  test("is offered only in a guild whose reply can show images", () => {
    expect(tool.isEnabled(context())).toBe(true);
    expect(tool.isEnabled(context({ images: undefined }))).toBe(false);
    expect(tool.isEnabled(context({ guildId: null }))).toBe(false);
    expect(tool.isEnabled(context({ toolsAllowed: false }))).toBe(false);
  });

  test("rejects an unknown aspect ratio key", () => {
    expect(tool.validate({ prompt: "a cat", aspectRatio: "16:9" })).toEqual({
      ok: false,
      error: "unknown argument",
    });
  });

  test("validates arguments", () => {
    expect(tool.validate({ prompt: "a cat", aspect_ratio: null })).toEqual({
      ok: true,
      value: { prompt: "a cat" },
    });
    expect(tool.validate({ prompt: "a cat" })).toEqual({ ok: true, value: { prompt: "a cat" } });
    expect(tool.validate({ prompt: "a cat", aspect_ratio: "16:9" })).toEqual({
      ok: true,
      value: { prompt: "a cat", aspectRatio: "16:9" },
    });
    expect(tool.validate({ prompt: "  " }).ok).toBe(false);
    expect(tool.validate({ prompt: "😀".repeat(MAX_IMAGE_PROMPT_CHARS) }).ok).toBe(true);
    expect(tool.validate({ prompt: "x".repeat(MAX_IMAGE_PROMPT_CHARS + 1) }).ok).toBe(false);
    expect(tool.validate({ prompt: "a cat", aspect_ratio: "7:5" }).ok).toBe(false);
  });
});

describe("imageExtension", () => {
  test.each([
    ["png", PNG],
    ["jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ["webp", Buffer.from("RIFF0000WEBPVP8 ", "latin1")],
    ["gif", Buffer.from("GIF89a..", "latin1")],
    [undefined, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")],
    [undefined, Buffer.from("RIFF0000WAVE", "latin1")],
  ])("%s", (extension, bytes) => {
    expect(imageExtension(bytes)).toBe(extension as ReturnType<typeof imageExtension>);
  });
});

describe("ImageGenerationSession", () => {
  test("keeps a generated image with its prompt as the description", async () => {
    const { session, generateImage } = sessionOf(ok);
    expect(session.cost).toBeUndefined();
    const result = JSON.parse(await session.generate(` ${"長".repeat(1100)}`, "1:1", signal));
    expect(result.ok).toBe(true);
    expect(generateImage.mock.calls[0]?.[0]).toMatchObject({
      model: "demo/image",
      aspect_ratio: "1:1",
    });
    expect(session.artifacts).toHaveLength(1);
    const [artifact] = session.artifacts;
    expect(artifact).toMatchObject({
      kind: "image",
      filename: "img_42_1.png",
      model: "demo/image",
    });
    expect(Buffer.from(artifact?.bytes ?? [])).toEqual(PNG);
    expect(artifact?.description).toHaveLength(1024);
    expect(session.cost).toBe(0.02);
    expect(session.costComplete).toBe(true);
    expect(session.warnings).toEqual([]);
  });

  test("a failed attempt uses up one of the images a response may have", async () => {
    const { session, generateImage } = sessionOf(async () => {
      throw new RateLimitError("busy");
    });
    const results = await Promise.all(
      Array.from({ length: MAX_IMAGES_PER_RESPONSE + 2 }, () =>
        session.generate("a cat", undefined, signal),
      ),
    );
    expect(generateImage).toHaveBeenCalledTimes(4);
    expect(results.map((text) => JSON.parse(text).reason)).toEqual([
      ...Array(MAX_IMAGES_PER_RESPONSE).fill("generation_failed"),
      "limit_reached",
      "limit_reached",
    ]);
    expect(session.warnings).toEqual([`画像を ${MAX_IMAGES_PER_RESPONSE} 枚生成できませんでした`]);
  });

  test("a refusal is free, while a lost connection or a missing cost leaves the cost unknown", async () => {
    const refused = sessionOf(async () => {
      throw new RateLimitError("busy");
    }).session;
    await refused.generate("a cat", undefined, signal);
    expect(refused.costComplete).toBe(true);

    for (const error of [
      new TypeError("connection reset"),
      new TimeoutError("HTTP 408"),
      new ModelUnavailableError("HTTP 502", 502),
      new UnknownApiError("HTTP 504", 504),
    ]) {
      const lost = sessionOf(async () => {
        throw error;
      }).session;
      await lost.generate("a cat", undefined, signal);
      expect(lost.costComplete).toBe(false);
    }

    const unpriced = sessionOf(async () => ({ base64: PNG.toString("base64") })).session;
    await unpriced.generate("a cat", undefined, signal);
    expect(unpriced.artifacts).toHaveLength(1);
    expect(unpriced.cost).toBeUndefined();
    expect(unpriced.costComplete).toBe(false);
  });

  test.each([
    ["no image", undefined],
    ["an SVG", Buffer.from("<svg/>").toString("base64")],
    ["a far too large PNG", Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]).toString("base64")],
    // As long in base64 as a PNG of exactly the limit.
    [
      "a PNG one byte too large",
      Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024 + 1 - PNG.length)]).toString("base64"),
    ],
  ])("refuses %s but counts its cost", async (_name, base64) => {
    const { session } = sessionOf(async () => ({ ...(base64 && { base64 }), cost: 0.02 }));
    expect(JSON.parse(await session.generate("a cat", undefined, signal))).toEqual({
      ok: false,
      reason: "invalid_image",
    });
    expect(session.artifacts).toEqual([]);
    expect(session.cost).toBe(0.02);
    expect(session.warnings).toHaveLength(1);
  });

  test("an image still pending when the reply ends counts as failed, with an unknown cost", async () => {
    let settle: (result: ImageResult) => void = () => {};
    const { session } = sessionOf(
      () =>
        new Promise<ImageResult>((resolve) => {
          settle = resolve;
        }),
    );
    const generating = session.generate("a cat", undefined, signal);
    expect(session.warnings).toEqual(["画像を 1 枚生成できませんでした"]);
    expect(session.costComplete).toBe(false);
    expect(session.cost).toBeUndefined();
    settle(await ok());
    await generating;
    expect(session.warnings).toEqual([]);
    expect(session.costComplete).toBe(true);
  });

  test("an image that arrives after the tool timed out is not attached", async () => {
    const controller = new AbortController();
    const { session } = sessionOf(async () => {
      controller.abort();
      return ok();
    });
    await session.generate("a cat", undefined, controller.signal);
    expect(session.artifacts).toEqual([]);
    expect(session.warnings).toHaveLength(1);
  });

  test("the prompt and a provider's refusal text stay out of the log", async () => {
    const { session } = sessionOf(async () => {
      throw new RateLimitError("refused: SECRET-PROMPT");
    });
    await session.generate("SECRET-PROMPT", undefined, signal);
    const logged = JSON.stringify((console.warn as ReturnType<typeof mock>).mock.calls);
    expect(logged).toContain("Image generation failed");
    expect(logged).not.toContain("SECRET-PROMPT");
  });

  test("the call log of the dispatcher holds the size of the arguments, not the prompt", async () => {
    const info = spyOn(logger, "info").mockImplementation(() => {});
    const { session } = sessionOf(ok);
    const registry = new ToolRegistry();
    registry.register(createGenerateImageTool());
    const rawArguments = JSON.stringify({ prompt: "SECRET-PROMPT" });
    const outcome = await new ToolDispatcher(registry).dispatch(
      { index: 0, id: "c1", name: "generate_image", rawArguments },
      {
        ctx: { guildId: "guild", channelId: "channel", userId: "user", images: session },
        frozenToolNames: new Set(["generate_image"]),
        requestId: "42",
      },
    );
    const logged = JSON.stringify(info.mock.calls);
    expect(outcome.status).toBe("ok");
    expect(logged).toContain("Tool call");
    expect(logged).toContain(String(rawArguments.length));
    expect(logged).not.toContain("SECRET-PROMPT");
  });
});
