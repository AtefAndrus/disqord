import { z } from "zod";
import type { ChatCompletionRequest, OpenRouterDefaultParameters } from "../types";
import type { ResolvedLlmParameters, SettingsSource } from "../types/settings";

const PARAMETERS = {
  temperature: {
    schema: z.number().min(0).max(2),
    supported: ["temperature"],
    field: "temperature",
    form: "sampling",
    description: "高いほど表現がばらつく。空欄なら上書きしない。",
  },
  top_p: {
    schema: z.number().min(0).max(1),
    supported: ["top_p"],
    field: "top_p",
    form: "sampling",
    description: "小さいほど候補を絞り、確実な語を選びやすくする。空欄なら上書きしない。",
  },
  top_k: {
    schema: z.int().nonnegative(),
    supported: ["top_k"],
    field: "top_k",
    form: "sampling",
    description: "次に選ぶ語の候補数を絞る。空欄なら上書きしない。",
  },
  presence_penalty: {
    schema: z.number().min(-2).max(2),
    supported: ["presence_penalty"],
    field: "presence_penalty",
    form: "sampling",
    description:
      "話題を繰り返しにくくする。大きいほど新しい話題を選びやすい。空欄なら上書きしない。",
  },
  frequency_penalty: {
    schema: z.number().min(-2).max(2),
    supported: ["frequency_penalty"],
    field: "frequency_penalty",
    form: "sampling",
    description: "同じ語を繰り返しにくくする。大きいほど繰り返しを避ける。空欄なら上書きしない。",
  },
  max_output_tokens: {
    schema: z.int().positive(),
    supported: ["max_tokens", "max_completion_tokens"],
    field: "max_output_tokens",
    form: "output",
    description: "返答の最大トークン数。空欄なら上書きしない。",
  },
  reasoning_effort: {
    schema: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
    supported: ["reasoning", "reasoning_effort"],
    field: "reasoning.effort",
    form: "output",
    description: "推論の深さ。大きいほど長く考える。選ばなければ上書きしない。",
  },
  reasoning_max_tokens: {
    schema: z.int().positive(),
    supported: ["reasoning"],
    field: "reasoning.max_tokens",
    form: "output",
    description: "推論に使うトークン数の上限。空欄なら上書きしない。",
  },
  verbosity: {
    schema: z.enum(["low", "medium", "high", "xhigh", "max"]),
    supported: ["verbosity"],
    field: "text.verbosity",
    form: "output",
    description: "返答の詳しさ。大きいほど詳しく書く。選ばなければ上書きしない。",
  },
} as const;

export type ParameterKey = keyof typeof PARAMETERS;
export const PARAMETER_KEYS = Object.keys(PARAMETERS) as ParameterKey[];

export const PARAMETER_FORM_LABELS = {
  sampling: "応答の傾向",
  output: "長さと推論",
} as const;
export type ParameterForm = keyof typeof PARAMETER_FORM_LABELS;
const parameterForms: Record<ParameterForm, ParameterKey[]> = { sampling: [], output: [] };
for (const key of PARAMETER_KEYS) parameterForms[PARAMETERS[key].form].push(key);
export const PARAMETER_FORMS: Record<ParameterForm, readonly ParameterKey[]> = parameterForms;

interface ParameterBounds {
  integer: boolean;
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
  enumValues?: readonly string[];
}

function readParameterBounds(key: ParameterKey): ParameterBounds {
  const json = z.toJSONSchema(PARAMETERS[key].schema);
  const enumValues = Array.isArray(json.enum)
    ? json.enum.filter((value): value is string => typeof value === "string")
    : undefined;
  const maximum =
    typeof json.maximum === "number" && json.maximum < Number.MAX_SAFE_INTEGER
      ? json.maximum
      : undefined;
  return {
    integer: json.type === "integer",
    minimum: typeof json.minimum === "number" ? json.minimum : undefined,
    exclusiveMinimum: typeof json.exclusiveMinimum === "number" ? json.exclusiveMinimum : undefined,
    maximum,
    enumValues,
  };
}

const PARAMETER_BOUNDS = Object.fromEntries(
  PARAMETER_KEYS.map((key) => [key, readParameterBounds(key)]),
) as Record<ParameterKey, ParameterBounds>;

