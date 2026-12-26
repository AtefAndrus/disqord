import {
  type IClientTool,
  IMAGE_ASPECT_RATIOS,
  type ImageAspectRatio,
  type IToolContext,
  type IToolHandlerResult,
} from "./registry";
import { MAX_TOOL_TIMEOUT_MS } from "./toolHandler";

export const MAX_IMAGE_PROMPT_CHARS = 4000;

interface GenerateImageArgs {
  prompt: string;
  aspectRatio?: ImageAspectRatio;
}

export class GenerateImageTool implements IClientTool<GenerateImageArgs> {
  readonly name = "generate_image";
  readonly description =
    "Generate one new image from a text description and attach it to your reply. " +
    "Use it only when the user asks for a picture, illustration, or diagram drawn as an image; each image costs money, so never call it for decoration or when text answers the request. " +
    "It cannot edit an existing image or see the conversation: write `prompt` as a complete, self-contained description, including any text that must appear in the image, quoted exactly. " +
    "The image appears in the reply by itself. Never write a URL, a file name, or Markdown image syntax for it, and do not describe it as attached before the call succeeds. " +
    "A line such as [生成した画像: ...] in an earlier reply marks an image this tool attached there; never write such a line yourself.";
  readonly parameters: Record<string, unknown> = {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: MAX_IMAGE_PROMPT_CHARS },
      aspect_ratio: { type: "string", enum: [...IMAGE_ASPECT_RATIOS] },
    },
    required: ["prompt"],
    additionalProperties: false,
  };
  readonly timeoutMs = MAX_TOOL_TIMEOUT_MS;
  readonly privateArguments = true;

  isEnabled(ctx: IToolContext): boolean {
    return ctx.guildId !== null && ctx.toolsAllowed !== false && !!ctx.images;
  }

  validate(value: unknown): { ok: true; value: GenerateImageArgs } | { ok: false; error: string } {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return { ok: false, error: "arguments must be an object" };
    const args = value as Record<string, unknown>;
    if (Object.keys(args).some((key) => key !== "prompt" && key !== "aspect_ratio"))
      return { ok: false, error: "unknown argument" };
    const { prompt, aspect_ratio: ratio } = args;
    if (
      typeof prompt !== "string" ||
      prompt.trim().length === 0 ||
      // By code point, as `maxLength` in the schema counts.
      [...prompt].length > MAX_IMAGE_PROMPT_CHARS
    )
      return { ok: false, error: `prompt must be 1-${MAX_IMAGE_PROMPT_CHARS} characters` };
    if (ratio === undefined || ratio === null) return { ok: true, value: { prompt } };
    const aspectRatio = IMAGE_ASPECT_RATIOS.find((known) => known === ratio);
    if (!aspectRatio)
      return { ok: false, error: `aspect_ratio must be one of ${IMAGE_ASPECT_RATIOS.join(", ")}` };
    return { ok: true, value: { prompt, aspectRatio } };
  }

  async handler(
    args: GenerateImageArgs,
    ctx: IToolContext,
    signal: AbortSignal,
  ): Promise<IToolHandlerResult> {
    return {
      llmResult: ctx.images
        ? await ctx.images.generate(args.prompt, args.aspectRatio, signal)
        : '{"ok":false,"reason":"unavailable"}',
      terminal: true,
    };
  }
}

export function createGenerateImageTool(): GenerateImageTool {
  return new GenerateImageTool();
}
