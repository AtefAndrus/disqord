import { z } from "zod";
import type { ChatCompletionRequest, OpenRouterDefaultParameters } from "../types";
import type { ResolvedLlmParameters, SettingsSource } from "../types/settings";

const PARAMETERS = {
  temperature: {
    schema: z.number().min(0).max(2),
    supported: ["temperature"],
    field: "temperature",
  },
  top_p: { schema: z.number().min(0).max(1), supported: ["top_p"], field: "top_p" },
  top_k: { schema: z.int().nonnegative(), supported: ["top_k"], field: "top_k" },
  presence_penalty: {
    schema: z.number().min(-2).max(2),
    supported: ["presence_penalty"],
    field: "presence_penalty",
  },
  frequency_penalty: {
    schema: z.number().min(-2).max(2),
    supported: ["frequency_penalty"],
    field: "frequency_penalty",
  },
  max_output_tokens: {
    schema: z.int().positive(),
    supported: ["max_tokens", "max_completion_tokens"],
    field: "max_output_tokens",
  },
  reasoning_effort: {
    schema: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
    supported: ["reasoning", "reasoning_effort"],
    field: "reasoning.effort",
  },
  reasoning_max_tokens: {
    schema: z.int().positive(),
    supported: ["reasoning"],
    field: "reasoning.max_tokens",
  },
  verbosity: {
    schema: z.enum(["low", "medium", "high", "xhigh", "max"]),
    supported: ["verbosity"],
    field: "text.verbosity",
  },
} as const;

type ParameterKey = keyof typeof PARAMETERS;
const PARAMETER_KEYS = Object.keys(PARAMETERS) as ParameterKey[];
type ParameterShape = { [K in ParameterKey]: (typeof PARAMETERS)[K]["schema"] };
const schema = z
  .object(
    Object.fromEntries(
      PARAMETER_KEYS.map((key) => [key, PARAMETERS[key].schema]),
    ) as ParameterShape,
  )
  .partial()
  .strict();

export type LlmParameters = z.infer<typeof schema>;
type RequestFields = Pick<
  ChatCompletionRequest,
  | "temperature"
  | "top_p"
  | "top_k"
  | "presence_penalty"
  | "frequency_penalty"
  | "max_output_tokens"
  | "reasoning"
  | "text"
>;

export function parseLlmParameters(raw: string): { value: LlmParameters } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: "LLM パラメータを JSON オブジェクトで入力してください。" };
  }
  const result = schema.safeParse(parsed);
  if (result.success) return { value: result.data };
  const issue = result.error.issues[0];
  const key = issue.code === "unrecognized_keys" ? issue.keys[0] : issue.path.join(".");
  return {
    error: key
      ? `LLM パラメータ \`${key.slice(0, 100)}\` の名前または値を確認してください。`
      : "LLM パラメータを JSON オブジェクトで入力してください。",
  };
}

export function withModelParameterDefaults(
  configured: ResolvedLlmParameters,
  defaults: OpenRouterDefaultParameters = {},
): ResolvedLlmParameters {
  const values: ResolvedLlmParameters = {};
  for (const key of PARAMETER_KEYS) {
    const value = (defaults as Partial<Record<ParameterKey, number | null>>)[key];
    if (typeof value === "number") values[key] = { value, source: "model_default" };
  }
  return { ...values, ...configured };
}

export function mergeLlmParameterLayer(
  configured: ResolvedLlmParameters,
  raw: string | null | undefined,
  source: SettingsSource,
): void {
  if (raw == null) return;
  const parsed = parseLlmParameters(raw);
  if ("error" in parsed) return;
  for (const [key, value] of Object.entries(parsed.value)) {
    configured[key as ParameterKey] = { value, source };
  }
}

export function supportsLlmParameter(key: ParameterKey, supported: readonly string[]): boolean {
  return PARAMETERS[key].supported.some((name) => supported.includes(name));
}

export function buildParameterRequestFields(
  configured: ResolvedLlmParameters,
  supported: readonly string[],
): RequestFields {
  const fields: Record<string, string | number | Record<string, string | number>> = {};
  for (const key of PARAMETER_KEYS) {
    const entry = configured[key];
    const { field } = PARAMETERS[key];
    if (!entry || entry.source === "model_default" || !supportsLlmParameter(key, supported))
      continue;
    const [group, name] = field.split(".");
    if (!name) {
      fields[group] = entry.value;
    } else {
      const nested = fields[group];
      fields[group] = { ...(typeof nested === "object" && nested), [name]: entry.value };
    }
  }
  return fields;
}