function parameterRange(key: ParameterKey): string {
  const bounds = PARAMETER_BOUNDS[key];
  if (bounds.enumValues) return `${bounds.enumValues.join("、")} のいずれか`;
  if (bounds.minimum !== undefined) {
    if (bounds.maximum !== undefined) {
      return `${bounds.minimum}〜${bounds.maximum}${bounds.integer ? " の整数" : ""}`;
    }
    return `${bounds.minimum} 以上の${bounds.integer ? "整数" : "数"}`;
  }
  if (bounds.exclusiveMinimum !== undefined) {
    if (bounds.integer) {
      const minimum = bounds.exclusiveMinimum + 1;
      return bounds.maximum !== undefined
        ? `${minimum}〜${bounds.maximum} の整数`
        : `${minimum} 以上の整数`;
    }
    return `${bounds.exclusiveMinimum} より大きい数`;
  }
  if (bounds.maximum !== undefined) {
    return `${bounds.maximum} 以下の${bounds.integer ? "整数" : "数"}`;
  }
  return bounds.integer ? "整数" : "数";
}

function invalidParameterMessage(key: ParameterKey): string {
  const bounds = PARAMETER_BOUNDS[key];
  if (bounds.enumValues) {
    return `\`${key}\` は ${bounds.enumValues.join("、")} のいずれかで入力してください。`;
  }
  const unit = bounds.integer ? "整数" : "数";
  if (bounds.minimum !== undefined && bounds.maximum !== undefined) {
    return `\`${key}\` は ${bounds.minimum} から ${bounds.maximum} の${unit}で入力してください。`;
  }
  if (bounds.minimum !== undefined) {
    return `\`${key}\` は ${bounds.minimum} 以上の${unit}で入力してください。`;
  }
  if (bounds.exclusiveMinimum !== undefined) {
    const minimum = bounds.integer ? bounds.exclusiveMinimum + 1 : bounds.exclusiveMinimum;
    if (bounds.integer) {
      return `\`${key}\` は ${minimum} 以上の${unit}で入力してください。`;
    }
    return `\`${key}\` は ${minimum} より大きい${unit}で入力してください。`;
  }
  if (bounds.maximum !== undefined) {
    return `\`${key}\` は ${bounds.maximum} 以下の${unit}で入力してください。`;
  }
  return `\`${key}\` は${unit}で入力してください。`;
}

export interface ParameterField {
  key: ParameterKey;
  kind: "number" | "enum";
  options: readonly string[];
  description: string;
}

const PARAMETER_FIELDS = Object.fromEntries(
  PARAMETER_KEYS.map((key) => {
    const bounds = PARAMETER_BOUNDS[key];
    const field: ParameterField = {
      key,
      kind: bounds.enumValues ? "enum" : "number",
      options: bounds.enumValues ?? [],
      description: `${parameterRange(key)}。${PARAMETERS[key].description}`,
    };
    return [key, field];
  }),
) as Record<ParameterKey, ParameterField>;

export function parameterFields(form: ParameterForm): ParameterField[] {
  return PARAMETER_FORMS[form].map((key) => PARAMETER_FIELDS[key]);
}

export type ParameterFormValues = Partial<Record<ParameterKey, string>>;
const PARAMETER_NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

export function parseParameterFormValues(
  form: ParameterForm,
  values: ParameterFormValues,
): { value: LlmParameters } | { errors: string[] } {
  const parsed: LlmParameters = {};
  const errors: string[] = [];
  for (const field of parameterFields(form)) {
    const normalized = (values[field.key] ?? "").normalize("NFKC").trim();
    if (normalized === "" || normalized === "unset") continue;
    if (field.kind === "number" && !PARAMETER_NUMBER_PATTERN.test(normalized)) {
      errors.push(invalidParameterMessage(field.key));
      continue;
    }
    const candidate = field.kind === "number" ? Number(normalized) : normalized;
    const result = PARAMETERS[field.key].schema.safeParse(candidate);
    if (!result.success) {
      errors.push(invalidParameterMessage(field.key));
      continue;
    }
    (parsed as Record<ParameterKey, number | string>)[field.key] = result.data;
  }
  if (errors.length) return { errors };
  return { value: parsed };
}

export function formatParameterValues(
  value: Partial<Record<ParameterKey, number | string>>,
  keys: readonly ParameterKey[] = PARAMETER_KEYS,
  separator = "、",
): string {
  const parts: string[] = [];
  for (const key of keys) {
    const current = value[key];
    if (current !== undefined) parts.push(`\`${key}\` ${current}`);
  }
  return parts.join(separator);
}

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
